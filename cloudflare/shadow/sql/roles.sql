-- Shadow role and production CONNECT grants. Run once, as `postgres`, against the
-- `postgres` database of clusterkit-db, after Terraform has created the torale_shadow
-- database (clusterkit terraform/projects/torale).
--
--   SHADOW_PASSWORD_VERIFIER='SCRAM-SHA-256$4096:...' \
--     psql "$ADMIN_DSN" -X -v ON_ERROR_STOP=1 -f roles.sql
--
-- The password arrives as a SCRAM verifier, through the environment: never on the
-- command line (visible in ps) and never in plain text in the statement (which can land
-- in statement or audit logs).
--
-- The role is created here, not with google_sql_user / gcloud, because Cloud SQL adds
-- those users to cloudsqlsuperuser, which would let the shadow reach production.
-- Rollback for step 3: GRANT CONNECT ON DATABASE torale TO PUBLIC;
--
-- Other databases on the instance (postgres, template1, other tenants) keep PUBLIC
-- CONNECT: changing their ACLs is out of scope here. torale_shadow can open a session
-- there but holds no privileges on their objects (PG16 gives PUBLIC no CREATE on
-- public and no table access by default).

\set ON_ERROR_STOP 1
\getenv shadow_verifier SHADOW_PASSWORD_VERIFIER
\if :{?shadow_verifier}
\else
  \set shadow_verifier ''
\endif
SELECT :'shadow_verifier' LIKE 'SCRAM-SHA-256$%' AS verifier_given \gset
\if :verifier_given
\else
  DO $$ BEGIN
    RAISE EXCEPTION 'export SHADOW_PASSWORD_VERIFIER as a SCRAM-SHA-256 verifier, not a password';
  END $$;
\endif

BEGIN;

-- 1. Every role that can connect to torale today, whether through PUBLIC or an
--    explicit grant, gets an explicit grant, so revoking PUBLIC cannot lock it out.
CREATE TEMP TABLE prod_connect ON COMMIT DROP AS
  SELECT rolname FROM pg_roles
  WHERE has_database_privilege(oid, 'torale', 'CONNECT')
    AND rolname !~ '^pg_' AND rolname <> 'torale_shadow';
DO $$
DECLARE
  r text;
BEGIN
  FOR r IN SELECT rolname FROM prod_connect LOOP
    EXECUTE format('GRANT CONNECT ON DATABASE torale TO %I', r);
  END LOOP;
END
$$;

-- 2. The shadow role, owning only its own database.
CREATE ROLE torale_shadow LOGIN PASSWORD :'shadow_verifier' CONNECTION LIMIT 16;
-- On PG16 the creator holds ADMIN on the new role but cannot SET ROLE to it, which
-- ALTER ... OWNER needs. Take membership for the handover and drop it only after the
-- ACL changes: a REVOKE from a non-owner is skipped with just a warning.
GRANT torale_shadow TO CURRENT_USER;
ALTER DATABASE torale_shadow OWNER TO torale_shadow;
REVOKE CONNECT ON DATABASE torale_shadow FROM PUBLIC;
REVOKE torale_shadow FROM CURRENT_USER;

-- 3. Close the default: roles without an explicit grant can no longer reach production.
REVOKE CONNECT ON DATABASE torale FROM PUBLIC;

-- Gate: the shadow is outside cloudsqlsuperuser and cannot connect to torale; every
-- role that could connect before still can. Any failure rolls back the whole script.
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
  IF NOT EXISTS (SELECT FROM prod_connect) THEN
    RAISE EXCEPTION 'found no role that connects to torale; refusing to revoke PUBLIC';
  END IF;
  SELECT string_agg(rolname, ', ') INTO missing
  FROM prod_connect WHERE NOT has_database_privilege(rolname, 'torale', 'CONNECT');
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'lost CONNECT on torale: %', missing;
  END IF;
END
$$;

COMMIT;
