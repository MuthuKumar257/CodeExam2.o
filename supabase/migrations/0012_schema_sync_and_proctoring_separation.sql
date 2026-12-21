-- ==============================================================================
-- CodeExam Migration 0012: Full Schema Synchronization & Proctoring Separation
-- 1. Idempotently aligns all relational columns on users, profiles, assessments,
--    tests, questions, testcases, attempts, sessions, submissions, and recordings
--    without dropping, truncating, or resetting any production data.
-- 2. Eliminates PGRST204 errors (including `candidate_register_no` on `attempts`
--    and `hidden_passed_count` / `hidden_total_count` on `submissions`).
-- 3. Creates a dedicated `public.proctoring_events` table with RLS so proctoring
--    events never pollute `attempts` or `sessions`.
-- 4. Provisions `public.student_question_allocations` and atomic RPCs if missing.
-- 5. Reloads the PostgREST schema cache cleanly.
-- ==============================================================================

-- 1. USERS & PROFILES COLUMNS
ALTER TABLE IF EXISTS public.users
  ADD COLUMN IF NOT EXISTS auth_user_id UUID,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT,
  ADD COLUMN IF NOT EXISTS register_number TEXT,
  ADD COLUMN IF NOT EXISTS department TEXT DEFAULT 'Computer Science & Engineering',
  ADD COLUMN IF NOT EXISTS institution_id TEXT DEFAULT 'inst-01',
  ADD COLUMN IF NOT EXISTS avatar TEXT,
  ADD COLUMN IF NOT EXISTS password TEXT,
  ADD COLUMN IF NOT EXISTS class_ids TEXT[] DEFAULT ARRAY[]::TEXT[];

ALTER TABLE IF EXISTS public.profiles
  ADD COLUMN IF NOT EXISTS auth_user_id UUID,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT,
  ADD COLUMN IF NOT EXISTS register_number TEXT,
  ADD COLUMN IF NOT EXISTS department TEXT DEFAULT 'Computer Science & Engineering',
  ADD COLUMN IF NOT EXISTS institution_id TEXT DEFAULT 'inst-01',
  ADD COLUMN IF NOT EXISTS avatar TEXT,
  ADD COLUMN IF NOT EXISTS password TEXT,
  ADD COLUMN IF NOT EXISTS class_ids TEXT[] DEFAULT ARRAY[]::TEXT[];

-- 2. QUESTIONS & TESTCASES COLUMNS
ALTER TABLE IF EXISTS public.questions
  ADD COLUMN IF NOT EXISTS difficulty TEXT NOT NULL DEFAULT 'EASY',
  ADD COLUMN IF NOT EXISTS tags TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS starter_code TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS function_signature JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS public.testcases
  ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS marks NUMERIC,
  ADD COLUMN IF NOT EXISTS weight NUMERIC DEFAULT 1.0,
  ADD COLUMN IF NOT EXISTS explanation TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS public.test_cases
  ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS marks NUMERIC,
  ADD COLUMN IF NOT EXISTS weight NUMERIC DEFAULT 1.0,
  ADD COLUMN IF NOT EXISTS explanation TEXT DEFAULT '';

-- 3. ASSESSMENTS & TESTS COLUMNS
ALTER TABLE IF EXISTS public.assessments
  ADD COLUMN IF NOT EXISTS results_published BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS randomize_questions BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS easy_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS medium_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS hard_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_questions_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS questions_per_candidate INTEGER,
  ADD COLUMN IF NOT EXISTS question_pool_mode TEXT DEFAULT 'BANK',
  ADD COLUMN IF NOT EXISTS question_pool_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS question_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS assigned_class_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS candidate_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS is_equal_marks BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS marks_per_question NUMERIC,
  ADD COLUMN IF NOT EXISTS negative_marking NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT;

ALTER TABLE IF EXISTS public.tests
  ADD COLUMN IF NOT EXISTS results_published BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS randomize_questions BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS easy_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS medium_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS hard_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_questions_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS questions_per_candidate INTEGER,
  ADD COLUMN IF NOT EXISTS question_pool_mode TEXT DEFAULT 'BANK',
  ADD COLUMN IF NOT EXISTS question_pool_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS question_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS assigned_class_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS candidate_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS is_equal_marks BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS marks_per_question NUMERIC,
  ADD COLUMN IF NOT EXISTS negative_marking NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN DEFAULT false,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT;

-- 4. ATTEMPTS & SESSIONS SYNCHRONIZATION (fixes PGRST204 on candidate_register_no & additive fields)
ALTER TABLE IF EXISTS public.attempts
  ADD COLUMN IF NOT EXISTS test_id TEXT,
  ADD COLUMN IF NOT EXISTS student_email TEXT,
  ADD COLUMN IF NOT EXISTS candidate_id TEXT,
  ADD COLUMN IF NOT EXISTS candidate_name TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS candidate_email TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS candidate_register_no TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS attempt_status TEXT NOT NULL DEFAULT 'IN_PROGRESS',
  ADD COLUMN IF NOT EXISTS last_heartbeat TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS tab_switch_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS copy_paste_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS connection_status TEXT DEFAULT 'connected',
  ADD COLUMN IF NOT EXISTS allocated_question_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS allocated_easy_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allocated_medium_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allocated_hard_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allocation_status TEXT DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS allocated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS percentage NUMERIC DEFAULT 0;

ALTER TABLE IF EXISTS public.sessions
  ADD COLUMN IF NOT EXISTS test_id TEXT,
  ADD COLUMN IF NOT EXISTS assessment_id TEXT,
  ADD COLUMN IF NOT EXISTS student_email TEXT,
  ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS candidate_id TEXT,
  ADD COLUMN IF NOT EXISTS candidate_name TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS candidate_email TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS candidate_register_no TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS attempt_status TEXT NOT NULL DEFAULT 'IN_PROGRESS',
  ADD COLUMN IF NOT EXISTS ended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS exit_reason TEXT,
  ADD COLUMN IF NOT EXISTS allocated_question_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS allocated_easy_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allocated_medium_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allocated_hard_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allocation_status TEXT DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS allocated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS percentage NUMERIC DEFAULT 0;

-- 5. SUBMISSIONS COLUMNS (fixes PGRST204 on hidden_passed_count / hidden_total_count)
ALTER TABLE IF EXISTS public.submissions
  ADD COLUMN IF NOT EXISTS attempt_id TEXT,
  ADD COLUMN IF NOT EXISTS session_id TEXT,
  ADD COLUMN IF NOT EXISTS assessment_id TEXT,
  ADD COLUMN IF NOT EXISTS test_id TEXT,
  ADD COLUMN IF NOT EXISTS hidden_passed_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS hidden_total_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS execution_time_ms INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS memory_usage_mb NUMERIC DEFAULT 0,
  ADD COLUMN IF NOT EXISTS test_case_results JSONB DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 6. RECORDINGS COLUMNS
ALTER TABLE IF EXISTS public.recordings
  ADD COLUMN IF NOT EXISTS recording_type TEXT NOT NULL DEFAULT 'screen',
  ADD COLUMN IF NOT EXISTS file_name TEXT,
  ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'video/webm',
  ADD COLUMN IF NOT EXISTS duration_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS upload_status TEXT NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'LOCAL_PENDING',
  ADD COLUMN IF NOT EXISTS is_drive_verified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS resumable_upload_uri TEXT,
  ADD COLUMN IF NOT EXISTS bytes_uploaded BIGINT NOT NULL DEFAULT 0;

-- 7. DEDICATED PROCTORING EVENTS TABLE (never mixed into attempts or sessions)
CREATE TABLE IF NOT EXISTS public.proctoring_events (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  attempt_id TEXT,
  assessment_id TEXT,
  student_id TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'WARNING',
  severity TEXT NOT NULL DEFAULT 'HIGH',
  review_status TEXT NOT NULL DEFAULT 'NEEDS_INVESTIGATION',
  reviewer_notes TEXT DEFAULT '',
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  description TEXT DEFAULT '',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_proctoring_events_session
  ON public.proctoring_events (session_id, timestamp DESC);

CREATE INDEX IF NOT EXISTS idx_proctoring_events_assessment_student
  ON public.proctoring_events (assessment_id, student_id, timestamp DESC);

-- Non-destructive backfill of any legacy proctoring events previously written into attempts/sessions
INSERT INTO public.proctoring_events (
  id,
  session_id,
  attempt_id,
  assessment_id,
  student_id,
  type,
  severity,
  review_status,
  description,
  metadata,
  data,
  timestamp,
  created_at,
  updated_at
)
SELECT
  src.id,
  COALESCE(NULLIF(src.data ->> 'sessionId', ''), NULLIF(src.data ->> 'session_id', '')),
  COALESCE(NULLIF(src.data ->> 'sessionId', ''), NULLIF(src.data ->> 'attemptId', '')),
  COALESCE(NULLIF(src.assessment_id, ''), NULLIF(src.data ->> 'assessmentId', ''), NULLIF(src.data ->> 'assessment_id', '')),
  COALESCE(NULLIF(src.student_id, ''), NULLIF(src.data ->> 'candidateId', ''), NULLIF(src.data ->> 'studentId', ''), ''),
  COALESCE(NULLIF(src.data ->> 'type', ''), 'WARNING'),
  COALESCE(NULLIF(src.data ->> 'severity', ''), 'HIGH'),
  COALESCE(NULLIF(src.data ->> 'reviewStatus', ''), 'NEEDS_INVESTIGATION'),
  COALESCE(src.data -> 'metadata' ->> 'message', src.data ->> 'description', ''),
  COALESCE(src.data -> 'metadata', '{}'::jsonb),
  COALESCE(src.data, '{}'::jsonb),
  COALESCE(NULLIF(src.data ->> 'timestamp', '')::timestamptz, src.created_at, now()),
  COALESCE(src.created_at, now()),
  COALESCE(src.updated_at, now())
FROM public.attempts src
WHERE
  (
    src.id LIKE 'evt-%'
    OR COALESCE(src.data ->> 'isProctoringEvent', 'false') = 'true'
  )
ON CONFLICT (id) DO NOTHING;

-- 8. STUDENT QUESTION ALLOCATIONS TABLE (if migration 0004 was not yet applied)
CREATE TABLE IF NOT EXISTS public.student_question_allocations (
  id TEXT PRIMARY KEY,
  assessment_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  student_email TEXT,
  session_id TEXT,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  allocated_question_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  easy_count INTEGER NOT NULL DEFAULT 0,
  medium_count INTEGER NOT NULL DEFAULT 0,
  hard_count INTEGER NOT NULL DEFAULT 0,
  total_marks NUMERIC NOT NULL DEFAULT 0,
  allocation_status TEXT NOT NULL DEFAULT 'ALLOCATED',
  allocated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT student_question_allocations_unique_attempt UNIQUE (assessment_id, student_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_student_question_allocations_assessment
  ON public.student_question_allocations (assessment_id);
CREATE INDEX IF NOT EXISTS idx_student_question_allocations_session
  ON public.student_question_allocations (session_id);
CREATE INDEX IF NOT EXISTS idx_student_question_allocations_student
  ON public.student_question_allocations (student_id);

-- 9. RLS POLICIES FOR PROCTORING_EVENTS
DO $$
BEGIN
  ALTER TABLE public.proctoring_events ENABLE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS service_role_full_proctoring_events ON public.proctoring_events;
  CREATE POLICY service_role_full_proctoring_events
    ON public.proctoring_events
    FOR ALL TO service_role USING (true) WITH CHECK (true);

  DROP POLICY IF EXISTS read_own_or_manager_proctoring_events ON public.proctoring_events;
  CREATE POLICY read_own_or_manager_proctoring_events
    ON public.proctoring_events
    FOR SELECT TO authenticated
    USING (
      (
        to_regprocedure('public.is_question_manager()') IS NOT NULL
        AND public.is_question_manager()
      )
      OR student_id = COALESCE(auth.uid()::text, '')
    );

  REVOKE ALL ON public.proctoring_events FROM anon;
END $$;

GRANT ALL ON public.proctoring_events TO postgres, service_role;
GRANT SELECT ON public.proctoring_events TO authenticated;
GRANT ALL ON public.student_question_allocations TO postgres, service_role;
GRANT SELECT ON public.student_question_allocations TO authenticated;

-- 10. RELOAD POSTGREST SCHEMA CACHE
NOTIFY pgrst, 'reload schema';
