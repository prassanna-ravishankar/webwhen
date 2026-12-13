-- Scrub a restored copy of production into the shadow database. Run against
-- torale_shadow ONLY, as torale_shadow, before any shadow process connects:
--   psql "$SHADOW_URL" -v ON_ERROR_STOP=1 -v sample_pct=100 -f sql/scrub.sql
-- The restore must also run as torale_shadow (pg_restore --no-owner --role=torale_shadow),
-- so it owns every table; otherwise this script fails on the first UPDATE.
-- verify.sql must then pass before the shadow is deployed (deploy.py deploy runs it).
-- Every user-reachable target becomes an RFC 6761 .invalid address; anything that
-- would replay (scheduler jobs, pending webhooks) or carries PII the shadow does not
-- need is removed. sample_pct < 100 pauses a deterministic subset of watches.

\if :{?sample_pct}
\else
  \set sample_pct 100
\endif

BEGIN;

-- Refuse to run anywhere but the shadow database.
DO $$
BEGIN
  IF current_database() <> 'torale_shadow' THEN
    RAISE EXCEPTION 'scrub.sql must run against torale_shadow, not %', current_database();
  END IF;
END $$;

-- Users: no real address, name, identity, webhook target or secret survives.
UPDATE users SET
  email = 'shadow+' || id || '@webwhen.invalid',
  clerk_user_id = 'shadow_' || id,
  first_name = NULL,
  username = NULL,
  verified_notification_emails = ARRAY[]::text[],
  webhook_url = CASE WHEN webhook_url IS NULL THEN NULL
                     ELSE 'https://webhook-sink.invalid/user/' || id END,
  webhook_secret = CASE WHEN webhook_secret IS NULL THEN NULL
                        ELSE md5(random()::text || id::text) END;

-- Watches: same for task-level targets. Notification entries are rebuilt, not
-- merged into, so nothing from the original entry survives (custom headers can hold
-- a receiver's credentials). Only well-formed email and webhook entries are kept,
-- whatever the case of their type; anything else in the column is dropped.
-- context is echoed into webhook payloads and is not needed to run a watch.
UPDATE tasks SET
  notification_email = NULL,
  context = NULL,
  webhook_url = CASE WHEN webhook_url IS NULL THEN NULL
                     ELSE 'https://webhook-sink.invalid/task/' || id END,
  webhook_secret = CASE WHEN webhook_secret IS NULL THEN NULL
                        ELSE md5(random()::text || id::text) END,
  notifications = CASE WHEN jsonb_typeof(notifications) = 'array' THEN COALESCE((
    SELECT jsonb_agg(
      CASE lower(n->>'type')
        WHEN 'webhook' THEN jsonb_build_object(
          'type', 'webhook', 'url', 'https://webhook-sink.invalid/task/' || tasks.id,
          'method', 'POST')
        WHEN 'email' THEN jsonb_build_object(
          'type', 'email', 'address', 'shadow+' || tasks.user_id || '@webwhen.invalid')
      END)
    FROM jsonb_array_elements(tasks.notifications) AS n
    WHERE jsonb_typeof(n) = 'object' AND lower(n->>'type') IN ('webhook', 'email')
  ), '[]'::jsonb) ELSE '[]'::jsonb END
WHERE notifications IS NOT NULL OR context IS NOT NULL OR notification_email IS NOT NULL
   OR webhook_url IS NOT NULL OR webhook_secret IS NOT NULL;

-- Anything that would replay or that holds PII the shadow does not use.
-- apscheduler_jobs is created by the scheduler at runtime, so it may be absent.
DO $$
BEGIN
  IF to_regclass('public.apscheduler_jobs') IS NOT NULL THEN
    TRUNCATE apscheduler_jobs;
  END IF;
END $$;
-- user_connectors holds Composio connected-account ids.
TRUNCATE webhook_deliveries, email_verifications, notification_sends, waitlist,
         api_keys, memory_hygiene_runs, user_connectors;

-- Optional sample: pause watches outside a stable hash bucket of their id.
UPDATE tasks SET state = 'paused'
WHERE state = 'active'
  AND (('x' || substr(md5(id::text), 1, 8))::bit(32)::bigint % 100) >= :sample_pct;

CREATE TABLE IF NOT EXISTS shadow_meta (
  scrubbed_at timestamptz NOT NULL DEFAULT now(),
  snapshot_at timestamptz NOT NULL,
  sample_pct int NOT NULL
);
-- The newest execution copied from production marks the snapshot.
INSERT INTO shadow_meta (snapshot_at, sample_pct)
SELECT COALESCE(max(started_at), now()), :sample_pct FROM task_executions;

COMMIT;
