-- Runtime switches read by the Workers. Not part of the Postgres schema, so
-- the export and reverse tooling (which follow 0001) do not carry it.
CREATE TABLE runtime_flags (
  name TEXT PRIMARY KEY NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z')
);

-- The kill switch starts on: no watch runs a turn until it is turned off.
INSERT INTO runtime_flags (name, enabled) VALUES ('watches_paused', 1);
