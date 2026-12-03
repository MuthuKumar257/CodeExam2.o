-- ==============================================================================
-- CodeExam Migration 0005: Production-Ready Hybrid Storage Architecture
-- 1. Links users & profiles to Supabase Auth (`auth_user_id`) and removes plaintext passwords.
-- 2. Upgrades `public.recordings` with Drive folder hierarchy metadata, upload/verification
--    tracking, resumable upload state, and duplicate-prevention indexes.
-- 3. Enforces strict RLS on `users`, `profiles`, and `recordings` (admin/service_role only
--    for recording access; never expose private credentials or video blobs).
-- ==============================================================================

-- 1. USERS & PROFILES: Supabase Auth linkage + plaintext password cleanup
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS auth_user_id UUID;

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS auth_user_id UUID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_auth_user_id
  ON public.profiles (auth_user_id)
  WHERE auth_user_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth_user_id
  ON public.users (auth_user_id)
  WHERE auth_user_id IS NOT NULL;

-- Strip any accidentally persisted plaintext passwords from JSONB payloads and non-bcrypt columns.
UPDATE public.users
SET
  password = CASE
    WHEN password IS NOT NULL AND password NOT LIKE '$2%' THEN NULL
    ELSE password
  END,
  data = (COALESCE(data, '{}'::jsonb) - 'password' - 'rawPassword' - 'tempPassword')
WHERE
  (password IS NOT NULL AND password NOT LIKE '$2%')
  OR (data ? 'password')
  OR (data ? 'rawPassword')
  OR (data ? 'tempPassword');

UPDATE public.profiles
SET
  password = CASE
    WHEN password IS NOT NULL AND password NOT LIKE '$2%' THEN NULL
    ELSE password
  END,
  data = (COALESCE(data, '{}'::jsonb) - 'password' - 'rawPassword' - 'tempPassword')
WHERE
  (password IS NOT NULL AND password NOT LIKE '$2%')
  OR (data ? 'password')
  OR (data ? 'rawPassword')
  OR (data ? 'tempPassword');

-- 2. RECORDINGS TABLE: Hybrid Supabase metadata + Google Drive private video storage
ALTER TABLE public.recordings
  ADD COLUMN IF NOT EXISTS recording_type TEXT NOT NULL DEFAULT 'screen',
  ADD COLUMN IF NOT EXISTS file_name TEXT,
  ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT 'video/webm',
  ADD COLUMN IF NOT EXISTS duration_seconds DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS upload_status TEXT NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'LOCAL_PENDING',
  ADD COLUMN IF NOT EXISTS is_drive_verified BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS resumable_upload_uri TEXT,
  ADD COLUMN IF NOT EXISTS bytes_uploaded BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_recordings_assessment_student
  ON public.recordings (assessment_id, student_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_recordings_upload_status
  ON public.recordings (upload_status, is_drive_verified);

-- Deduplicate any legacy active duplicate rows cleanly before creating the unique partial index
DO $$
BEGIN
  WITH ranked AS (
    SELECT
      id,
      ROW_NUMBER() OVER (
        PARTITION BY COALESCE(assessment_id, ''), student_id, COALESCE(attempt_id, session_id, ''), COALESCE(recording_type, 'screen')
        ORDER BY COALESCE(is_drive_verified, false) DESC, updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
      ) AS rn
    FROM public.recordings
    WHERE status <> 'FAILED'
  )
  UPDATE public.recordings r
  SET status = 'FAILED',
      error = COALESCE(NULLIF(r.error, ''), 'Superseded duplicate recording entry')
  FROM ranked
  WHERE r.id = ranked.id AND ranked.rn > 1;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_recordings_unique_active
  ON public.recordings (
    COALESCE(assessment_id, ''),
    student_id,
    COALESCE(attempt_id, session_id, ''),
    COALESCE(recording_type, 'screen')
  )
  WHERE status <> 'FAILED';

-- 3. ADMIN AUTHORIZATION HELPER
CREATE OR REPLACE FUNCTION public.is_admin() RETURNS BOOLEAN AS $$
DECLARE
  jwt_claims JSONB;
  claim_role TEXT;
  claim_email TEXT;
  uid_val UUID;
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

  IF claim_role = 'ADMIN' THEN
    RETURN true;
  END IF;

  uid_val := auth.uid();
  uid_text := COALESCE(uid_val::text, '');
  claim_email := LOWER(COALESCE(jwt_claims ->> 'email', ''));

  IF EXISTS (
    SELECT 1
    FROM public.users u
    WHERE (
      (uid_val IS NOT NULL AND u.auth_user_id = uid_val)
      OR (uid_text <> '' AND u.id = uid_text)
      OR (claim_email <> '' AND LOWER(u.email) = claim_email)
    )
    AND UPPER(u.role) = 'ADMIN'
  ) THEN
    RETURN true;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE (
      (uid_val IS NOT NULL AND p.auth_user_id = uid_val)
      OR (uid_text <> '' AND p.id = uid_text)
      OR (claim_email <> '' AND LOWER(p.email) = claim_email)
    )
    AND UPPER(p.role) = 'ADMIN'
  ) THEN
    RETURN true;
  END IF;

  RETURN false;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

-- 4. STRICT RLS POLICIES
DO $$
BEGIN
  -- Harden users & profiles: never expose users table to anonymous requests
  ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.recordings ENABLE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS client_read_users ON public.users;
  CREATE POLICY client_read_own_or_manager_users
    ON public.users
    FOR SELECT TO authenticated
    USING (
      public.is_admin()
      OR public.is_question_manager()
      OR (auth.uid() IS NOT NULL AND auth_user_id = auth.uid())
      OR id = COALESCE(auth.uid()::text, '')
      OR LOWER(email) = LOWER(COALESCE(auth.jwt() ->> 'email', ''))
    );

  REVOKE INSERT, UPDATE, DELETE ON public.users FROM anon;
  REVOKE SELECT ON public.users FROM anon;
  REVOKE INSERT, UPDATE, DELETE ON public.profiles FROM anon;
  REVOKE SELECT ON public.profiles FROM anon;

  DROP POLICY IF EXISTS client_read_own_or_admin_profiles ON public.profiles;
  CREATE POLICY client_read_own_or_admin_profiles
    ON public.profiles
    FOR SELECT TO authenticated
    USING (
      public.is_admin()
      OR public.is_question_manager()
      OR (auth.uid() IS NOT NULL AND auth_user_id = auth.uid())
      OR id = COALESCE(auth.uid()::text, '')
      OR LOWER(email) = LOWER(COALESCE(auth.jwt() ->> 'email', ''))
    );

  -- Recordings: service_role full access; authorized ADMINs only for metadata SELECT
  DROP POLICY IF EXISTS service_role_full_recordings ON public.recordings;
  CREATE POLICY service_role_full_recordings
    ON public.recordings
    FOR ALL TO service_role USING (true) WITH CHECK (true);

  DROP POLICY IF EXISTS admin_read_recordings ON public.recordings;
  CREATE POLICY admin_read_recordings
    ON public.recordings
    FOR SELECT TO authenticated
    USING (public.is_admin());

  REVOKE ALL ON public.recordings FROM anon;
  REVOKE INSERT, UPDATE, DELETE ON public.recordings FROM authenticated;
END $$;

GRANT SELECT ON public.recordings TO authenticated;
GRANT ALL ON public.recordings TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
