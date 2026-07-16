# ClosingClock

AI transaction coordinator for real estate teams. Upload a purchase
contract, get every deadline extracted and calendared, and let the
system send the reminders automatically.

## Stack

- Node.js + Express (single process, no framework overhead)
- SQLite via `better-sqlite3` (zero external DB to operate at launch scale)
- Claude API (`claude-sonnet-4-6`) for contract deadline extraction
- `node-cron` for the daily reminder sweep + `nodemailer` for sending
- Stripe for subscription billing
- Vanilla HTML/JS frontend (no build step, no framework — ship today)

## Local setup

```bash
npm install
cp .env.example .env
# fill in .env: JWT_SECRET, ANTHROPIC_API_KEY, SMTP_*, STRIPE_*, INTERNAL_CRON_KEY
npm start
```

Visit `http://localhost:3000`.

## Email reminders — two ways to trigger them

1. **Built-in cron** (`server.js` runs `node-cron` at 8am server time daily).
   Fine as a default, but if you deploy on a platform that spins your
   process down when idle, this can silently stop firing.
2. **External cron (recommended for reliability):** use a free service
   like cron-job.org to hit `POST /api/internal/run-reminder-sweep` once
   a day, with header `x-internal-key: <your INTERNAL_CRON_KEY>`. This
   guarantees the sweep runs even if your app process was asleep.

Use both — the external cron is your safety net.

## Stripe setup (one-time)

1. Create three Products in the Stripe Dashboard: Solo ($300/mo), Team
   ($900/mo), Brokerage ($2,200/mo) as recurring monthly prices.
2. Copy each Price ID into `.env`.
3. Create a webhook endpoint pointing to
   `https://your-domain.com/api/stripe/webhook`, subscribed to:
   `checkout.session.completed`, `invoice.payment_failed`,
   `invoice.paid`, `customer.subscription.deleted`.
4. Copy the webhook signing secret into `STRIPE_WEBHOOK_SECRET`.

## Deployment (Railway / Render — pick one)

1. Push this repo to GitHub.
2. Create a new Web Service, connect the repo, start command `npm start`.
3. Set all environment variables from `.env.example` in the platform dashboard.
4. **Attach a persistent volume** so `closingclock.db` survives
   redeploys — without this your database resets on every deploy.
5. Point your custom domain at the service, update `APP_URL`.
6. Set up the external cron trigger described above.

## Security checklist before taking real customer data

- [ ] `JWT_SECRET` and `INTERNAL_CRON_KEY` are real random values, not the examples
- [ ] `.env` is gitignored and never committed
- [ ] HTTPS enforced at the platform level
- [ ] Stripe webhook signature verification active (already implemented)
- [ ] Rate limiting active on auth/upload routes (already implemented)
- [ ] Uploaded contract files held in memory only, never written to disk unencrypted (already implemented)
- [ ] Contracts contain buyer/seller PII and financial terms — only a 2000-char excerpt is persisted for audit purposes
- [ ] Set up automated SQLite backups (daily cron to S3/Backblaze) once you have real customer transaction data in this database

## Known MVP limitations (be upfront with customers)

- Scanned/image-only PDF contracts are not OCR'd yet — needs a text-layer PDF or TXT.
- Deadline extraction assumes standard-form contract language; heavily
  customized/addendum-modified contracts should always be spot-checked
  by the agent (the `missing_info_flags` field is designed to surface
  exactly this to the user).
- Single-contract extraction only — amendments/addenda uploaded later
  aren't yet merged into an existing transaction (Phase 2).
