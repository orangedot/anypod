ALTER TABLE users ADD COLUMN last_active_at INTEGER;
ALTER TABLE users ADD COLUMN warned_30d_at INTEGER;
ALTER TABLE users ADD COLUMN warned_50d_at INTEGER;

CREATE TABLE IF NOT EXISTS cron_alert_state (
  alert_key TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  last_error TEXT,
  last_alert_at INTEGER DEFAULT 0,
  updated_at INTEGER DEFAULT (unixepoch())
);
