-- Production's Postgres schema as of 2026-12-14, from its catalog (columns,
-- constraints, indexes, triggers), for the round-trip test. Not a migration.

CREATE FUNCTION update_updated_at_column() RETURNS trigger AS $$
BEGIN NEW.updated_at = NOW(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

CREATE TABLE alembic_version (
  version_num varchar(32) PRIMARY KEY
);

CREATE TABLE apscheduler_jobs (
  id varchar(191) PRIMARY KEY,
  next_run_time float8,
  job_state bytea NOT NULL
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  clerk_user_id text NOT NULL UNIQUE,
  email text NOT NULL UNIQUE,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  verified_notification_emails text[] DEFAULT ARRAY[]::text[],
  webhook_url text,
  webhook_secret text,
  webhook_enabled boolean DEFAULT false,
  first_name text,
  username varchar(30) UNIQUE,
  has_seen_welcome boolean NOT NULL DEFAULT false
);

CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  search_query text,
  condition_description text,
  condition_met boolean DEFAULT false,
  last_known_state jsonb,
  last_notified_at timestamptz,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  notification_channels text[] DEFAULT ARRAY['email'::text]
    CONSTRAINT check_notification_channels CHECK (notification_channels <@ ARRAY['email'::text, 'webhook'::text]),
  notification_email text,
  webhook_url text,
  webhook_secret text,
  notifications jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_execution_id uuid,
  state varchar NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'paused', 'completed')),
  state_changed_at timestamptz NOT NULL DEFAULT now(),
  is_public boolean DEFAULT false,
  view_count integer DEFAULT 0,
  subscriber_count integer DEFAULT 0,
  forked_from_task_id uuid REFERENCES tasks(id) ON DELETE SET NULL,
  next_run timestamptz,
  context jsonb,
  attached_connector_slugs text[] NOT NULL DEFAULT ARRAY[]::text[],
  CONSTRAINT uq_tasks_user_id_name UNIQUE (user_id, name)
);

CREATE TABLE task_executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  status text NOT NULL,
  started_at timestamptz DEFAULT now(),
  completed_at timestamptz,
  result jsonb,
  error_message text,
  grounding_sources jsonb,
  created_at timestamptz DEFAULT now(),
  notification text,
  retry_count integer NOT NULL DEFAULT 0,
  error_category text,
  internal_error text
);

ALTER TABLE tasks ADD CONSTRAINT fk_tasks_last_execution
  FOREIGN KEY (last_execution_id) REFERENCES task_executions(id) ON DELETE SET NULL;

CREATE TABLE task_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(255) NOT NULL,
  description text NOT NULL,
  category varchar(100) NOT NULL,
  icon varchar(50),
  search_query text NOT NULL,
  condition_description text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  key_prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  is_active boolean NOT NULL DEFAULT true
);

CREATE TABLE waitlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'invited', 'converted')),
  invited_at timestamptz,
  notes text
);

CREATE TABLE email_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email text NOT NULL,
  verification_code text NOT NULL,
  verified boolean DEFAULT false,
  expires_at timestamptz NOT NULL,
  verified_at timestamptz,
  attempts integer DEFAULT 0,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE notification_sends (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id uuid REFERENCES tasks(id) ON DELETE SET NULL,
  recipient_email text NOT NULL,
  notification_type text NOT NULL,
  created_at timestamptz DEFAULT now(),
  execution_id uuid REFERENCES task_executions(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'success',
  error_message text
);

CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  execution_id uuid REFERENCES task_executions(id) ON DELETE CASCADE,
  webhook_url text NOT NULL,
  payload jsonb NOT NULL,
  signature text,
  http_status integer,
  response_body text,
  attempt_number integer NOT NULL DEFAULT 1,
  delivered_at timestamptz,
  failed_at timestamptz,
  error_message text,
  next_retry_at timestamptz,
  created_at timestamptz DEFAULT now(),
  config_hash text,
  lease_token uuid,
  leased_until timestamptz
);

CREATE TABLE reserved_usernames (
  username varchar(30) PRIMARY KEY
);

CREATE TABLE user_connectors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  toolkit_slug text NOT NULL,
  connected_account_id text,
  status text NOT NULL DEFAULT 'INITIATED'
    CHECK (status IN ('ACTIVE', 'INITIATED', 'INITIALIZING', 'EXPIRED', 'FAILED', 'INACTIVE')),
  status_reason text,
  connected_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_user_connectors_user_toolkit ON user_connectors (user_id, toolkit_slug);
CREATE TRIGGER update_user_connectors_updated_at BEFORE UPDATE ON user_connectors
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE memory_hygiene_runs (
  id bigserial PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  mode text NOT NULL,
  roster_size integer NOT NULL,
  kept integer NOT NULL,
  counts jsonb NOT NULL,
  removed jsonb NOT NULL,
  deleted integer,
  applied_at timestamptz,
  consolidations jsonb NOT NULL DEFAULT '[]'::jsonb,
  consolidate_failed jsonb NOT NULL DEFAULT '[]'::jsonb,
  consolidated integer
);
CREATE UNIQUE INDEX uq_pending_email_verification ON email_verifications (user_id, email) WHERE (verified = false);
CREATE INDEX idx_task_executions_feed ON task_executions (started_at DESC) WHERE ((status = 'success') AND (notification IS NOT NULL));
CREATE UNIQUE INDEX idx_webhook_deliveries_managed_execution ON webhook_deliveries (execution_id) WHERE (config_hash IS NOT NULL);
CREATE INDEX idx_api_keys_key_hash ON api_keys (key_hash) WHERE (is_active = true);
CREATE INDEX idx_api_keys_user_id ON api_keys (user_id);
CREATE INDEX idx_email_verifications_code ON email_verifications (verification_code) WHERE (verified = false);
CREATE INDEX idx_email_verifications_user_created ON email_verifications (user_id, created_at);
CREATE INDEX idx_notification_sends_email_time ON notification_sends (recipient_email, created_at);
CREATE INDEX idx_notification_sends_user_time ON notification_sends (user_id, created_at);
CREATE INDEX idx_task_executions_task_id ON task_executions (task_id);
CREATE INDEX idx_tasks_forked_from ON tasks (forked_from_task_id) WHERE (forked_from_task_id IS NOT NULL);
CREATE INDEX idx_tasks_is_public ON tasks (is_public) WHERE (is_public = true);
CREATE INDEX idx_tasks_public_view_count ON tasks (view_count) WHERE (is_public = true);
CREATE INDEX idx_tasks_state ON tasks (state);
CREATE INDEX idx_tasks_user_id ON tasks (user_id);
CREATE INDEX idx_tasks_user_state ON tasks (user_id, state);
CREATE INDEX idx_templates_active ON task_templates (is_active);
CREATE INDEX idx_templates_category ON task_templates (category);
CREATE INDEX idx_user_connectors_status ON user_connectors (status);
CREATE INDEX idx_user_connectors_user_id ON user_connectors (user_id);
CREATE INDEX idx_users_clerk_user_id ON users (clerk_user_id);
CREATE INDEX idx_users_email ON users (email);
CREATE INDEX idx_waitlist_created_at ON waitlist (created_at);
CREATE INDEX idx_waitlist_status ON waitlist (status);
CREATE INDEX idx_webhook_deliveries_next_retry ON webhook_deliveries (next_retry_at) WHERE ((delivered_at IS NULL) AND (failed_at IS NULL));
CREATE INDEX idx_webhook_deliveries_task_id ON webhook_deliveries (task_id);
CREATE INDEX ix_apscheduler_jobs_next_run_time ON apscheduler_jobs (next_run_time);
