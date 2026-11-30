-- MANUAL OWNER BOOTSTRAP. Review the project, account, institute and finite list.
-- First install permission-administration-schema.sql. Never select an owner by role.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='30s';
DO $bootstrap$
DECLARE
 owner_user_id integer := NULL; -- REQUIRED: replace with the reviewed users.id
 owner_institute_id integer := NULL; -- REQUIRED: replace with its institutes.id
 allowed_codes text[] := ARRAY[]::text[]; -- REQUIRED: explicit reviewed permission codes
 operator_reason text := ''; -- REQUIRED: 10-2000 characters explaining approval
 eligible boolean;
BEGIN
 IF owner_user_id IS NULL OR owner_institute_id IS NULL OR owner_user_id<1 OR owner_institute_id<1
 OR allowed_codes IS NULL OR cardinality(allowed_codes)<1 OR operator_reason IS NULL OR length(btrim(operator_reason)) NOT BETWEEN 10 AND 2000 THEN
  RAISE EXCEPTION 'REVIEWED_BOOTSTRAP_PARAMETERS_REQUIRED';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=current_user AND (rolsuper OR rolbypassrls)) THEN RAISE EXCEPTION 'PRIVILEGED_SQL_EDITOR_ROLE_REQUIRED: do not disable RLS'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('permission-administration:v1',0));
 PERFORM 1 FROM public.users WHERE id=owner_user_id AND institute_id=owner_institute_id AND is_active FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'ACTIVE_OWNER_INSTITUTE_REQUIRED'; END IF;
 SELECT EXISTS(SELECT 1 FROM public.users u WHERE u.id=owner_user_id AND
  (lower(btrim(u.role))='admin' OR EXISTS(SELECT 1 FROM public.user_permissions up JOIN public.permissions p ON p.id=up.permission_id WHERE up.user_id=u.id AND p.code='permissions.manage')
  OR EXISTS(SELECT 1 FROM public.roles r JOIN public.role_permissions rp ON rp.role_id=r.id JOIN public.permissions p ON p.id=rp.permission_id WHERE lower(btrim(r.name))=lower(btrim(u.role)) AND p.code='permissions.manage'))) INTO eligible;
 IF NOT eligible THEN RAISE EXCEPTION 'OWNER_REQUIRES_EXISTING_PERMISSIONS_MANAGE'; END IF;
 IF EXISTS(SELECT 1 FROM unnest(allowed_codes) c WHERE NOT wici_access.is_delegable(c) OR NOT EXISTS(SELECT 1 FROM public.permissions WHERE code=c))
 OR cardinality(allowed_codes)<>(SELECT count(DISTINCT c) FROM unnest(allowed_codes)c) THEN
  RAISE EXCEPTION 'UNKNOWN_DUPLICATE_OR_PROTECTED_PERMISSION';
 END IF;
 IF EXISTS(SELECT 1 FROM wici_access.owners WHERE user_id=owner_user_id) THEN
  RAISE EXCEPTION 'OWNER_ALREADY_CONFIGURED: inspect existing state; no overwrite';
 END IF;
 INSERT INTO wici_access.owners(user_id,institute_id) VALUES(owner_user_id,owner_institute_id);
 INSERT INTO wici_access.owner_grants(user_id,permission_code) SELECT owner_user_id,c FROM unnest(allowed_codes)c;
 INSERT INTO public.audit_logs(action,action_type,actor_id,target_type,target_id,description,details)
 VALUES('PERMISSION_ADMIN_OWNER_BOOTSTRAPPED','PERMISSION_ADMIN_OWNER_BOOTSTRAPPED',NULL,'user',owner_user_id,operator_reason,
  jsonb_build_object('instituteId',owner_institute_id,'reason',operator_reason,'metadata',jsonb_build_object('operation','MANUAL_SQL_OWNER_BOOTSTRAP','databaseOperator',current_user,'userActionClaimed',false),'afterData',jsonb_build_object('ownerUserId',owner_user_id,'grantablePermissions',allowed_codes))::text);
END $bootstrap$;
COMMIT;
