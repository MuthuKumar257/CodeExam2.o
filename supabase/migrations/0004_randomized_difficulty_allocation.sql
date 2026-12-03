-- ==============================================================================
-- CodeExam Migration 0004: Randomized Difficulty-Based Question Allocation
-- Idempotent, non-destructive migration adding difficulty normalization,
-- assessment difficulty distribution settings, atomic student question
-- allocations, and strict student-isolation RLS policies.
-- ==============================================================================

-- 1. Backfill & enforce difficulty classification on public.questions
DO $$
BEGIN
  IF to_regclass('public.questions') IS NOT NULL THEN
    ALTER TABLE public.questions
      ALTER COLUMN difficulty SET DEFAULT 'EASY';

    UPDATE public.questions
    SET difficulty = CASE
      WHEN UPPER(TRIM(COALESCE(NULLIF(difficulty, ''), data ->> 'difficulty', ''))) IN ('EASY', 'MEDIUM', 'HARD')
        THEN UPPER(TRIM(COALESCE(NULLIF(difficulty, ''), data ->> 'difficulty')))
      ELSE 'EASY'
    END
    WHERE difficulty IS NULL
      OR TRIM(difficulty) = ''
      OR difficulty <> UPPER(TRIM(difficulty))
      OR UPPER(TRIM(difficulty)) NOT IN ('EASY', 'MEDIUM', 'HARD');

    ALTER TABLE public.questions
      ALTER COLUMN difficulty SET NOT NULL;

    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'questions_difficulty_check'
        AND conrelid = 'public.questions'::regclass
    ) THEN
      ALTER TABLE public.questions
        ADD CONSTRAINT questions_difficulty_check
        CHECK (difficulty IN ('EASY', 'MEDIUM', 'HARD'));
    END IF;
  END IF;
END $$;

-- 2. Assessment & test difficulty distribution configuration columns
DO $$
BEGIN
  IF to_regclass('public.assessments') IS NOT NULL THEN
    ALTER TABLE public.assessments
      ADD COLUMN IF NOT EXISTS randomize_questions BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS easy_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS medium_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS hard_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS total_questions_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS question_pool_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
      ADD COLUMN IF NOT EXISTS questions_per_candidate INTEGER;
  END IF;

  IF to_regclass('public.tests') IS NOT NULL THEN
    ALTER TABLE public.tests
      ADD COLUMN IF NOT EXISTS randomize_questions BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS easy_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS medium_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS hard_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS total_questions_count INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS question_pool_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
      ADD COLUMN IF NOT EXISTS questions_per_candidate INTEGER;
  END IF;
END $$;

-- 3. Session & attempt persisted allocation columns
DO $$
BEGIN
  IF to_regclass('public.sessions') IS NOT NULL THEN
    ALTER TABLE public.sessions
      ADD COLUMN IF NOT EXISTS allocated_question_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
      ADD COLUMN IF NOT EXISTS allocated_easy_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS allocated_medium_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS allocated_hard_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS allocation_status TEXT DEFAULT 'PENDING',
      ADD COLUMN IF NOT EXISTS allocated_at TIMESTAMPTZ;
  END IF;

  IF to_regclass('public.attempts') IS NOT NULL THEN
    ALTER TABLE public.attempts
      ADD COLUMN IF NOT EXISTS allocated_question_ids TEXT[] DEFAULT ARRAY[]::TEXT[],
      ADD COLUMN IF NOT EXISTS allocated_easy_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS allocated_medium_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS allocated_hard_count INTEGER DEFAULT 0,
      ADD COLUMN IF NOT EXISTS allocation_status TEXT DEFAULT 'PENDING',
      ADD COLUMN IF NOT EXISTS allocated_at TIMESTAMPTZ;
  END IF;
END $$;

-- 4. Dedicated transactional table for student question allocations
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

-- 5. Transactional atomic allocation persistence RPC (prevents race conditions)
CREATE OR REPLACE FUNCTION public.persist_student_question_allocation(
  p_id TEXT,
  p_assessment_id TEXT,
  p_student_id TEXT,
  p_student_email TEXT,
  p_session_id TEXT,
  p_attempt_number INTEGER,
  p_allocated_question_ids TEXT[],
  p_easy_count INTEGER,
  p_medium_count INTEGER,
  p_hard_count INTEGER,
  p_total_marks NUMERIC,
  p_allocation_status TEXT DEFAULT 'ALLOCATED'
) RETURNS SETOF public.student_question_allocations AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtext(COALESCE(p_assessment_id, '') || ':' || COALESCE(p_student_id, '') || ':' || COALESCE(p_attempt_number, 1)::TEXT)
  );

  INSERT INTO public.student_question_allocations (
    id,
    assessment_id,
    student_id,
    student_email,
    session_id,
    attempt_number,
    allocated_question_ids,
    easy_count,
    medium_count,
    hard_count,
    total_marks,
    allocation_status,
    allocated_at,
    updated_at
  ) VALUES (
    p_id,
    p_assessment_id,
    p_student_id,
    p_student_email,
    p_session_id,
    COALESCE(p_attempt_number, 1),
    COALESCE(p_allocated_question_ids, ARRAY[]::TEXT[]),
    COALESCE(p_easy_count, 0),
    COALESCE(p_medium_count, 0),
    COALESCE(p_hard_count, 0),
    COALESCE(p_total_marks, 0),
    COALESCE(p_allocation_status, 'ALLOCATED'),
    now(),
    now()
  )
  ON CONFLICT (assessment_id, student_id, attempt_number) DO NOTHING;

  RETURN QUERY
  SELECT *
  FROM public.student_question_allocations a
  WHERE a.assessment_id = p_assessment_id
    AND a.student_id = p_student_id
    AND a.attempt_number = COALESCE(p_attempt_number, 1)
  LIMIT 1;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 6. Strict RLS policies on student_question_allocations & public.questions
DO $$
BEGIN
  ALTER TABLE public.student_question_allocations ENABLE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS service_role_full_student_question_allocations ON public.student_question_allocations;
  CREATE POLICY service_role_full_student_question_allocations
    ON public.student_question_allocations
    FOR ALL TO service_role USING (true) WITH CHECK (true);

  DROP POLICY IF EXISTS read_own_or_admin_allocations ON public.student_question_allocations;
  CREATE POLICY read_own_or_admin_allocations
    ON public.student_question_allocations
    FOR SELECT TO authenticated
    USING (
      public.is_question_manager()
      OR student_id = COALESCE(auth.uid()::text, '')
      OR EXISTS (
        SELECT 1 FROM public.users u
        WHERE u.id = student_question_allocations.student_id
          AND (u.id = COALESCE(auth.uid()::text, '')
               OR LOWER(u.email) = LOWER(COALESCE(auth.jwt() ->> 'email', '')))
      )
    );

  REVOKE INSERT, UPDATE, DELETE ON public.student_question_allocations FROM anon, authenticated;

  -- Restrict direct client SELECT on public.questions so students cannot dump the entire question bank
  IF to_regclass('public.questions') IS NOT NULL THEN
    DROP POLICY IF EXISTS client_read_questions ON public.questions;
    CREATE POLICY client_read_questions
      ON public.questions
      FOR SELECT TO authenticated
      USING (
        public.is_question_manager()
        OR EXISTS (
          SELECT 1
          FROM public.student_question_allocations sqa
          WHERE questions.id = ANY(sqa.allocated_question_ids)
            AND (
              sqa.student_id = COALESCE(auth.uid()::text, '')
              OR LOWER(COALESCE(sqa.student_email, '')) = LOWER(COALESCE(auth.jwt() ->> 'email', ''))
            )
        )
      );
  END IF;
END $$;

GRANT ALL ON public.student_question_allocations TO postgres, service_role;
GRANT SELECT ON public.student_question_allocations TO authenticated;
NOTIFY pgrst, 'reload schema';
