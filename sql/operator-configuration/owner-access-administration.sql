-- MANUAL OWNER ADMINISTRATION OPT-IN. No role assignment or business grant changes.
-- First review project identity, backup, existing owner metadata and account ID.
-- Install permission-administration-schema.sql and bootstrap an owner first.
BEGIN;
SET LOCAL search_path=pg_catalog,public;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $owner_console$
DECLARE
 reviewed_user_id integer := NULL; -- REQUIRED: actual reviewed existing owner
 reviewed_institute_id integer := NULL; -- REQUIRED: actual institute
 operator_reason text := ''; -- REQUIRED: actual approval reason, 10-2000 characters
 capability_id integer;
BEGIN
 IF reviewed_user_id IS NULL OR reviewed_user_id<1 OR reviewed_institute_id IS NULL OR reviewed_institute_id<1
 OR operator_reason IS NULL OR length(btrim(operator_reason)) NOT BETWEEN 10 AND 2000 THEN
  RAISE EXCEPTION 'REVIEWED_OWNER_ADMINISTRATION_PARAMETERS_REQUIRED';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls)) THEN
  RAISE EXCEPTION 'PRIVILEGED_SQL_EDITOR_REQUIRED: never disable RLS';
 END IF;
 IF to_regclass('wici_access.owners') IS NULL THEN RAISE EXCEPTION 'EXPLICIT_OWNER_CONFIGURATION_REQUIRED'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('permission-administration:v1',0));
 PERFORM 1 FROM public.users WHERE id=reviewed_user_id AND institute_id=reviewed_institute_id AND is_active FOR UPDATE;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM wici_access.owners WHERE user_id=reviewed_user_id AND institute_id=reviewed_institute_id) THEN
  RAISE EXCEPTION 'ACTIVE_EXPLICIT_INSTITUTE_OWNER_REQUIRED';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.user_permissions up JOIN public.permissions p ON p.id=up.permission_id
 WHERE up.user_id=reviewed_user_id AND p.code='permissions.manage') THEN
  RAISE EXCEPTION 'OWNER_REQUIRES_EXISTING_DIRECT_PERMISSIONS_MANAGE';
 END IF;
 INSERT INTO public.permissions(code,name,description)
 VALUES('permissions.owner-administer','Owner access administration','SQL-approved institute owner administration; direct assignment and explicit ownership required.')
 ON CONFLICT(code) DO NOTHING;
 SELECT id INTO capability_id FROM public.permissions WHERE code='permissions.owner-administer';
 IF NOT FOUND THEN RAISE EXCEPTION 'OWNER_CAPABILITY_MISSING'; END IF;
 IF EXISTS(SELECT 1 FROM public.user_permissions WHERE user_id=reviewed_user_id AND permission_id=capability_id) THEN
  RAISE NOTICE 'Owner capability already configured; existing registration preserved';
  RETURN;
 END IF;
 INSERT INTO public.user_permissions(user_id,permission_id) VALUES(reviewed_user_id,capability_id);
 INSERT INTO public.audit_logs(action,action_type,actor_id,target_type,target_id,description,details)
 VALUES('OWNER_ADMINISTRATION_ENABLED','OWNER_ADMINISTRATION_ENABLED',NULL,'user',reviewed_user_id,operator_reason,
 jsonb_build_object('instituteId',reviewed_institute_id,'reason',operator_reason,'metadata',jsonb_build_object(
 'operation','MANUAL_OWNER_ADMINISTRATION_OPT_IN','databaseOperator',current_user,'userActionClaimed',false),
 'afterData',jsonb_build_object('permissionCode','permissions.owner-administer','userId',reviewed_user_id))::text);
END $owner_console$;
COMMIT;
