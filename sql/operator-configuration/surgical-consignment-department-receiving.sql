-- MANUAL DATABASE MIGRATION REQUIRED. Apply after SQL 053.
-- Keep historical warehouse references and the existing independent attestations.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE public.surgical_consignment_department_settings
  DROP CONSTRAINT IF EXISTS surgical_consignment_department_settings_check;
ALTER TABLE public.surgical_consignment_department_settings
  ADD CONSTRAINT surgical_consignment_department_settings_check
  CHECK (NOT is_enabled OR nurse_id IS NOT NULL);
COMMIT;
