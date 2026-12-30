-- webwhen schema for D1 (SQLite), translated from the production Postgres
-- catalog as of 2026-12-14 rather than from the Alembic history. They differ:
-- production still has tasks.condition_met and tasks.last_notified_at (no code
-- reads them), has no updated_at trigger on tasks, and has no foreign key on
-- api_keys.user_id.
--
-- Type mapping (cloudflare/data/spec.py holds the same mapping for the copy):
--   uuid         TEXT, lowercase canonical form
--   timestamptz  TEXT, UTC ISO 8601 with microseconds: 2026-12-14T09:07:00.000000Z,
--                enforced by two GLOB CHECKs (shape, then characters; D1 caps a
--                pattern at 50 bytes), so text order is time order and a
--                millisecond toISOString() value is refused, not missorted
--   jsonb        TEXT holding JSON
--   text[]       TEXT holding a JSON array of strings
--   boolean      INTEGER 0 or 1
--
-- Not carried over:
--   apscheduler_jobs     scheduler state; each watch's agent owns its schedule
--   memory_hygiene_runs  the hygiene job is dropped; rows go to the archive
--   alembic_version      D1 tracks its own migrations
-- The tasks.notification_channels element check (<@ ARRAY['email','webhook'])
-- needs a subquery, which SQLite does not allow in CHECK; the app validates it.

CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  clerk_user_id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (created_at GLOB '????-??-??T??:??:??.??????Z' AND created_at NOT GLOB '*[^0-9:.TZ-]*'),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (updated_at GLOB '????-??-??T??:??:??.??????Z' AND updated_at NOT GLOB '*[^0-9:.TZ-]*'),
  verified_notification_emails TEXT DEFAULT '[]' CHECK (verified_notification_emails IS NULL OR json_type(verified_notification_emails) = 'array'),
  webhook_url TEXT,
  webhook_secret TEXT,
  webhook_enabled INTEGER DEFAULT 0 CHECK (webhook_enabled IN (0, 1)),
  first_name TEXT,
  username TEXT UNIQUE CHECK (length(username) <= 30),
  has_seen_welcome INTEGER NOT NULL DEFAULT 0 CHECK (has_seen_welcome IN (0, 1))
);
CREATE INDEX idx_users_clerk_user_id ON users (clerk_user_id);
CREATE INDEX idx_users_email ON users (email);

CREATE TABLE task_executions (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  started_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (started_at GLOB '????-??-??T??:??:??.??????Z' AND started_at NOT GLOB '*[^0-9:.TZ-]*'),
  completed_at TEXT CHECK (completed_at GLOB '????-??-??T??:??:??.??????Z' AND completed_at NOT GLOB '*[^0-9:.TZ-]*'),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  error_message TEXT,
  grounding_sources TEXT CHECK (grounding_sources IS NULL OR json_valid(grounding_sources)),
  created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (created_at GLOB '????-??-??T??:??:??.??????Z' AND created_at NOT GLOB '*[^0-9:.TZ-]*'),
  notification TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  error_category TEXT,
  internal_error TEXT
);
CREATE INDEX idx_task_executions_task_id ON task_executions (task_id);
CREATE INDEX idx_task_executions_feed ON task_executions (started_at DESC)
  WHERE status = 'success' AND notification IS NOT NULL;

CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  search_query TEXT,
  condition_description TEXT,
  condition_met INTEGER DEFAULT 0 CHECK (condition_met IN (0, 1)),
  last_known_state TEXT CHECK (last_known_state IS NULL OR json_valid(last_known_state)),
  last_notified_at TEXT CHECK (last_notified_at GLOB '????-??-??T??:??:??.??????Z' AND last_notified_at NOT GLOB '*[^0-9:.TZ-]*'),
  created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (created_at GLOB '????-??-??T??:??:??.??????Z' AND created_at NOT GLOB '*[^0-9:.TZ-]*'),
  updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (updated_at GLOB '????-??-??T??:??:??.??????Z' AND updated_at NOT GLOB '*[^0-9:.TZ-]*'),
  notification_channels TEXT DEFAULT '["email"]' CHECK (notification_channels IS NULL OR json_type(notification_channels) = 'array'),
  notification_email TEXT,
  webhook_url TEXT,
  webhook_secret TEXT,
  notifications TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(notifications)),
  last_execution_id TEXT REFERENCES task_executions (id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'completed')),
  state_changed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (state_changed_at GLOB '????-??-??T??:??:??.??????Z' AND state_changed_at NOT GLOB '*[^0-9:.TZ-]*'),
  is_public INTEGER DEFAULT 0 CHECK (is_public IN (0, 1)),
  view_count INTEGER DEFAULT 0,
  subscriber_count INTEGER DEFAULT 0,
  forked_from_task_id TEXT REFERENCES tasks (id) ON DELETE SET NULL,
  next_run TEXT CHECK (next_run GLOB '????-??-??T??:??:??.??????Z' AND next_run NOT GLOB '*[^0-9:.TZ-]*'),
  context TEXT CHECK (context IS NULL OR json_valid(context)),
  attached_connector_slugs TEXT NOT NULL DEFAULT '[]' CHECK (json_type(attached_connector_slugs) = 'array'),
  UNIQUE (user_id, name)
);
CREATE INDEX idx_tasks_user_id ON tasks (user_id);
CREATE INDEX idx_tasks_state ON tasks (state);
CREATE INDEX idx_tasks_user_state ON tasks (user_id, state);
CREATE INDEX idx_tasks_is_public ON tasks (is_public) WHERE is_public = 1;
CREATE INDEX idx_tasks_forked_from ON tasks (forked_from_task_id) WHERE forked_from_task_id IS NOT NULL;
CREATE INDEX idx_tasks_public_view_count ON tasks (view_count) WHERE is_public = 1;

CREATE TABLE task_templates (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  name TEXT NOT NULL CHECK (length(name) <= 255),
  description TEXT NOT NULL,
  category TEXT NOT NULL CHECK (length(category) <= 100),
  icon TEXT CHECK (length(icon) <= 50),
  search_query TEXT NOT NULL,
  condition_description TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (created_at GLOB '????-??-??T??:??:??.??????Z' AND created_at NOT GLOB '*[^0-9:.TZ-]*'),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (updated_at GLOB '????-??-??T??:??:??.??????Z' AND updated_at NOT GLOB '*[^0-9:.TZ-]*')
);
CREATE INDEX idx_templates_category ON task_templates (category);
CREATE INDEX idx_templates_active ON task_templates (is_active);

-- Production has no foreign key here; the Alembic history declares one with
-- ON DELETE CASCADE, and the table is empty, so D1 gets the intended one.
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (created_at GLOB '????-??-??T??:??:??.??????Z' AND created_at NOT GLOB '*[^0-9:.TZ-]*'),
  last_used_at TEXT CHECK (last_used_at GLOB '????-??-??T??:??:??.??????Z' AND last_used_at NOT GLOB '*[^0-9:.TZ-]*'),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
);
CREATE INDEX idx_api_keys_user_id ON api_keys (user_id);
CREATE INDEX idx_api_keys_key_hash ON api_keys (key_hash) WHERE is_active = 1;

CREATE TABLE waitlist (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  email TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (created_at GLOB '????-??-??T??:??:??.??????Z' AND created_at NOT GLOB '*[^0-9:.TZ-]*'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'invited', 'converted')),
  invited_at TEXT CHECK (invited_at GLOB '????-??-??T??:??:??.??????Z' AND invited_at NOT GLOB '*[^0-9:.TZ-]*'),
  notes TEXT
);
CREATE INDEX idx_waitlist_status ON waitlist (status);
CREATE INDEX idx_waitlist_created_at ON waitlist (created_at);

CREATE TABLE email_verifications (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  verification_code TEXT NOT NULL,
  verified INTEGER DEFAULT 0 CHECK (verified IN (0, 1)),
  expires_at TEXT NOT NULL CHECK (expires_at GLOB '????-??-??T??:??:??.??????Z' AND expires_at NOT GLOB '*[^0-9:.TZ-]*'),
  verified_at TEXT CHECK (verified_at GLOB '????-??-??T??:??:??.??????Z' AND verified_at NOT GLOB '*[^0-9:.TZ-]*'),
  attempts INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (created_at GLOB '????-??-??T??:??:??.??????Z' AND created_at NOT GLOB '*[^0-9:.TZ-]*')
);
CREATE INDEX idx_email_verifications_code ON email_verifications (verification_code) WHERE verified = 0;
CREATE INDEX idx_email_verifications_user_created ON email_verifications (user_id, created_at);
CREATE UNIQUE INDEX uq_pending_email_verification ON email_verifications (user_id, email) WHERE verified = 0;

CREATE TABLE notification_sends (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks (id) ON DELETE SET NULL,
  recipient_email TEXT NOT NULL,
  notification_type TEXT NOT NULL,
  created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (created_at GLOB '????-??-??T??:??:??.??????Z' AND created_at NOT GLOB '*[^0-9:.TZ-]*'),
  execution_id TEXT REFERENCES task_executions (id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'success',
  error_message TEXT
);
CREATE INDEX idx_notification_sends_user_time ON notification_sends (user_id, created_at);
CREATE INDEX idx_notification_sends_email_time ON notification_sends (recipient_email, created_at);

CREATE TABLE webhook_deliveries (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  task_id TEXT NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
  execution_id TEXT REFERENCES task_executions (id) ON DELETE CASCADE,
  webhook_url TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  signature TEXT,
  http_status INTEGER,
  response_body TEXT,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  delivered_at TEXT CHECK (delivered_at GLOB '????-??-??T??:??:??.??????Z' AND delivered_at NOT GLOB '*[^0-9:.TZ-]*'),
  failed_at TEXT CHECK (failed_at GLOB '????-??-??T??:??:??.??????Z' AND failed_at NOT GLOB '*[^0-9:.TZ-]*'),
  error_message TEXT,
  next_retry_at TEXT CHECK (next_retry_at GLOB '????-??-??T??:??:??.??????Z' AND next_retry_at NOT GLOB '*[^0-9:.TZ-]*'),
  created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (created_at GLOB '????-??-??T??:??:??.??????Z' AND created_at NOT GLOB '*[^0-9:.TZ-]*'),
  config_hash TEXT,
  lease_token TEXT,
  leased_until TEXT CHECK (leased_until GLOB '????-??-??T??:??:??.??????Z' AND leased_until NOT GLOB '*[^0-9:.TZ-]*')
);
CREATE INDEX idx_webhook_deliveries_task_id ON webhook_deliveries (task_id);
CREATE INDEX idx_webhook_deliveries_next_retry ON webhook_deliveries (next_retry_at)
  WHERE delivered_at IS NULL AND failed_at IS NULL;
CREATE UNIQUE INDEX idx_webhook_deliveries_managed_execution ON webhook_deliveries (execution_id)
  WHERE config_hash IS NOT NULL;

CREATE TABLE reserved_usernames (
  username TEXT PRIMARY KEY NOT NULL CHECK (length(username) <= 30)
);

CREATE TABLE user_connectors (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))),
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  toolkit_slug TEXT NOT NULL,
  connected_account_id TEXT,
  status TEXT NOT NULL DEFAULT 'INITIATED'
    CHECK (status IN ('ACTIVE', 'INITIATED', 'INITIALIZING', 'EXPIRED', 'FAILED', 'INACTIVE')),
  status_reason TEXT,
  connected_at TEXT CHECK (connected_at GLOB '????-??-??T??:??:??.??????Z' AND connected_at NOT GLOB '*[^0-9:.TZ-]*'),
  last_used_at TEXT CHECK (last_used_at GLOB '????-??-??T??:??:??.??????Z' AND last_used_at NOT GLOB '*[^0-9:.TZ-]*'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (created_at GLOB '????-??-??T??:??:??.??????Z' AND created_at NOT GLOB '*[^0-9:.TZ-]*'),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z') CHECK (updated_at GLOB '????-??-??T??:??:??.??????Z' AND updated_at NOT GLOB '*[^0-9:.TZ-]*')
);
CREATE INDEX idx_user_connectors_user_id ON user_connectors (user_id);
CREATE INDEX idx_user_connectors_status ON user_connectors (status);
CREATE UNIQUE INDEX uq_user_connectors_user_toolkit ON user_connectors (user_id, toolkit_slug);

-- Production's only updated_at trigger. Postgres overwrote updated_at on every
-- UPDATE; this one fills it only when an UPDATE leaves it unchanged, which
-- avoids re-firing itself. Every UPDATE in today's code sets updated_at = NOW()
-- itself, so the two agree.
CREATE TRIGGER update_user_connectors_updated_at
AFTER UPDATE ON user_connectors
FOR EACH ROW WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE user_connectors
  SET updated_at = strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z'
  WHERE id = NEW.id;
END;
