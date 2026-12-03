-- ==============================================================================
-- CodeExam Migration 0002: Secure Question & Test Case Bulk Deletion Policies
-- Idempotent, non-destructive migration restricting question mutations/deletions
-- to service_role and authorized ADMIN/FACULTY users.
-- ==============================================================================

-- Helper to verify whether the current Supabase request belongs to an ADMIN or FACULTY user.
CREATE OR REPLACE FUNCTION public.is_question_manager() RETURNS BOOLEAN AS $$
DECLARE
  jwt_claims JSONB;
  claim_role TEXT;
  claim_email TEXT;
  uid_text TEXT;
BEGIN
  IF auth.role() = 'service_role' THEN
    RETURN true;
  END IF;

  IF auth.role() <> 'authenticated' THEN
    RETURN false;
  END IF;

  jwt_claims := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb;
  claim_role := UPPER(COALESCE(
    jwt_claims -> 'app_metadata' ->> 'role',
    jwt_claims -> 'user_metadata' ->> 'role',
    ''
  ));

  IF claim_role IN ('ADMIN', 'FACULTY') THEN
    RETURN true;
  END IF;

  uid_text := COALESCE(auth.uid()::text, '');
  claim_email := LOWER(COALESCE(jwt_claims ->> 'email', ''));

  IF EXISTS (
    SELECT 1
    FROM public.users u
    WHERE (u.id = uid_text OR (claim_email <> '' AND LOWER(u.email) = claim_email))
      AND UPPER(u.role) IN ('ADMIN', 'FACULTY')
  ) THEN
    RETURN true;
  END IF;

  IF to_regclass('public.profiles') IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE (p.id = uid_text OR (claim_email <> '' AND LOWER(p.email) = claim_email))
      AND UPPER(p.role) IN ('ADMIN', 'FACULTY')
  ) THEN
    RETURN true;
  END IF;

  RETURN false;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

DO $$
BEGIN
  -- 1. public.questions
  IF to_regclass('public.questions') IS NOT NULL THEN
    ALTER TABLE public.questions ENABLE ROW LEVEL SECURITY;

    -- Remove overly permissive legacy policy if present (FOR ALL without role scope).
    DROP POLICY IF EXISTS "Service client full access on questions" ON public.questions;

    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'questions' AND policyname = 'service_role_full_questions') THEN
      CREATE POLICY service_role_full_questions ON public.questions
        FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'questions' AND policyname = 'client_read_questions') THEN
      CREATE POLICY client_read_questions ON public.questions
        FOR SELECT TO anon, authenticated USING (true);
    END IF;

    DROP POLICY IF EXISTS authorized_manage_questions_insert ON public.questions;
    CREATE POLICY authorized_manage_questions_insert ON public.questions
      FOR INSERT TO authenticated WITH CHECK (public.is_question_manager());

    DROP POLICY IF EXISTS authorized_manage_questions_update ON public.questions;
    CREATE POLICY authorized_manage_questions_update ON public.questions
      FOR UPDATE TO authenticated USING (public.is_question_manager()) WITH CHECK (public.is_question_manager());

    DROP POLICY IF EXISTS authorized_manage_questions_delete ON public.questions;
    CREATE POLICY authorized_manage_questions_delete ON public.questions
      FOR DELETE TO authenticated USING (public.is_question_manager());

    REVOKE INSERT, UPDATE, DELETE ON public.questions FROM anon;
  END IF;

  -- 2. public.testcases
  IF to_regclass('public.testcases') IS NOT NULL THEN
    ALTER TABLE public.testcases ENABLE ROW LEVEL SECURITY;

    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'testcases' AND policyname = 'service_role_full_testcases') THEN
      CREATE POLICY service_role_full_testcases ON public.testcases
        FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;

    DROP POLICY IF EXISTS authorized_manage_testcases_select ON public.testcases;
    CREATE POLICY authorized_manage_testcases_select ON public.testcases
      FOR SELECT TO authenticated USING (public.is_question_manager() OR is_hidden = false);

    DROP POLICY IF EXISTS authorized_manage_testcases_insert ON public.testcases;
    CREATE POLICY authorized_manage_testcases_insert ON public.testcases
      FOR INSERT TO authenticated WITH CHECK (public.is_question_manager());

    DROP POLICY IF EXISTS authorized_manage_testcases_update ON public.testcases;
    CREATE POLICY authorized_manage_testcases_update ON public.testcases
      FOR UPDATE TO authenticated USING (public.is_question_manager()) WITH CHECK (public.is_question_manager());

    DROP POLICY IF EXISTS authorized_manage_testcases_delete ON public.testcases;
    CREATE POLICY authorized_manage_testcases_delete ON public.testcases
      FOR DELETE TO authenticated USING (public.is_question_manager());

    REVOKE INSERT, UPDATE, DELETE ON public.testcases FROM anon;
  END IF;

  -- 3. public.test_cases
  IF to_regclass('public.test_cases') IS NOT NULL THEN
    ALTER TABLE public.test_cases ENABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS "Service client full access on test_cases" ON public.test_cases;

    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'test_cases' AND policyname = 'service_role_full_test_cases') THEN
      CREATE POLICY service_role_full_test_cases ON public.test_cases
        FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;

    DROP POLICY IF EXISTS authorized_manage_test_cases_select ON public.test_cases;
    CREATE POLICY authorized_manage_test_cases_select ON public.test_cases
      FOR SELECT TO authenticated USING (public.is_question_manager() OR is_public = true);

    DROP POLICY IF EXISTS authorized_manage_test_cases_insert ON public.test_cases;
    CREATE POLICY authorized_manage_test_cases_insert ON public.test_cases
      FOR INSERT TO authenticated WITH CHECK (public.is_question_manager());

    DROP POLICY IF EXISTS authorized_manage_test_cases_update ON public.test_cases;
    CREATE POLICY authorized_manage_test_cases_update ON public.test_cases
      FOR UPDATE TO authenticated USING (public.is_question_manager()) WITH CHECK (public.is_question_manager());

    DROP POLICY IF EXISTS authorized_manage_test_cases_delete ON public.test_cases;
    CREATE POLICY authorized_manage_test_cases_delete ON public.test_cases
      FOR DELETE TO authenticated USING (public.is_question_manager());

    REVOKE INSERT, UPDATE, DELETE ON public.test_cases FROM anon;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
