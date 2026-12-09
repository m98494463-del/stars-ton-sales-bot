-- Run once on an existing D1 database before using the updated Worker.
CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_processed_updates_created_at
  ON processed_updates(created_at);

-- Apply once to an existing D1 database.
ALTER TABLE sessions ADD COLUMN message_id INTEGER;
ALTER TABLE orders ADD COLUMN quantity_quarters INTEGER;

CREATE TABLE IF NOT EXISTS ui_messages (
 user_id TEXT PRIMARY KEY, message_id INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE sessions ADD COLUMN quoted_amount TEXT;
