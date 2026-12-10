-- Apply once to an existing D1 database after migration.sql.
-- Adds a 15-minute quote deadline to draft sessions and saved orders.
ALTER TABLE sessions ADD COLUMN quote_expires_at TEXT;
ALTER TABLE orders ADD COLUMN quote_expires_at TEXT;
