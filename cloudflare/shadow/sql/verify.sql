-- Gate before the shadow scheduler starts: every row must read 0.
--   psql "$SHADOW_URL" -X -A -t -f sql/verify.sql
SELECT 'wrong database', (current_database() <> 'torale_shadow')::int
UNION ALL SELECT 'user emails', count(*) FROM users WHERE email NOT LIKE '%@webwhen.invalid'
UNION ALL SELECT 'verified emails', count(*) FROM users
  WHERE cardinality(verified_notification_emails) > 0
UNION ALL SELECT 'user webhooks', count(*) FROM users
  WHERE webhook_url IS NOT NULL AND webhook_url NOT LIKE 'https://webhook-sink.invalid/%'
UNION ALL SELECT 'task emails', count(*) FROM tasks WHERE notification_email IS NOT NULL
UNION ALL SELECT 'task webhooks', count(*) FROM tasks
  WHERE webhook_url IS NOT NULL AND webhook_url NOT LIKE 'https://webhook-sink.invalid/%'
UNION ALL SELECT 'notification targets', count(*) FROM tasks,
  jsonb_array_elements(CASE WHEN jsonb_typeof(notifications) = 'array'
                            THEN notifications ELSE '[]'::jsonb END) AS n
  WHERE (n->>'type' = 'webhook' AND (n->>'url' NOT LIKE 'https://webhook-sink.invalid/%'
                                     OR COALESCE(n->'headers', '{}'::jsonb) <> '{}'::jsonb))
     OR (n->>'type' = 'email' AND n->>'address' IS NOT NULL
         AND n->>'address' NOT LIKE '%@webwhen.invalid')
UNION ALL SELECT 'scheduler jobs', count(*) FROM apscheduler_jobs
UNION ALL SELECT 'webhook deliveries', count(*) FROM webhook_deliveries
UNION ALL SELECT 'scrub not recorded', (to_regclass('public.shadow_meta') IS NULL)::int;
