DROP TABLE entries;
--> statement-breakpoint
DROP TABLE entry_details;
--> statement-breakpoint
CREATE TABLE live_config (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL,
  password TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE sensor_state (
  id INTEGER PRIMARY KEY,
  payload TEXT NOT NULL,
  availability TEXT,
  received_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE readings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sequence INTEGER,
  epoch INTEGER,
  temperature_c REAL NOT NULL,
  humidity_pct REAL NOT NULL,
  pressure_hpa REAL NOT NULL,
  received_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE live_status (
  id INTEGER PRIMARY KEY,
  status TEXT NOT NULL,
  message TEXT NOT NULL,
  duration_ms INTEGER,
  checked_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE reader_state (
  id INTEGER PRIMARY KEY,
  lease_holder TEXT,
  lease_expires_at INTEGER,
  next_allowed_at INTEGER,
  backoff_until INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
);
