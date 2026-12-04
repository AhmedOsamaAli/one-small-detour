-- Hashed account recovery codes for restoring accounts across reinstalls or devices

CREATE TABLE IF NOT EXISTS recovery_codes (
  user_id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  single_use INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_recovery_codes_hash ON recovery_codes (code_hash);
