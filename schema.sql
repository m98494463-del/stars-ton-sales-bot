CREATE TABLE IF NOT EXISTS sessions (
 user_id TEXT PRIMARY KEY, state TEXT NOT NULL, product TEXT, quantity INTEGER,
 recipient TEXT, message_id INTEGER, quoted_amount TEXT, quote_expires_at TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS orders (
 code TEXT PRIMARY KEY, user_id TEXT NOT NULL, product TEXT NOT NULL,
 quantity INTEGER NOT NULL, quantity_quarters INTEGER, recipient TEXT NOT NULL, amount TEXT NOT NULL,
 status TEXT NOT NULL, receipt_file_id TEXT, quote_expires_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT OR IGNORE INTO settings(key,value) VALUES
 ('stars_price','0'),('ton_price','0'),('payment_details','اطلاعات پرداخت را مدیر تنظیم کند.');

-- Telegram update deduplication (also available in migration.sql).
CREATE TABLE IF NOT EXISTS processed_updates (
 update_id INTEGER PRIMARY KEY,
 created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_processed_updates_created_at
 ON processed_updates(created_at);

CREATE TABLE IF NOT EXISTS ui_messages (
 user_id TEXT PRIMARY KEY, message_id INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
