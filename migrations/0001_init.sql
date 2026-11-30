-- Initial schema for One Small Detour standalone cloud backend (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  is_custom_name INTEGER NOT NULL DEFAULT 0,
  google_sub TEXT UNIQUE,
  apple_sub TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS scores (
  score_key TEXT NOT NULL,
  score_field TEXT NOT NULL,
  user_id TEXT NOT NULL,
  edition TEXT NOT NULL,
  record_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (score_key, score_field)
);

CREATE INDEX IF NOT EXISTS idx_scores_key ON scores (score_key);
CREATE INDEX IF NOT EXISTS idx_scores_user ON scores (user_id);

CREATE TABLE IF NOT EXISTS first_daily_locks (
  score_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  lock_json TEXT NOT NULL,
  PRIMARY KEY (score_key, user_id)
);

CREATE INDEX IF NOT EXISTS idx_first_daily_locks_user ON first_daily_locks (user_id);

CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  edition TEXT NOT NULL,
  record_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attempts_user ON attempts (user_id);

CREATE TABLE IF NOT EXISTS attempt_completions (
  attempt_id TEXT NOT NULL,
  solve_id TEXT NOT NULL,
  completion_json TEXT NOT NULL,
  PRIMARY KEY (attempt_id, solve_id)
);

CREATE TABLE IF NOT EXISTS guides (
  user_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  PRIMARY KEY (user_id, topic)
);

CREATE TABLE IF NOT EXISTS practice_progress (
  user_id TEXT PRIMARY KEY,
  snapshot_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
