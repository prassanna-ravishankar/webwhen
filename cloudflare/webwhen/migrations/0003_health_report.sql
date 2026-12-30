-- The health cron's latest report, read by GET /health. One row. Not part of
-- the Postgres schema, so the export and reverse tooling do not carry it.
CREATE TABLE health_report (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  checked_at TEXT NOT NULL,
  report TEXT NOT NULL CHECK (json_valid(report)),
  -- The findings last emailed (empty: none open) and when.
  alert_key TEXT NOT NULL DEFAULT '',
  alerted_at TEXT
);
