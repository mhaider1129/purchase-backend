-- MANUAL DATABASE MIGRATION REQUIRED. Additive personnel / PROPOSED roles only.
-- No live permission, legacy role, approval, business row or release evidence changes.
BEGIN;
SET LOCAL search_path=pg_catalog,public;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='60s';
DO $preflight$
BEGIN
 IF to_regnamespace('wici_access_model') IS NOT NULL THEN RAISE EXCEPTION 'ACCESS_MODEL_ALREADY_EXISTS: inspect; do not overwrite'; END IF;
 IF to_regclass('wici_access.owners') IS NULL OR to_regclass('public.users') IS NULL
 OR to_regclass('public.roles') IS NULL OR to_regclass('public.departments') IS NULL
 OR to_regclass('public.warehouses') IS NULL OR to_regclass('public.audit_logs') IS NULL THEN RAISE EXCEPTION 'ACCESS_MODEL_PREREQUISITES_MISSING'; END IF;
END $preflight$;
CREATE SCHEMA wici_access_model;
REVOKE ALL ON SCHEMA wici_access_model FROM PUBLIC;
CREATE TABLE wici_access_model.personnel_profiles (
 user_id integer PRIMARY KEY REFERENCES public.users(id) ON DELETE RESTRICT,
 institute_id integer NOT NULL REFERENCES public.institutes(id) ON DELETE RESTRICT,
 job_title text NOT NULL DEFAULT '' CHECK(char_length(job_title)<=120),
 profession text NOT NULL DEFAULT '' CHECK(char_length(profession)<=120),
 revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
 updated_by integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE wici_access_model.role_codes (
 role_id integer PRIMARY KEY REFERENCES public.roles(id) ON DELETE RESTRICT,
 code text NOT NULL UNIQUE CHECK(code ~ '^[a-z][a-z0-9-]{2,79}$'),
 recorded_by text NOT NULL,
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 10 AND 2000),
 recorded_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE wici_access_model.role_proposals (
 id uuid PRIMARY KEY,
 user_id integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 institute_id integer NOT NULL REFERENCES public.institutes(id) ON DELETE RESTRICT,
 role_id integer NOT NULL REFERENCES wici_access_model.role_codes(role_id) ON DELETE RESTRICT,
 department_id integer REFERENCES public.departments(id) ON DELETE RESTRICT,
 warehouse_id integer REFERENCES public.warehouses(id) ON DELETE RESTRICT,
 valid_from timestamptz NOT NULL,
 valid_until timestamptz NOT NULL,
 permission_codes text[] NOT NULL,
 grants_digest text NOT NULL CHECK(grants_digest ~ '^[a-f0-9]{64}$'),
 status text NOT NULL DEFAULT 'PROPOSED',
 created_by integer NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
 created_at timestamptz NOT NULL DEFAULT now(),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 10 AND 2000),
 revoked_by integer REFERENCES public.users(id) ON DELETE RESTRICT,
 revoked_at timestamptz,
 revocation_reason text,
 CHECK(department_id IS NULL OR warehouse_id IS NULL),
 CHECK(isfinite(valid_from) AND isfinite(valid_until) AND valid_until>valid_from),
 CHECK((status='PROPOSED' AND revoked_by IS NULL AND revoked_at IS NULL AND revocation_reason IS NULL)
 OR (status='REVOKED' AND revoked_by IS NOT NULL AND revoked_at IS NOT NULL AND revocation_reason IS NOT NULL AND length(btrim(revocation_reason)) BETWEEN 10 AND 2000))
);
CREATE FUNCTION wici_access_model.check_scope() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $scope$
BEGIN
 IF TG_TABLE_NAME='role_proposals' AND TG_OP='UPDATE' THEN
  IF OLD.status<>'PROPOSED' OR NEW.status<>'REVOKED'
  OR (to_jsonb(NEW)-ARRAY['status','revoked_by','revoked_at','revocation_reason']::text[])<>(to_jsonb(OLD)-ARRAY['status','revoked_by','revoked_at','revocation_reason']::text[]) THEN
   RAISE EXCEPTION 'ROLE_PROPOSAL_IMMUTABLE_USE_REVOCATION';
  END IF;
  -- Withdraw the unchanged historical proposal even if its scope is no longer valid.
  RETURN NEW;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.users WHERE id=NEW.user_id AND institute_id=NEW.institute_id) THEN RAISE EXCEPTION 'ACCESS_MODEL_USER_INSTITUTE_MISMATCH'; END IF;
 IF TG_TABLE_NAME='role_proposals' THEN
  IF NEW.department_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.departments WHERE id=NEW.department_id AND institute_id=NEW.institute_id) THEN RAISE EXCEPTION 'ACCESS_MODEL_DEPARTMENT_MISMATCH'; END IF;
  IF NEW.warehouse_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.warehouses WHERE id=NEW.warehouse_id AND institute_id=NEW.institute_id AND is_active IS DISTINCT FROM false) THEN RAISE EXCEPTION 'ACCESS_MODEL_WAREHOUSE_MISMATCH'; END IF;
 END IF;
 RETURN NEW;
END
$scope$;
CREATE TRIGGER personnel_scope BEFORE INSERT OR UPDATE ON wici_access_model.personnel_profiles FOR EACH ROW EXECUTE FUNCTION wici_access_model.check_scope();
CREATE TRIGGER proposal_scope BEFORE INSERT OR UPDATE ON wici_access_model.role_proposals FOR EACH ROW EXECUTE FUNCTION wici_access_model.check_scope();
ALTER TABLE wici_access_model.personnel_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE wici_access_model.personnel_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE wici_access_model.role_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE wici_access_model.role_codes FORCE ROW LEVEL SECURITY;
ALTER TABLE wici_access_model.role_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE wici_access_model.role_proposals FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA wici_access_model FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA wici_access_model FROM PUBLIC;
DO $acl$
DECLARE browser text; t text;
BEGIN
 FOREACH browser IN ARRAY ARRAY['anon','authenticated'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=browser) THEN
   EXECUTE format('REVOKE ALL ON SCHEMA wici_access_model FROM %I',browser);
   EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA wici_access_model FROM %I',browser);
   EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA wici_access_model FROM %I',browser);
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='purchase_backend') THEN
  REVOKE ALL ON SCHEMA wici_access_model FROM purchase_backend;
  REVOKE ALL ON ALL TABLES IN SCHEMA wici_access_model FROM purchase_backend;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA wici_access_model FROM purchase_backend;
  GRANT USAGE ON SCHEMA wici_access_model TO purchase_backend;
  GRANT SELECT ON ALL TABLES IN SCHEMA wici_access_model TO purchase_backend;
  GRANT INSERT,UPDATE ON wici_access_model.personnel_profiles,wici_access_model.role_proposals TO purchase_backend;
  GRANT EXECUTE ON FUNCTION wici_access_model.check_scope() TO purchase_backend;
  CREATE POLICY backend_read ON wici_access_model.role_codes FOR SELECT TO purchase_backend USING(true);
  FOREACH t IN ARRAY ARRAY['personnel_profiles','role_proposals'] LOOP
   EXECUTE format('CREATE POLICY backend_write ON wici_access_model.%I FOR ALL TO purchase_backend USING(true) WITH CHECK(true)',t);
  END LOOP;
 END IF;
END $acl$;
DO $postflight$
DECLARE browser text;
BEGIN
 FOREACH browser IN ARRAY ARRAY['anon','authenticated'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=browser) THEN
   IF has_schema_privilege(browser,'wici_access_model','USAGE,CREATE') OR EXISTS(
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='wici_access_model' AND c.relkind='r' AND has_table_privilege(browser,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) OR has_function_privilege(browser,'wici_access_model.check_scope()','EXECUTE') THEN RAISE EXCEPTION 'BROWSER_INHERITED_ACCESS_FORBIDDEN'; END IF;
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='purchase_backend') THEN
  IF has_schema_privilege('purchase_backend','wici_access_model','CREATE') OR has_table_privilege('purchase_backend','wici_access_model.role_codes','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') OR has_table_privilege('purchase_backend','wici_access_model.personnel_profiles','DELETE,TRUNCATE,TRIGGER') OR has_table_privilege('purchase_backend','wici_access_model.role_proposals','DELETE,TRUNCATE,TRIGGER') THEN RAISE EXCEPTION 'UNSAFE_BACKEND_ACCESS_MODEL_PRIVILEGES'; END IF;
 END IF;
END $postflight$;
COMMIT;
