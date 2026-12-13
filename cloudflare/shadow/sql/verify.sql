-- Gate before the shadow scheduler starts. Fails (non-zero exit) unless every check
-- reads 0; deploy.py deploy runs it and refuses to deploy otherwise:
--   psql "$SHADOW_URL" -X -v ON_ERROR_STOP=1 -f sql/verify.sql
-- Any error (a missing table, a renamed column) also fails it: a check that cannot
-- run is a check that did not pass.

\set ON_ERROR_STOP 1

DO $$
DECLARE
  checks text[][] := ARRAY[
    ['wrong database', $q$SELECT (current_database() <> 'torale_shadow')::int$q$],
    ['scrub not recorded', $q$SELECT (to_regclass('public.shadow_meta') IS NULL)::int$q$],
    ['user emails', $q$SELECT count(*) FROM users WHERE email NOT LIKE '%@webwhen.invalid'$q$],
    ['user identities', $q$SELECT count(*) FROM users
       WHERE clerk_user_id NOT LIKE 'shadow\_%' OR first_name IS NOT NULL
          OR username IS NOT NULL$q$],
    ['verified emails', $q$SELECT count(*) FROM users
       WHERE cardinality(verified_notification_emails) > 0$q$],
    ['user webhooks', $q$SELECT count(*) FROM users
       WHERE webhook_url IS NOT NULL AND webhook_url NOT LIKE 'https://webhook-sink.invalid/%'$q$],
    ['task emails', $q$SELECT count(*) FROM tasks WHERE notification_email IS NOT NULL$q$],
    ['task webhooks', $q$SELECT count(*) FROM tasks
       WHERE webhook_url IS NOT NULL AND webhook_url NOT LIKE 'https://webhook-sink.invalid/%'$q$],
    ['task context', $q$SELECT count(*) FROM tasks WHERE context IS NOT NULL$q$],
    ['notifications not a list', $q$SELECT count(*) FROM tasks
       WHERE notifications IS NOT NULL AND jsonb_typeof(notifications) <> 'array'$q$],
    ['notification entries', $q$SELECT count(*) FROM tasks,
       jsonb_array_elements(CASE WHEN jsonb_typeof(notifications) = 'array'
                                 THEN notifications ELSE '[]'::jsonb END) AS n
       WHERE NOT (n = jsonb_build_object('type', 'webhook',
                    'url', 'https://webhook-sink.invalid/task/' || tasks.id, 'method', 'POST')
               OR n = jsonb_build_object('type', 'email',
                    'address', 'shadow+' || tasks.user_id || '@webwhen.invalid'))$q$],
    ['addresses anywhere in tasks', $q$SELECT count(*) FROM tasks,
       jsonb_path_query(COALESCE(notifications, '[]'::jsonb), 'strict $.**') AS v
       WHERE jsonb_typeof(v) = 'string'
         AND (((v #>> '{}') ~* '(://|^//|www\.)'
               AND (v #>> '{}') NOT LIKE 'https://webhook-sink.invalid/%')
           OR ((v #>> '{}') LIKE '%@%' AND (v #>> '{}') NOT LIKE '%@webwhen.invalid'))$q$],
    ['webhook deliveries', $q$SELECT count(*) FROM webhook_deliveries$q$],
    ['notification sends', $q$SELECT count(*) FROM notification_sends$q$],
    ['email verifications', $q$SELECT count(*) FROM email_verifications$q$],
    ['connectors', $q$SELECT count(*) FROM user_connectors$q$],
    ['api keys', $q$SELECT count(*) FROM api_keys$q$],
    ['waitlist', $q$SELECT count(*) FROM waitlist$q$]
  ];
  n bigint;
  failed text := '';
BEGIN
  FOR i IN 1 .. array_length(checks, 1) LOOP
    EXECUTE checks[i][2] INTO n;
    IF n IS NULL OR n <> 0 THEN
      failed := failed || format(E'\n  %s: %s', checks[i][1], coalesce(n::text, 'null'));
    END IF;
  END LOOP;
  -- Created by the scheduler at runtime, so it may not exist yet.
  IF to_regclass('public.apscheduler_jobs') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM apscheduler_jobs' INTO n;
    IF n <> 0 THEN
      failed := failed || format(E'\n  scheduler jobs: %s', n);
    END IF;
  END IF;
  IF failed <> '' THEN
    RAISE EXCEPTION 'shadow verify failed:%', failed;
  END IF;
  RAISE NOTICE 'shadow verify passed (% checks)', array_length(checks, 1);
END
$$;
