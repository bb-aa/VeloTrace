-- eesix.db 本地数据库结构
-- 由 scripts/build_local_db.py 自动生成
-- 对应 src/persistence.js 的 sessions / blobs，并补充 channels / samples / uploads / reports

PRAGMA foreign_keys = ON;
PRAGMA user_version = 2;

DROP VIEW IF EXISTS v_upload_handoff;
DROP VIEW IF EXISTS v_channel_stats;
DROP VIEW IF EXISTS v_session_overview;
DROP TABLE IF EXISTS clean_reports;
DROP TABLE IF EXISTS raw_messages;
DROP TABLE IF EXISTS source_files;
DROP TABLE IF EXISTS report_sections;
DROP TABLE IF EXISTS reports;
DROP TABLE IF EXISTS uploads;
DROP TABLE IF EXISTS snapshots;
DROP TABLE IF EXISTS samples;
DROP TABLE IF EXISTS channels;
DROP TABLE IF EXISTS blobs;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS app_meta;

CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  note TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  auto INTEGER NOT NULL DEFAULT 0,
  dedupe_key TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  saved_ms INTEGER NOT NULL,
  first_saved_ms INTEGER NOT NULL,
  company TEXT,
  project TEXT,
  vehicle TEXT,
  configuration TEXT,
  session_code TEXT,
  source TEXT NOT NULL,
  data_mode TEXT,
  channel_count INTEGER NOT NULL DEFAULT 0,
  samples INTEGER NOT NULL DEFAULT 0,
  format TEXT,
  compressed INTEGER NOT NULL DEFAULT 0,
  raw_bytes INTEGER NOT NULL DEFAULT 0,
  stored_bytes INTEGER NOT NULL DEFAULT 0,
  uploaded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_sessions_dedupe ON sessions(dedupe_key);
CREATE INDEX idx_sessions_saved_ms ON sessions(saved_ms);

CREATE TABLE channels (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  channel_index INTEGER NOT NULL,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '',
  sample_count INTEGER NOT NULL DEFAULT 0,
  sample_rate_hz REAL NOT NULL DEFAULT 0,
  min_value REAL,
  max_value REAL,
  mean_value REAL,
  UNIQUE(session_id, channel_index),
  UNIQUE(session_id, name)
);

CREATE TABLE samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  sample_index INTEGER NOT NULL,
  time_s REAL NOT NULL,
  value REAL,
  UNIQUE(channel_id, sample_index)
);
CREATE INDEX idx_samples_lookup ON samples(session_id, channel_id, time_s);

CREATE TABLE blobs (
  id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  format TEXT NOT NULL,
  compressed INTEGER NOT NULL,
  raw_bytes INTEGER NOT NULL,
  stored_bytes INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  time_from REAL,
  time_to REAL,
  channel_names TEXT NOT NULL,
  note TEXT
);

CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  uploaded_at TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  rows INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  note TEXT
);

CREATE TABLE reports (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  source_upload_id TEXT REFERENCES uploads(id),
  summary TEXT
);

CREATE TABLE report_sections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  section_order INTEGER NOT NULL,
  section_key TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  UNIQUE(report_id, section_order)
);

CREATE TABLE clean_reports (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_txt TEXT,
  bin_path TEXT NOT NULL,
  bin_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  report_json TEXT NOT NULL,
  quality_score INTEGER NOT NULL,
  note TEXT
);

CREATE TABLE source_files (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  protocol TEXT NOT NULL,
  line_count INTEGER NOT NULL,
  parsed_line_count INTEGER NOT NULL,
  note TEXT
);

CREATE TABLE raw_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  source_file_id TEXT NOT NULL REFERENCES source_files(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  parsed_json TEXT,
  UNIQUE(source_file_id, line_no)
);
CREATE INDEX idx_raw_messages_session ON raw_messages(session_id, line_no);

CREATE VIEW v_session_overview AS
SELECT
  s.session_code,
  s.name,
  s.source,
  s.data_mode,
  s.channel_count,
  s.samples,
  s.raw_bytes,
  s.stored_bytes,
  ROUND(1.0 * s.raw_bytes / NULLIF(s.stored_bytes, 0), 2) AS compression_ratio,
  u.status AS upload_status
FROM sessions s
LEFT JOIN uploads u ON u.session_id = s.id;

CREATE VIEW v_channel_stats AS
SELECT
  s.session_code,
  c.channel_index,
  c.name,
  c.unit,
  c.sample_count,
  c.sample_rate_hz,
  ROUND(c.min_value, 3) AS min_value,
  ROUND(c.max_value, 3) AS max_value,
  ROUND(c.mean_value, 3) AS mean_value
FROM channels c
JOIN sessions s ON s.id = c.session_id;

CREATE VIEW v_upload_handoff AS
SELECT
  s.session_code,
  s.source,
  u.uploaded_at,
  u.status AS upload_status,
  r.generated_at AS report_generated_at,
  r.status AS report_status
FROM sessions s
JOIN uploads u ON u.session_id = s.id
LEFT JOIN reports r ON r.session_id = s.id;
