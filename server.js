require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const path = require('path');
const cron = require('node-cron');

const db = require('./db');
const { signToken, requireAuth } = require('./auth');
const { extractContractDeadlines } = require('./analysis');
const { runReminderSweep } = require('./reminders');

const app = express();
const PORT = process.env.PORT || 3000;

// ---- Stripe webhook must be registered before express.json() ----
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY || '');
const PLAN_PRICE_IDS = {
  solo: process.env.STRIPE_PRICE_SOLO,
  team: process.env.STRIPE_PRICE_TEAM,
  brokerage: process.env.STRIPE_PRICE_BROKERAGE
};
const PLAN_CAPS = { solo: 8, team: 30, brokerage: 999999 };

app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const accountId = Number(session.client_reference_id);
        const plan = session.metadata.plan;
        db.prepare(`UPDATE accounts SET stripe_customer_id = ?, stripe_subscription_id = ?, plan = ?, plan_status = 'active', active_transaction_cap = ? WHERE id = ?`)
          .run(session.customer, session.subscription, plan, PLAN_CAPS[plan] || 3, accountId);
        break;
      }
      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        db.prepare(`UPDATE accounts SET plan_status = 'past_due' WHERE stripe_customer_id = ?`).run(invoice.customer);
        break;
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object;
        db.prepare(`UPDATE accounts SET plan_status = 'canceled', plan = 'trial' WHERE stripe_customer_id = ?`).run(sub.customer);
        break;
      }
      case 'invoice.paid': {
        const invoice = event.data.object;
        db.prepare(`UPDATE accounts SET plan_status = 'active' WHERE stripe_customer_id = ?`).run(invoice.customer);
        break;
      }
    }
    res.json({ received: true });
  } catch (err) {
    console.error('Webhook handler error:', err);
    res.status(500).send('Webhook handler error');
  }
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      "script-src": ["'self'", "'unsafe-inline'"],
    },
  },
}));
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 });
const uploadLimiter = rateLimit({ windowMs: 60 * 1000, max: 10 });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = ['application/pdf', 'text/plain'].includes(file.mimetype);
    cb(ok ? null : new Error('Only PDF or TXT contract files are supported'), ok);
  }
});

// ---------------------------------------------------------------------
// AUTH
// ---------------------------------------------------------------------

app.post('/api/signup', authLimiter, (req, res) => {
  const { brokerage_name, full_name, email, password } = req.body;
  if (!brokerage_name || !email || !password || password.length < 8) {
    return res.status(400).json({ error: 'brokerage_name, email, and an 8+ character password are required' });
  }
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
  if (existing) return res.status(409).json({ error: 'An account with this email already exists' });

  const accountResult = db.prepare(`INSERT INTO accounts (brokerage_name, plan, active_transaction_cap) VALUES (?, 'trial', 3)`).run(brokerage_name);
  const passwordHash = bcrypt.hashSync(password, 12);
  const userResult = db.prepare(`INSERT INTO users (account_id, email, password_hash, full_name, role) VALUES (?, ?, ?, ?, 'owner')`)
    .run(accountResult.lastInsertRowid, email.toLowerCase(), passwordHash, full_name || null);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userResult.lastInsertRowid);
  const token = signToken(user);
  db.prepare(`INSERT INTO audit_log (account_id, user_id, action, detail) VALUES (?, ?, 'signup', ?)`).run(user.account_id, user.id, email);
  res.json({ token, account_id: user.account_id, plan: 'trial' });
});

app.post('/api/login', authLimiter, (req, res) => {
  const { email, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get((email || '').toLowerCase());
  if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(user.id);
  const token = signToken(user);
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(user.account_id);
  res.json({ token, account_id: user.account_id, plan: account.plan });
});

// ---------------------------------------------------------------------
// CORE PRODUCT: contract upload + deadline extraction
// ---------------------------------------------------------------------

app.post('/api/transactions/new', requireAuth, uploadLimiter, upload.single('contract'), async (req, res) => {
  try {
    const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(req.user.accountId);
    if (!account) return res.status(404).json({ error: 'Account not found' });
    if (account.plan_status !== 'active' && account.plan !== 'trial') {
      return res.status(402).json({ error: 'Subscription is not active. Please update billing.' });
    }

    const activeCount = db.prepare("SELECT COUNT(*) as c FROM transactions WHERE account_id = ? AND status = 'active'").get(account.id).c;
    if (activeCount >= account.active_transaction_cap) {
      return res.status(402).json({ error: 'Active transaction limit reached for your plan. Upgrade to add more.' });
    }
    if (!req.file) return res.status(400).json({ error: 'No contract file uploaded' });

    let rawText;
    if (req.file.mimetype === 'application/pdf') {
      rawText = (await pdfParse(req.file.buffer)).text;
    } else {
      rawText = req.file.buffer.toString('utf8');
    }
    if (!rawText || rawText.trim().length < 50) {
      return res.status(422).json({ error: 'Could not extract readable text. If this is a scanned image PDF, OCR is required (see roadmap).' });
    }

    const extracted = await extractContractDeadlines(rawText);

    const txResult = db.prepare(`
      INSERT INTO transactions (account_id, agent_user_id, property_address, buyer_name, seller_name, contract_price, raw_text_excerpt, extracted_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      account.id, req.user.userId,
      extracted.property_address || null, extracted.buyer_name || null, extracted.seller_name || null,
      extracted.contract_price || null, rawText.slice(0, 2000), JSON.stringify(extracted)
    );

    const agent = db.prepare('SELECT email FROM users WHERE id = ?').get(req.user.userId);
    const insertDeadline = db.prepare(`
      INSERT INTO deadlines (transaction_id, label, due_date, notify_agent_email, notify_client_emails)
      VALUES (?, ?, ?, ?, '[]')
    `);
    for (const d of (extracted.deadlines || [])) {
      if (d.due_date) insertDeadline.run(txResult.lastInsertRowid, d.label, d.due_date, agent.email);
    }

    res.json({ transaction_id: txResult.lastInsertRowid, extracted });
  } catch (err) {
    console.error('Extraction error:', err);
    res.status(500).json({ error: err.message || 'Extraction failed. Please try again or contact support.' });
  }
});

app.get('/api/transactions', requireAuth, (req, res) => {
  const txs = db.prepare(`
    SELECT id, property_address, buyer_name, seller_name, contract_price, status, created_at
    FROM transactions WHERE account_id = ? ORDER BY created_at DESC LIMIT 200
  `).all(req.user.accountId);

  const withDeadlines = txs.map(t => {
    const deadlines = db.prepare('SELECT * FROM deadlines WHERE transaction_id = ? ORDER BY due_date ASC').all(t.id);
    const nextPending = deadlines.find(d => d.status === 'pending');
    return { ...t, deadlines, next_deadline: nextPending || null };
  });
  res.json({ transactions: withDeadlines });
});

app.get('/api/transactions/:id', requireAuth, (req, res) => {
  const tx = db.prepare('SELECT * FROM transactions WHERE id = ? AND account_id = ?').get(req.params.id, req.user.accountId);
  if (!tx) return res.status(404).json({ error: 'Transaction not found' });
  const deadlines = db.prepare('SELECT * FROM deadlines WHERE transaction_id = ? ORDER BY due_date ASC').all(tx.id);
  res.json({ ...tx, extracted: JSON.parse(tx.extracted_json), deadlines });
});

app.post('/api/deadlines/:id/complete', requireAuth, (req, res) => {
  const deadline = db.prepare(`
    SELECT d.* FROM deadlines d JOIN transactions t ON t.id = d.transaction_id
    WHERE d.id = ? AND t.account_id = ?
  `).get(req.params.id, req.user.accountId);
  if (!deadline) return res.status(404).json({ error: 'Deadline not found' });
  db.prepare("UPDATE deadlines SET status = 'completed' WHERE id = ?").run(req.params.id);
  res.json({ success: true });
});

app.post('/api/transactions/:id/close', requireAuth, (req, res) => {
  const tx = db.prepare('SELECT id FROM transactions WHERE id = ? AND account_id = ?').get(req.params.id, req.user.accountId);
  if (!tx) return res.status(404).json({ error: 'Transaction not found' });
  db.prepare("UPDATE transactions SET status = 'closed' WHERE id = ?").run(req.params.id);
  res.json({ success: true });
});

app.get('/api/account', requireAuth, (req, res) => {
  const account = db.prepare('SELECT id, brokerage_name, plan, plan_status, active_transaction_cap FROM accounts WHERE id = ?').get(req.user.accountId);
  const activeCount = db.prepare("SELECT COUNT(*) as c FROM transactions WHERE account_id = ? AND status = 'active'").get(req.user.accountId).c;
  res.json({ account: { ...account, active_transaction_count: activeCount } });
});

// ---------------------------------------------------------------------
// BILLING
// ---------------------------------------------------------------------

app.post('/api/billing/checkout', requireAuth, async (req, res) => {
  const { plan } = req.body;
  const priceId = PLAN_PRICE_IDS[plan];
  if (!priceId) return res.status(400).json({ error: 'Invalid plan selected' });
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      client_reference_id: String(req.user.accountId),
      metadata: { plan, account_id: String(req.user.accountId) },
      success_url: `${process.env.APP_URL}/dashboard.html?checkout=success`,
      cancel_url: `${process.env.APP_URL}/pricing.html?checkout=canceled`
    });
    res.json({ url: session.url });
  } catch (err) {
    console.error('Stripe checkout error:', err);
    res.status(500).json({ error: 'Could not start checkout session' });
  }
});

app.post('/api/billing/portal', requireAuth, async (req, res) => {
  const account = db.prepare('SELECT stripe_customer_id FROM accounts WHERE id = ?').get(req.user.accountId);
  if (!account?.stripe_customer_id) return res.status(400).json({ error: 'No billing account on file yet' });
  const session = await stripe.billingPortal.sessions.create({ customer: account.stripe_customer_id, return_url: `${process.env.APP_URL}/dashboard.html` });
  res.json({ url: session.url });
});

// ---------------------------------------------------------------------
// Reminder sweep - triggerable manually/for testing, and scheduled below
// ---------------------------------------------------------------------

app.post('/api/internal/run-reminder-sweep', async (req, res) => {
  if (req.headers['x-internal-key'] !== process.env.INTERNAL_CRON_KEY) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const result = await runReminderSweep();
  res.json(result);
});

app.get('/api/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  if (err.message && err.message.includes('Only PDF')) return res.status(400).json({ error: err.message });
  res.status(500).json({ error: 'Something went wrong. Our team has been notified.' });
});

// Run the reminder sweep once a day at 8am server time. Since a single
// Node process may sleep/restart on some free-tier hosts, the
// /api/internal/run-reminder-sweep endpoint above is also safe to hit
// from an external cron (e.g. cron-job.org) as a redundant trigger.
cron.schedule('0 8 * * *', () => {
  runReminderSweep().then(r => console.log('[reminders] daily sweep:', r)).catch(e => console.error('[reminders] sweep failed:', e));
});

app.listen(PORT, () => {
  console.log(`ClosingClock running on port ${PORT}`);
});
