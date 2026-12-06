-- ==============================================================================
-- CodeExam Migration 0010: Reliable Attempt Status & Unique Student-Assessment Key
-- 1. Aligns relational columns on `public.attempts` and `public.sessions`.
-- 2. Deduplicates accidental duplicate (student, assessment, attempt_number) rows
--    conservatively (preferring submitted/completed and newest rows).
-- 3. Enforces uniqueness on (assessment_id, student_id, attempt_number) and
--    (test_id, student_id, attempt_number).
-- ==============================================================================

ALTER TABLE public.attempts
  ADD COLUMN IF NOT EXISTS test_id TEXT,
  ADD COLUMN IF NOT EXISTS student_email TEXT,
  ADD COLUMN IF NOT EXISTS attempt_status TEXT NOT NULL DEFAULT 'IN_PROGRESS',
  ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS percentage NUMERIC DEFAULT 0;

ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS percentage NUMERIC DEFAULT 0;

-- Backfill attempt_number / test_id / submitted_at from JSONB when missing
UPDATE public.attempts
SET
  test_id = COALESCE(test_id, assessment_id, data ->> 'test_id', data ->> 'assessmentId'),
  assessment_id = COALESCE(assessment_id, test_id, data ->> 'assessmentId', data ->> 'test_id'),
  attempt_number = COALESCE(
    attempt_number,
    NULLIF(data ->> 'attempt_number', '')::INTEGER,
    NULLIF(data ->> 'attemptNumber', '')::INTEGER,
    1
  ),
  submitted_at = COALESCE(
    submitted_at,
    completed_at,
    NULLIF(data ->> 'submitted_at', '')::TIMESTAMPTZ,
    NULLIF(data ->> 'completedAt', '')::TIMESTAMPTZ
  ),
  completed_at = COALESCE(
    completed_at,
    submitted_at,
    NULLIF(data ->> 'completedAt', '')::TIMESTAMPTZ,
    NULLIF(data ->> 'completed_at', '')::TIMESTAMPTZ
  )
WHERE
  COALESCE(data ->> 'isProctoringEvent', 'false') <> 'true'
  AND COALESCE(data ->> 'isAuditLog', 'false') <> 'true'
  AND COALESCE(data ->> 'isResultRecord', 'false') <> 'true';

UPDATE public.sessions
SET
  attempt_number = COALESCE(
    attempt_number,
    NULLIF(data ->> 'attempt_number', '')::INTEGER,
    NULLIF(data ->> 'attemptNumber', '')::INTEGER,
    1
  ),
  submitted_at = COALESCE(
    submitted_at,
    completed_at,
    NULLIF(data ->> 'submitted_at', '')::TIMESTAMPTZ,
    NULLIF(data ->> 'completedAt', '')::TIMESTAMPTZ
  ),
  completed_at = COALESCE(
    completed_at,
    submitted_at,
    NULLIF(data ->> 'completedAt', '')::TIMESTAMPTZ,
    NULLIF(data ->> 'completed_at', '')::TIMESTAMPTZ
  );

-- Synchronize any row with a completion timestamp whose status remained ACTIVE
UPDATE public.attempts
SET
  status = 'SUBMITTED',
  attempt_status = 'SUBMITTED'
WHERE
  (submitted_at IS NOT NULL OR completed_at IS NOT NULL)
  AND UPPER(COALESCE(status, '')) IN ('ACTIVE', 'IN_PROGRESS', '')
  AND COALESCE(data ->> 'isProctoringEvent', 'false') <> 'true'
  AND COALESCE(data ->> 'isAuditLog', 'false') <> 'true'
  AND COALESCE(data ->> 'isResultRecord', 'false') <> 'true';

UPDATE public.sessions
SET
  status = 'SUBMITTED',
  attempt_status = 'SUBMITTED'
WHERE
  (submitted_at IS NOT NULL OR completed_at IS NOT NULL)
  AND UPPER(COALESCE(status, '')) IN ('ACTIVE', 'IN_PROGRESS', '');

-- Conservatively deduplicate duplicate (assessment_id, student_id, attempt_number) rows
WITH ranked_attempts AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY assessment_id, student_id, attempt_number
      ORDER BY
        CASE
          WHEN UPPER(COALESCE(status, '')) IN ('SUBMITTED', 'COMPLETED', 'TERMINATED_MALPRACTICE') THEN 3
          WHEN UPPER(COALESCE(status, '')) IN ('EXPIRED', 'AUTO_SUBMITTED', 'CLOSED', 'CANCELLED') THEN 2
          ELSE 1
        END DESC,
        COALESCE(final_score, 0) DESC,
        COALESCE(completed_at, submitted_at, updated_at, created_at) DESC
    ) AS rn
  FROM public.attempts
  WHERE
    assessment_id IS NOT NULL
    AND student_id IS NOT NULL
    AND student_id <> ''
    AND COALESCE(data ->> 'isProctoringEvent', 'false') <> 'true'
    AND COALESCE(data ->> 'isAuditLog', 'false') <> 'true'
    AND COALESCE(data ->> 'isResultRecord', 'false') <> 'true'
)
DELETE FROM public.attempts a
USING ranked_attempts r
WHERE a.id = r.id AND r.rn > 1;

WITH ranked_sessions AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY test_id, student_id, attempt_number
      ORDER BY
        CASE
          WHEN UPPER(COALESCE(status, '')) IN ('SUBMITTED', 'COMPLETED', 'TERMINATED_MALPRACTICE') THEN 3
          WHEN UPPER(COALESCE(status, '')) IN ('EXPIRED', 'AUTO_SUBMITTED', 'CLOSED', 'CANCELLED') THEN 2
          ELSE 1
        END DESC,
        COALESCE(final_score, 0) DESC,
        COALESCE(completed_at, submitted_at, updated_at, created_at) DESC
    ) AS rn
  FROM public.sessions
  WHERE
    test_id IS NOT NULL
    AND student_id IS NOT NULL
    AND student_id <> ''
)
DELETE FROM public.sessions s
USING ranked_sessions r
WHERE s.id = r.id AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_attempts_unique_student_assessment_attempt
  ON public.attempts (assessment_id, student_id, attempt_number)
  WHERE
    assessment_id IS NOT NULL
    AND student_id IS NOT NULL
    AND student_id <> ''
    AND COALESCE(data ->> 'isProctoringEvent', 'false') <> 'true'
    AND COALESCE(data ->> 'isAuditLog', 'false') <> 'true'
    AND COALESCE(data ->> 'isResultRecord', 'false') <> 'true';

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_unique_student_test_attempt
  ON public.sessions (test_id, student_id, attempt_number)
  WHERE
    test_id IS NOT NULL
    AND student_id IS NOT NULL
    AND student_id <> '';

NOTIFY pgrst, 'reload schema';
