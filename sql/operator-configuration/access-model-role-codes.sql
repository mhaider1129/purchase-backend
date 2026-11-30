-- MANUAL STABLE ROLE IDENTITY REGISTRATION. No permission or role assignment.
-- Review actual role ID/name and duplicate-name diagnostics first. Never infer IDs.
BEGIN;
SET LOCAL search_path=pg_catalog,public;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $register$
DECLARE
 reviewed_role_id integer := NULL; -- REQUIRED: reviewed existing roles.id
 stable_code text := ''; -- REQUIRED: e.g. requester; immutable application identity
 operator_reason text := ''; -- REQUIRED: 10-2000 characters
 role_name text;
BEGIN
 IF reviewed_role_id IS NULL OR reviewed_role_id<1 OR stable_code IS NULL OR stable_code !~ '^[a-z][a-z0-9-]{2,79}$'
 OR operator_reason IS NULL OR length(btrim(operator_reason)) NOT BETWEEN 10 AND 2000 THEN RAISE EXCEPTION 'REVIEWED_ROLE_CODE_PARAMETERS_REQUIRED'; END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls)) THEN RAISE EXCEPTION 'PRIVILEGED_SQL_EDITOR_REQUIRED: never disable RLS'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('permission-administration:v1',0));
 SELECT name INTO role_name FROM public.roles WHERE id=reviewed_role_id FOR SHARE;
 IF role_name IS NULL THEN RAISE EXCEPTION 'ROLE_NOT_FOUND'; END IF;
 IF (SELECT count(*) FROM public.roles WHERE lower(btrim(name))=lower(btrim(role_name)))<>1 THEN RAISE EXCEPTION 'AMBIGUOUS_LEGACY_ROLE_NAME: review before registering'; END IF;
 IF EXISTS(SELECT 1 FROM wici_access_model.role_codes WHERE role_id=reviewed_role_id OR code=stable_code) THEN RAISE EXCEPTION 'ROLE_CODE_ALREADY_REGISTERED: no overwrite'; END IF;
 INSERT INTO wici_access_model.role_codes(role_id,code,recorded_by,reason) VALUES(reviewed_role_id,stable_code,current_user,operator_reason);
 INSERT INTO public.audit_logs(action,action_type,actor_id,target_type,target_id,description,details)
 VALUES('ACCESS_MODEL_ROLE_CODE_REGISTERED','ACCESS_MODEL_ROLE_CODE_REGISTERED',NULL,'role',reviewed_role_id,operator_reason,
 jsonb_build_object('metadata',jsonb_build_object('operation','MANUAL_ROLE_CODE_REGISTRATION','databaseOperator',current_user,'userActionClaimed',false),'afterData',jsonb_build_object('roleId',reviewed_role_id,'code',stable_code),'reason',operator_reason)::text);
END $register$;
COMMIT;
