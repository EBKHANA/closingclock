-- ClosingClock schema (SQLite)

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  brokerage_name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  stripe_customer_id TEXT UNIQUE,
  stripe_subscription_id TEXT,
  plan TEXT NOT NULL DEFAULT 'trial',           -- trial | solo | team | brokerage
  plan_status TEXT NOT NULL DEFAULT 'active',
  active_transaction_cap INTEGER NOT NULL DEFAULT 3,
  period_reset_at TEXT NOT NULL DEFAULT (datetime('now', '+30 days'))
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name TEXT,
  role TEXT NOT NULL DEFAULT 'agent',            -- owner | agent
  phone TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  agent_user_id INTEGER NOT NULL REFERENCES users(id),
  property_address TEXT,
  buyer_name TEXT,
  seller_name TEXT,
  contract_price REAL,
  status TEXT NOT NULL DEFAULT 'active',         -- active | closed | fell_through
  raw_text_excerpt TEXT,
  extracted_json TEXT NOT NULL,                  -- full structured AI extraction
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS deadlines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  label TEXT NOT NULL,                           -- e.g. "Inspection Contingency"
  due_date TEXT NOT NULL,                        -- ISO date
  status TEXT NOT NULL DEFAULT 'pending',        -- pending | completed | missed
  notify_agent_email TEXT,
  notify_client_emails TEXT,                     -- JSON array of extra recipients
  reminder_3day_sent INTEGER NOT NULL DEFAULT 0,
  reminder_1day_sent INTEGER NOT NULL DEFAULT 0,
  reminder_dueday_sent INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  user_id INTEGER,
  action TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_transactions_account ON transactions(account_id);
CREATE INDEX IF NOT EXISTS idx_deadlines_transaction ON deadlines(transaction_id);
CREATE INDEX IF NOT EXISTS idx_deadlines_due_date ON deadlines(due_date);
