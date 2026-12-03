-- ==============================================================================
-- CodeExam Migration 0006: Result Visibility Control, Privacy & Strict RLS
-- 1. Adds `results_published` flag to `assessments` and `tests` (defaults to false).
-- 2. Enforces student-only / published-only RLS policies on `sessions`,
--    `attempts`, `submissions`, and `question_results`.
-- 3. Provides `get_assessment_aggregate_statistics(assessment_id)` returning ONLY
--    lowest, average, and highest scores for eligible completed attempts once published.
-- ==============================================================================

-- 1. RESULT PUBLICATION FLAGS ON ASSESSMENTS & TESTS
ALTER TABLE public.assessments
  ADD COLUMN IF NOT EXISTS results_published BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE public.tests
  ADD COLUMN IF NOT EXISTS results_published BOOLEAN NOT NULL DEFAULT false;

UPDATE public.assessments
SET results_published = COALESCE(
  (data ->> 'resultsPublished')::boolean,
  (data ->> 'results_published')::boolean,
  (data ->> 'showResultsToStudents')::boolean,
  (data -> 'securitySettings' ->> 'showResultsToStudents')::boolean,
  false
)
WHERE results_published IS DISTINCT FROM COALESCE(
  (data ->> 'resultsPublished')::boolean,
  (data ->> 'results_published')::boolean,
  (data ->> 'showResultsToStudents')::boolean,
  (data -> 'securitySettings' ->> 'showResultsToStudents')::boolean,
  false
);

UPDATE public.tests
SET results_published = COALESCE(
  (data ->> 'resultsPublished')::boolean,
  (data ->> 'results_published')::boolean,
  (data ->> 'showResultsToStudents')::boolean,
  (data -> 'securitySettings' ->> 'showResultsToStudents')::boolean,
  false
)
WHERE results_published IS DISTINCT FROM COALESCE(
  (data ->> 'resultsPublished')::boolean,
  (data ->> 'results_published')::boolean,
  (data ->> 'showResultsToStudents')::boolean,
  (data -> 'securitySettings' ->> 'showResultsToStudents')::boolean,
  false
);

CREATE INDEX IF NOT EXISTS idx_assessments_results_published
  ON public.assessments (id, results_published)
  WHERE is_deleted = false;

-- 2. PUBLICATION HELPER
CREATE OR REPLACE FUNCTION public.is_assessment_results_published(target_assessment_id TEXT)
RETURNS BOOLEAN AS $$
DECLARE
  pub BOOLEAN;
BEGIN
  IF target_assessment_id IS NULL OR target_assessment_id = '' THEN
    RETURN false;
  END IF;

  SELECT COALESCE(
    a.results_published,
    (a.data ->> 'resultsPublished')::boolean,
    (a.data ->> 'showResultsToStudents')::boolean,
    false
  )
  INTO pub
  FROM public.assessments a
  WHERE a.id = target_assessment_id
    AND COALESCE(a.is_deleted, false) = false
  LIMIT 1;

  IF pub IS TRUE THEN
    RETURN true;
  END IF;

  SELECT COALESCE(
    t.results_published,
    (t.data ->> 'resultsPublished')::boolean,
    (t.data ->> 'showResultsToStudents')::boolean,
    false
  )
  INTO pub
  FROM public.tests t
  WHERE t.id = target_assessment_id
    AND COALESCE(t.is_deleted, false) = false
  LIMIT 1;

  RETURN COALESCE(pub, false);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- 3. AGGREGATE STATISTICS RPC (ONLY lowest, average, highest — ZERO identifying info)
DROP FUNCTION IF EXISTS public.get_assessment_aggregate_statistics(TEXT);

CREATE OR REPLACE FUNCTION public.get_assessment_aggregate_statistics(target_assessment_id TEXT)
RETURNS TABLE (
  lowest_score NUMERIC,
  average_score NUMERIC,
  highest_score NUMERIC
) AS $$
BEGIN
  IF NOT public.is_assessment_results_published(target_assessment_id) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH ranked_eligible AS (
    SELECT DISTINCT ON (
      COALESCE(NULLIF(s.student_id, ''), NULLIF(s.candidate_id, ''), LOWER(NULLIF(s.candidate_email, '')))
    )
      COALESCE(NULLIF(s.student_id, ''), NULLIF(s.candidate_id, ''), LOWER(NULLIF(s.candidate_email, ''))) AS student_key,
      LEAST(
        GREATEST(COALESCE(s.final_score, 0)::NUMERIC, 0),
        GREATEST(COALESCE(s.total_points, a.maximum_marks, t.maximum_marks, 100)::NUMERIC, 0)
      ) AS final_score
    FROM public.sessions s
    LEFT JOIN public.assessments a
      ON a.id = COALESCE(NULLIF(s.test_id, ''), s.assessment_id)
    LEFT JOIN public.tests t
      ON t.id = COALESCE(NULLIF(s.test_id, ''), s.assessment_id)
    WHERE (s.test_id = target_assessment_id OR s.assessment_id = target_assessment_id)
      AND (
        UPPER(COALESCE(s.status, '')) IN ('SUBMITTED', 'EXPIRED', 'COMPLETED', 'AUTO_SUBMITTED')
        OR UPPER(COALESCE(s.attempt_status, '')) IN ('SUBMITTED', 'EXPIRED', 'COMPLETED', 'AUTO_SUBMITTED')
        OR UPPER(COALESCE(s.data ->> 'state', '')) IN ('SUBMITTED', 'EXPIRED', 'COMPLETED', 'AUTO_SUBMITTED')
      )
      AND UPPER(COALESCE(s.status, '')) NOT IN ('TERMINATED', 'TERMINATED_MALPRACTICE', 'DISQUALIFIED', 'INVALID', 'CANCELLED')
      AND UPPER(COALESCE(s.attempt_status, '')) NOT IN ('TERMINATED', 'TERMINATED_MALPRACTICE', 'DISQUALIFIED', 'INVALID', 'CANCELLED')
      AND UPPER(COALESCE(s.data ->> 'state', '')) NOT IN ('TERMINATED', 'TERMINATED_MALPRACTICE', 'DISQUALIFIED', 'INVALID', 'CANCELLED')
      AND UPPER(COALESCE(s.status, '')) NOT IN ('ACTIVE', 'IN_PROGRESS', 'ENVIRONMENT_CHECK', 'PENDING', 'STARTED', 'NOT_STARTED', 'RUNNING', 'CREATED')
      AND UPPER(COALESCE(s.attempt_status, '')) NOT IN ('ACTIVE', 'IN_PROGRESS', 'ENVIRONMENT_CHECK', 'PENDING', 'STARTED', 'NOT_STARTED', 'RUNNING', 'CREATED')
      AND UPPER(COALESCE(s.data ->> 'state', '')) NOT IN ('ACTIVE', 'IN_PROGRESS', 'ENVIRONMENT_CHECK', 'PENDING', 'STARTED', 'NOT_STARTED', 'RUNNING', 'CREATED')
      AND COALESCE((s.data ->> 'isDisqualified')::boolean, false) = false
      AND LOWER(COALESCE(s.data ->> 'exitReason', '')) NOT LIKE '%malpractice%'
      AND LOWER(COALESCE(s.data ->> 'exitReason', '')) NOT LIKE '%disqualif%'
      AND COALESCE(NULLIF(s.student_id, ''), NULLIF(s.candidate_id, ''), LOWER(NULLIF(s.candidate_email, ''))) IS NOT NULL
    ORDER BY
      COALESCE(NULLIF(s.student_id, ''), NULLIF(s.candidate_id, ''), LOWER(NULLIF(s.candidate_email, ''))),
      COALESCE(s.submitted_at, s.completed_at, s.updated_at, s.created_at) DESC
  )
  SELECT
    ROUND(MIN(final_score), 2),
    ROUND(AVG(final_score), 2),
    ROUND(MAX(final_score), 2)
  FROM ranked_eligible;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- 4. OWNER HELPER & STRICT RLS ON SESSIONS, ATTEMPTS, SUBMISSIONS, QUESTION_RESULTS
CREATE OR REPLACE FUNCTION public.is_record_owner(target_student_id TEXT)
RETURNS BOOLEAN AS $$
DECLARE
  uid_val UUID;
  uid_text TEXT;
  claim_email TEXT;
BEGIN
  IF auth.role() = 'service_role' THEN
    RETURN true;
  END IF;
  IF auth.role() <> 'authenticated' OR target_student_id IS NULL THEN
    RETURN false;
  END IF;

  uid_val := auth.uid();
  uid_text := COALESCE(uid_val::text, '');
  claim_email := LOWER(COALESCE(auth.jwt() ->> 'email', ''));

  IF target_student_id = uid_text THEN
    RETURN true;
  END IF;

  IF claim_email <> '' AND LOWER(target_student_id) = claim_email THEN
    RETURN true;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.users u
    WHERE u.id = target_student_id
      AND (
        (uid_val IS NOT NULL AND u.auth_user_id = uid_val)
        OR (uid_text <> '' AND u.id = uid_text)
        OR (claim_email <> '' AND LOWER(u.email) = claim_email)
      )
  );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

CREATE OR REPLACE FUNCTION public.is_question_result_owner(target_session_id TEXT, target_attempt_id TEXT)
RETURNS BOOLEAN AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1
    FROM public.sessions s
    WHERE s.id = target_session_id
    AND     public.is_record_owner(COALESCE(NULLIF(s.student_id, ''), NULLIF(s.candidate_id, ''), NULLIF(s.candidate_email, '')))
    AND public.is_assessment_results_published(COALESCE(NULLIF(s.test_id, ''), s.assessment_id))
  ) OR EXISTS (
    SELECT 1
    FROM public.attempts a
    WHERE a.id = target_attempt_id
    AND public.is_record_owner(a.student_id)
    AND public.is_assessment_results_published(a.assessment_id)
  );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

DO $$
DECLARE
  policy_row RECORD;
BEGIN
  -- Remove legacy/public policies first because permissive RLS policies combine with OR.
  FOR policy_row IN
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
    AND tablename IN ('sessions', 'attempts', 'submissions', 'question_results')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', policy_row.policyname, policy_row.tablename);
  END LOOP;

  -- sessions
  ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
  CREATE POLICY service_role_full_sessions
    ON public.sessions FOR ALL TO service_role USING (true) WITH CHECK (true);
  CREATE POLICY read_own_or_manager_sessions
    ON public.sessions
    FOR SELECT TO authenticated
    USING (
    public.is_question_manager()
    OR (
      public.is_record_owner(COALESCE(NULLIF(student_id, ''), NULLIF(candidate_id, ''), NULLIF(candidate_email, '')))
      AND public.is_assessment_results_published(COALESCE(NULLIF(test_id, ''), assessment_id))
    )
    );
  REVOKE SELECT ON public.sessions FROM anon;

  -- attempts
  ALTER TABLE public.attempts ENABLE ROW LEVEL SECURITY;
  CREATE POLICY service_role_full_attempts
    ON public.attempts FOR ALL TO service_role USING (true) WITH CHECK (true);
  CREATE POLICY read_own_or_manager_attempts
    ON public.attempts
    FOR SELECT TO authenticated
    USING (
    public.is_question_manager()
    OR (
      public.is_record_owner(NULLIF(student_id, ''))
      AND public.is_assessment_results_published(assessment_id)
    )
    );
  REVOKE SELECT ON public.attempts FROM anon;

  -- submissions
  ALTER TABLE public.submissions ENABLE ROW LEVEL SECURITY;
  CREATE POLICY service_role_full_submissions
    ON public.submissions FOR ALL TO service_role USING (true) WITH CHECK (true);
  CREATE POLICY read_own_or_manager_submissions
    ON public.submissions
    FOR SELECT TO authenticated
    USING (
    public.is_question_manager()
    OR (
      public.is_record_owner(NULLIF(student_id, ''))
      AND public.is_assessment_results_published(COALESCE(NULLIF(test_id, ''), assessment_id))
    )
    );
  REVOKE SELECT ON public.submissions FROM anon;

  -- question_results has no student_id or assessment_id columns; resolve ownership via its session/attempt.
  IF to_regclass('public.question_results') IS NOT NULL THEN
    ALTER TABLE public.question_results ENABLE ROW LEVEL SECURITY;
    CREATE POLICY service_role_full_question_results
    ON public.question_results FOR ALL TO service_role USING (true) WITH CHECK (true);
    CREATE POLICY read_own_published_or_manager_question_results
      ON public.question_results
      FOR SELECT TO authenticated
      USING (
        public.is_question_manager()
      OR public.is_question_result_owner(session_id, attempt_id)
      );
    REVOKE ALL ON public.question_results FROM anon;
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.get_assessment_aggregate_statistics(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_assessment_results_published(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_record_owner(TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_question_result_owner(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_assessment_aggregate_statistics(TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_assessment_results_published(TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_record_owner(TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_question_result_owner(TEXT, TEXT) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
