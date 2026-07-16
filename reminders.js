/**
 * Deadline reminder engine.
 *
 * Runs on a schedule (see server.js node-cron job) and sends email
 * reminders at 3 days before, 1 day before, and on the due date itself
 * for every pending deadline. This is the feature that makes the
 * product a daily-relevant tool instead of a one-time PDF summarizer --
 * it proactively protects the agent from missing a contingency date.
 */

const nodemailer = require('nodemailer');
const db = require('./db');

function getTransporter() {
  // Works with any SMTP provider (Postmark, SES, Resend, Gmail SMTP for
  // testing). Configure via env vars -- see .env.example.
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: false,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
}

async function sendReminderEmail({ to, subject, html }) {
  if (!process.env.SMTP_HOST) {
    console.warn('[reminders] SMTP not configured -- skipping actual send:', subject, '->', to);
    return;
  }
  const transporter = getTransporter();
  await transporter.sendMail({
    from: process.env.SMTP_FROM || 'ClosingClock <[email protected]>',
    to,
    subject,
    html
  });
}

function daysUntil(dateStr) {
  const due = new Date(dateStr + 'T00:00:00');
  const today = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00');
  return Math.round((due - today) / (1000 * 60 * 60 * 24));
}

async function runReminderSweep() {
  const pending = db.prepare(`
    SELECT d.*, t.property_address, t.agent_user_id, u.email as agent_email, u.full_name as agent_name
    FROM deadlines d
    JOIN transactions t ON t.id = d.transaction_id
    JOIN users u ON u.id = t.agent_user_id
    WHERE d.status = 'pending' AND t.status = 'active'
  `).all();

  let sentCount = 0;

  for (const dl of pending) {
    const diff = daysUntil(dl.due_date);
    let tier = null;
    if (diff === 3 && !dl.reminder_3day_sent) tier = '3day';
    else if (diff === 1 && !dl.reminder_1day_sent) tier = '1day';
    else if (diff === 0 && !dl.reminder_dueday_sent) tier = 'dueday';

    if (!tier) continue;

    const urgencyLabel = tier === 'dueday' ? 'DUE TODAY' : tier === '1day' ? 'due tomorrow' : 'due in 3 days';
    const recipients = [dl.agent_email];
    try {
      const extra = JSON.parse(dl.notify_client_emails || '[]');
      recipients.push(...extra);
    } catch (e) { /* ignore malformed json */ }

    await sendReminderEmail({
      to: recipients.filter(Boolean).join(','),
      subject: `[ClosingClock] ${dl.label} ${urgencyLabel} — ${dl.property_address || 'your transaction'}`,
      html: `<p>Hi ${dl.agent_name || ''},</p>
        <p><strong>${dl.label}</strong> is <strong>${urgencyLabel}</strong> (${dl.due_date}) for the transaction at <strong>${dl.property_address || 'N/A'}</strong>.</p>
        <p>${dl.description || ''}</p>
        <p>Log in to ClosingClock to mark this complete or update the transaction.</p>`
    });

    const col = tier === 'dueday' ? 'reminder_dueday_sent' : tier === '1day' ? 'reminder_1day_sent' : 'reminder_3day_sent';
    db.prepare(`UPDATE deadlines SET ${col} = 1 WHERE id = ?`).run(dl.id);
    sentCount++;
  }

  // Auto-flag anything that's now overdue and was never marked complete.
  db.prepare(`
    UPDATE deadlines SET status = 'missed'
    WHERE status = 'pending' AND due_date < date('now')
  `).run();

  return { checked: pending.length, sent: sentCount };
}

module.exports = { runReminderSweep };
