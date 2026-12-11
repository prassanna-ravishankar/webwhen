-- Scrub a restored copy of production into the shadow database. Run against
-- torale_shadow ONLY, as torale_shadow, before any shadow process connects:
--   psql "$SHADOW_URL" -v ON_ERROR_STOP=1 -v sample_pct=100 -f sql/scrub.sql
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

-- Users: no real address, webhook target or secret survives.
UPDATE users SET
  email = 'shadow+' || id || '@webwhen.invalid',
  verified_notification_emails = ARRAY[]::text[],
  webhook_url = CASE WHEN webhook_url IS NULL THEN NULL
                     ELSE 'https://webhook-sink.invalid/user/' || id END,
  webhook_secret = CASE WHEN webhook_secret IS NULL THEN NULL
                        ELSE md5(random()::text || id::text) END;

-- Watches: same for task-level targets, including inside the notifications JSONB
-- (custom webhook headers can hold a receiver's credentials).
UPDATE tasks SET
  notification_email = NULL,
  webhook_url = CASE WHEN webhook_url IS NULL THEN NULL
                     ELSE 'https://webhook-sink.invalid/task/' || id END,
  webhook_secret = CASE WHEN webhook_secret IS NULL THEN NULL
                        ELSE md5(random()::text || id::text) END,
  notifications = COALESCE((
    SELECT jsonb_agg(
      CASE n->>'type'
        WHEN 'webhook' THEN n || jsonb_build_object(
          'url', 'https://webhook-sink.invalid/task/' || tasks.id, 'headers', '{}'::jsonb)
        WHEN 'email' THEN n || jsonb_build_object(
          'address', 'shadow+' || tasks.user_id || '@webwhen.invalid')
        ELSE n
      END)
    FROM jsonb_array_elements(tasks.notifications) AS n
  ), '[]'::jsonb)
WHERE notifications IS NOT NULL AND jsonb_typeof(notifications) = 'array';

-- Anything that would replay or that holds PII the shadow does not use.
TRUNCATE apscheduler_jobs, webhook_deliveries, email_verifications,
         notification_sends, waitlist, api_keys, memory_hygiene_runs;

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
