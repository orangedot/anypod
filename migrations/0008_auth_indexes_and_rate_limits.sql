CREATE TABLE IF NOT EXISTS auth_rate_limits (
  ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_limits_ip_created ON auth_rate_limits(ip_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_pending_auth_email_created ON pending_auth_tokens(email, created_at);
CREATE INDEX IF NOT EXISTS idx_auth_tokens_user_created ON auth_tokens(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_favorites_user_id ON favorites(user_id);
CREATE INDEX IF NOT EXISTS idx_shows_owner_id ON shows(owner_id);
