-- MANUAL DATABASE MIGRATION REQUIRED. New optional feature only; never auto-run.
-- No business records, user grants, release receipts or attestations are changed.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
 IF to_regnamespace('wici_access') IS NOT NULL THEN
  RAISE EXCEPTION 'WICI_ACCESS_ALREADY_EXISTS: verify the installed feature; do not overwrite or replay';
 END IF;
 IF to_regclass('public.users') IS NULL OR to_regclass('public.institutes') IS NULL
 OR to_regclass('public.permissions') IS NULL OR to_regclass('public.audit_logs') IS NULL THEN
  RAISE EXCEPTION 'CANONICAL_ACCESS_PREREQUISITES_MISSING';
 END IF;
END $preflight$;
CREATE SCHEMA wici_access;
REVOKE ALL ON SCHEMA wici_access FROM PUBLIC;
CREATE FUNCTION wici_access.is_delegable(code text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $delegable$
 SELECT code ~ '^[a-z0-9][a-z0-9.-]*$' AND code !~ '^(permissions[.]|roles[.]|users[.]|organization[.]|finance[.]|approval-authority[.]|approval-policy[.]|approvals[.](override|self-approve)|requests[.]cross-|procure-to-pay[.](payments|vouchers)[.])'
$delegable$;
CREATE TABLE wici_access.owners (
 user_id integer PRIMARY KEY REFERENCES public.users(id) ON DELETE RESTRICT,
 institute_id integer NOT NULL REFERENCES public.institutes(id) ON DELETE RESTRICT,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(user_id,institute_id)
);
CREATE TABLE wici_access.owner_grants (
 user_id integer NOT NULL REFERENCES wici_access.owners(user_id) ON DELETE RESTRICT,
 permission_code text NOT NULL REFERENCES public.permissions(code) ON DELETE RESTRICT,
 PRIMARY KEY(user_id,permission_code),
 CHECK(wici_access.is_delegable(permission_code))
);
CREATE TABLE wici_access.delegations (
 user_id integer PRIMARY KEY REFERENCES public.users(id) ON DELETE RESTRICT,
 institute_id integer NOT NULL REFERENCES public.institutes(id) ON DELETE RESTRICT,
 configured_by integer NOT NULL,
 active boolean NOT NULL DEFAULT true,
 revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
 updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(configured_by,institute_id) REFERENCES wici_access.owners(user_id,institute_id) ON DELETE RESTRICT
);
CREATE TABLE wici_access.delegation_grants (
 user_id integer NOT NULL REFERENCES wici_access.delegations(user_id) ON DELETE RESTRICT,
 permission_code text NOT NULL REFERENCES public.permissions(code) ON DELETE RESTRICT,
 PRIMARY KEY(user_id,permission_code),
 CHECK(wici_access.is_delegable(permission_code))
);
CREATE FUNCTION wici_access.check_institute() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $identity$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=NEW.user_id AND institute_id=NEW.institute_id) THEN
  RAISE EXCEPTION 'ACCESS_USER_INSTITUTE_MISMATCH';
 END IF;
 RETURN NEW;
END
$identity$;
CREATE TRIGGER owners_institute BEFORE INSERT OR UPDATE ON wici_access.owners
 FOR EACH ROW EXECUTE FUNCTION wici_access.check_institute();
CREATE TRIGGER delegations_institute BEFORE INSERT OR UPDATE ON wici_access.delegations
 FOR EACH ROW EXECUTE FUNCTION wici_access.check_institute();
ALTER TABLE wici_access.owners ENABLE ROW LEVEL SECURITY;
ALTER TABLE wici_access.owners FORCE ROW LEVEL SECURITY;
ALTER TABLE wici_access.owner_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE wici_access.owner_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE wici_access.delegations ENABLE ROW LEVEL SECURITY;
ALTER TABLE wici_access.delegations FORCE ROW LEVEL SECURITY;
ALTER TABLE wici_access.delegation_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE wici_access.delegation_grants FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA wici_access FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA wici_access FROM PUBLIC;
DO $acl$
DECLARE browser text; t text;
BEGIN
 FOREACH browser IN ARRAY ARRAY['anon','authenticated'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=browser) THEN
   EXECUTE format('REVOKE ALL ON SCHEMA wici_access FROM %I',browser);
   EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA wici_access FROM %I',browser);
   EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA wici_access FROM %I',browser);
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='purchase_backend') THEN
  REVOKE ALL ON SCHEMA wici_access FROM purchase_backend;
  REVOKE ALL ON ALL TABLES IN SCHEMA wici_access FROM purchase_backend;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA wici_access FROM purchase_backend;
  GRANT USAGE ON SCHEMA wici_access TO purchase_backend;
  GRANT SELECT ON ALL TABLES IN SCHEMA wici_access TO purchase_backend;
  GRANT INSERT,UPDATE,DELETE ON wici_access.delegations,wici_access.delegation_grants TO purchase_backend;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA wici_access TO purchase_backend;
  FOREACH t IN ARRAY ARRAY['owners','owner_grants'] LOOP
   EXECUTE format('CREATE POLICY backend_read ON wici_access.%I FOR SELECT TO purchase_backend USING(true)',t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['delegations','delegation_grants'] LOOP
   EXECUTE format('CREATE POLICY backend_write ON wici_access.%I FOR ALL TO purchase_backend USING(true) WITH CHECK(true)',t);
  END LOOP;
 END IF;
END $acl$;
DO $postflight$
DECLARE browser text; relation_name text;
BEGIN
 FOREACH browser IN ARRAY ARRAY['anon','authenticated'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=browser) THEN
   IF has_schema_privilege(browser,'wici_access','USAGE,CREATE') THEN RAISE EXCEPTION 'BROWSER_INHERITED_SCHEMA_PRIVILEGE'; END IF;
   FOREACH relation_name IN ARRAY ARRAY['owners','owner_grants','delegations','delegation_grants'] LOOP
    IF has_table_privilege(browser,'wici_access.'||relation_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN RAISE EXCEPTION 'BROWSER_INHERITED_TABLE_PRIVILEGE'; END IF;
   END LOOP;
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='purchase_backend') THEN
  IF has_table_privilege('purchase_backend','wici_access.owners','INSERT,UPDATE,DELETE') OR has_table_privilege('purchase_backend','wici_access.owner_grants','INSERT,UPDATE,DELETE') THEN RAISE EXCEPTION 'BACKEND_OWNER_METADATA_MUST_BE_READ_ONLY'; END IF;
 END IF;
END $postflight$;
COMMIT;
