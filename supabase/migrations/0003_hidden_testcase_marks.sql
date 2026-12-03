-- ==============================================================================
-- CodeExam Migration 0003: Dynamic Hidden Test Case Marks & Result Storage
-- Idempotent, non-destructive migration supporting per-hidden-testcase marks,
-- submission hidden testcase metrics, and hiding hidden marks from students.
-- ==============================================================================

DO $$
BEGIN
  -- 1. Add individual marks column to public.testcases (nullable: NULL = auto-distribute equally)
  IF to_regclass('public.testcases') IS NOT NULL THEN
    ALTER TABLE public.testcases
      ADD COLUMN IF NOT EXISTS marks NUMERIC;
  END IF;

  -- 2. Add individual marks column to public.test_cases (nullable: NULL = auto-distribute equally)
  IF to_regclass('public.test_cases') IS NOT NULL THEN
    ALTER TABLE public.test_cases
      ADD COLUMN IF NOT EXISTS marks NUMERIC;
  END IF;

  -- 3. Add hidden test case execution summary columns to public.submissions
  IF to_regclass('public.submissions') IS NOT NULL THEN
    ALTER TABLE public.submissions
      ADD COLUMN IF NOT EXISTS hidden_passed_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS hidden_total_count INTEGER DEFAULT 0;
  END IF;

  -- 4. Ensure public.question_results has session_id & RLS policies
  IF to_regclass('public.question_results') IS NOT NULL THEN
    ALTER TABLE public.question_results
      ADD COLUMN IF NOT EXISTS session_id TEXT;

    ALTER TABLE public.question_results ENABLE ROW LEVEL SECURITY;

    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'question_results' AND policyname = 'service_role_full_question_results'
    ) THEN
      CREATE POLICY service_role_full_question_results ON public.question_results
        FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
  END IF;

  -- 5. Keep public_test_cases view free of hidden test case inputs, expected outputs, and marks
  IF to_regclass('public.test_cases') IS NOT NULL THEN
    EXECUTE $view$
      CREATE OR REPLACE VIEW public.public_test_cases AS
      SELECT
        id,
        question_id,
        CASE WHEN is_public THEN input ELSE '[Hidden Test Case]' END AS input,
        CASE WHEN is_public THEN expected_output ELSE '[Hidden Expected Output]' END AS expected_output,
        is_public,
        CASE WHEN is_public THEN weight ELSE NULL END AS weight,
        explanation
      FROM public.test_cases
    $view$;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
