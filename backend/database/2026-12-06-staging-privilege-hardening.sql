-- SnapUp Events | PostgreSQL 17
-- Records the ACL changes applied manually to staging on 2026-12-06.
-- Intended target: staging project dphfvonqiyyatavhtbui ONLY.
-- MANUAL REVIEW: confirm the target project in the dashboard/connection first.
-- The schema guard below checks patch prerequisites, NOT project identity.
-- Do not include in automatic deployment or replay against production.
-- Run as postgres, or a suitably authorized role. No business-data changes.

BEGIN;

-- Fail closed on a database without the expected staging schema prerequisites.
DO $$
BEGIN
    IF current_user <> 'postgres' THEN
        RAISE EXCEPTION 'SNAPUP_EXPECTED_POSTGRES_ROLE';
    END IF;
    IF to_regclass('public.upload_admission_leases') IS NULL
        OR to_regclass('public.upload_admission_policy') IS NULL
        OR to_regclass('public.upload_quota_reservations') IS NULL
        OR to_regclass('public.video_worker_attempts') IS NULL
        OR to_regprocedure('public.rls_auto_enable()') IS NULL THEN
        RAISE EXCEPTION 'SNAPUP_STAGING_SCHEMA_PREREQUISITES_MISSING';
    END IF;
END;
$$;

-- 1. Default privileges: no implicit table grants to external API roles.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE ALL PRIVILEGES ON TABLES FROM anon, authenticated;

-- 2. Default function EXECUTE: global PUBLIC grant must be revoked globally.
-- This affects future functions created by postgres in ALL schemas.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres
    REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;

-- 3. Restrict the existing event-trigger function, without dropping the trigger.
REVOKE EXECUTE ON FUNCTION public.rls_auto_enable()
    FROM PUBLIC, anon, authenticated;

-- 4. Remove non-CRUD management privileges from the backend role.
REVOKE TRUNCATE, REFERENCES, TRIGGER, MAINTAIN
    ON ALL TABLES IN SCHEMA public FROM service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE TRUNCATE, REFERENCES, TRIGGER, MAINTAIN
    ON TABLES FROM service_role;

-- 5. Verify the relevant effective privileges before committing.
-- No additional grants; CRUD, existing RPC grants and managed-role defaults
-- are deliberately left unchanged. Future application RPCs/tables need
-- explicit, reviewed service_role grants in their own migrations.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_tables
        WHERE schemaname = 'public'
          AND has_table_privilege('service_role',
              format('%I.%I', schemaname, tablename),
              'TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
    ) THEN
        RAISE EXCEPTION 'SERVICE_ROLE_PRIVILEGE_TEST_FAILED';
    END IF;

    IF has_function_privilege('anon', 'public.rls_auto_enable()', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.rls_auto_enable()', 'EXECUTE') THEN
        RAISE EXCEPTION 'RLS_FUNCTION_PRIVILEGE_TEST_FAILED';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_event_trigger
        WHERE evtname = 'ensure_rls'
          AND evtfoid = 'public.rls_auto_enable()'::regprocedure
          AND evtevent = 'ddl_command_end'
          AND evtenabled IN ('O', 'A')
    ) THEN
        RAISE EXCEPTION 'RLS_EVENT_TRIGGER_TEST_FAILED';
    END IF;
END;
$$;

COMMIT;
