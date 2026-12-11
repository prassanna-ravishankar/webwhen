-- Shadow role and production CONNECT grants. Run once, as `postgres`, against the
-- `postgres` database of clusterkit-db, after Terraform has created the torale_shadow
-- database (clusterkit terraform/projects/torale).
--
--   psql "$ADMIN_DSN" -v ON_ERROR_STOP=1 -v shadow_password="$PW" -f roles.sql
--
-- The role is created here, not with google_sql_user / gcloud, because Cloud SQL adds
-- those users to cloudsqlsuperuser, which would let the shadow reach production.
-- Rollback for step 3: GRANT CONNECT ON DATABASE torale TO PUBLIC;

\set ON_ERROR_STOP 1
SELECT :'shadow_password' <> '' AS password_given \gset
\if :password_given
\else
  \echo 'set -v shadow_password=...'
  \quit
\endif

BEGIN;

-- 1. Every role that connects to torale today, granted explicitly (evidence: plan section 0).
GRANT CONNECT ON DATABASE torale TO torale, cloudsqlsuperuser,
  cloudsqlobservability, cloudsqlreplica, cloudsqlconnpooladmin;

-- 2. The shadow role, owning only its own database.
CREATE ROLE torale_shadow LOGIN PASSWORD :'shadow_password' CONNECTION LIMIT 16;
-- On PG16 the creator holds ADMIN on the new role but cannot SET ROLE to it, which
-- ALTER ... OWNER needs. Take membership for the handover and drop it only after the
-- ACL changes: a REVOKE from a non-owner is skipped with just a warning.
GRANT torale_shadow TO CURRENT_USER;
ALTER DATABASE torale_shadow OWNER TO torale_shadow;
REVOKE CONNECT ON DATABASE torale_shadow FROM PUBLIC;
REVOKE torale_shadow FROM CURRENT_USER;

-- 3. Close the default: roles without an explicit grant can no longer reach production.
REVOKE CONNECT ON DATABASE torale FROM PUBLIC;

-- Gate: the shadow is outside cloudsqlsuperuser and cannot connect to torale;
-- every production role still can.
DO $$
DECLARE
  missing text;
BEGIN
  IF pg_has_role('torale_shadow', 'cloudsqlsuperuser', 'MEMBER') THEN
    RAISE EXCEPTION 'torale_shadow must not be a member of cloudsqlsuperuser';
  END IF;
  IF EXISTS (
    SELECT FROM pg_database d, aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) a
    WHERE d.datname IN ('torale', 'torale_shadow') AND a.grantee = 0
      AND a.privilege_type = 'CONNECT'
  ) THEN
    RAISE EXCEPTION 'PUBLIC can still connect to torale or torale_shadow';
  END IF;
  IF has_database_privilege('torale_shadow', 'torale', 'CONNECT') THEN
    RAISE EXCEPTION 'torale_shadow can still connect to torale';
  END IF;
  SELECT string_agg(r, ', ') INTO missing
  FROM unnest(ARRAY['torale', 'cloudsqlsuperuser', 'cloudsqlobservability',
                    'cloudsqlreplica', 'cloudsqlconnpooladmin']) AS r
  WHERE NOT has_database_privilege(r, 'torale', 'CONNECT');
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'lost CONNECT on torale: %', missing;
  END IF;
END
$$;

COMMIT;
