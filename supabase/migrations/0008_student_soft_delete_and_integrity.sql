-- ==============================================================================
-- CodeExam Migration 0008: Persistent Student Soft-Deletion & Scope Integrity
-- 1. Adds persistent soft-delete & status columns on `public.users` and `public.profiles`
--    so deleted students survive restarts/redeployments without losing historical
--    attempts, submissions, or recordings.
-- 2. Updates RLS policies to block soft-deleted accounts and keep user/student
--    deletions enforced through authorized backend workflows (`service_role`).
-- ==============================================================================

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT,
  ADD COLUMN IF NOT EXISTS deletion_reason TEXT;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT,
  ADD COLUMN IF NOT EXISTS deletion_reason TEXT;

-- Backfill flags conservatively for any rows previously marked deleted in JSONB
UPDATE public.users
SET
  is_deleted = true,
  is_active = false,
  status = 'DELETED',
  deleted_at = COALESCE(deleted_at, updated_at, now())
WHERE
  is_deleted = false
  AND (
    UPPER(COALESCE(status, '')) = 'DELETED'
    OR LOWER(COALESCE(data ->> 'isDeleted', data ->> 'is_deleted', 'false')) = 'true'
    OR UPPER(COALESCE(data ->> 'status', '')) = 'DELETED'
  );

UPDATE public.profiles
SET
  is_deleted = true,
  is_active = false,
  status = 'DELETED',
  deleted_at = COALESCE(deleted_at, updated_at, now())
WHERE
  is_deleted = false
  AND (
    UPPER(COALESCE(status, '')) = 'DELETED'
    OR LOWER(COALESCE(data ->> 'isDeleted', data ->> 'is_deleted', 'false')) = 'true'
    OR UPPER(COALESCE(data ->> 'status', '')) = 'DELETED'
  );

CREATE INDEX IF NOT EXISTS idx_users_active_role_dept
  ON public.users (role, department)
  WHERE is_deleted = false;

CREATE INDEX IF NOT EXISTS idx_profiles_active_role_dept
  ON public.profiles (role, department)
  WHERE is_deleted = false;

CREATE OR REPLACE FUNCTION public.is_active_account() RETURNS BOOLEAN AS $$
DECLARE
  uid_text TEXT;
  claim_email TEXT;
BEGIN
  IF auth.role() = 'service_role' THEN
    RETURN true;
  END IF;

  IF auth.role() <> 'authenticated' THEN
    RETURN false;
  END IF;

  uid_text := COALESCE(auth.uid()::text, '');
  claim_email := LOWER(COALESCE(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email', ''));

  IF EXISTS (
    SELECT 1
    FROM public.users u
    WHERE (
      (auth.uid() IS NOT NULL AND u.auth_user_id = auth.uid())
      OR (uid_text <> '' AND u.id = uid_text)
      OR (claim_email <> '' AND LOWER(u.email) = claim_email)
    )
    AND (
      u.is_deleted = true
      OR UPPER(COALESCE(u.status, '')) = 'DELETED'
    )
  ) THEN
    RETURN false;
  END IF;

  RETURN true;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public;

DO $$
BEGIN
  ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS client_read_own_or_manager_users ON public.users;
  CREATE POLICY client_read_own_or_manager_users
    ON public.users
    FOR SELECT TO authenticated
    USING (
      public.is_active_account()
      AND is_deleted = false
      AND (
        public.is_admin()
        OR (
          public.is_question_manager()
          AND UPPER(COALESCE(role, 'CANDIDATE')) IN ('STUDENT', 'CANDIDATE')
        )
        OR (auth.uid() IS NOT NULL AND auth_user_id = auth.uid())
        OR id = COALESCE(auth.uid()::text, '')
        OR LOWER(email) = LOWER(COALESCE(auth.jwt() ->> 'email', ''))
      )
    );

  DROP POLICY IF EXISTS client_read_own_or_admin_profiles ON public.profiles;
  CREATE POLICY client_read_own_or_admin_profiles
    ON public.profiles
    FOR SELECT TO authenticated
    USING (
      public.is_active_account()
      AND is_deleted = false
      AND (
        public.is_admin()
        OR (
          public.is_question_manager()
          AND UPPER(COALESCE(role, 'CANDIDATE')) IN ('STUDENT', 'CANDIDATE')
        )
        OR (auth.uid() IS NOT NULL AND auth_user_id = auth.uid())
        OR id = COALESCE(auth.uid()::text, '')
        OR LOWER(email) = LOWER(COALESCE(auth.jwt() ->> 'email', ''))
      )
    );

  -- Keep direct table mutations restricted to backend service_role
  REVOKE INSERT, UPDATE, DELETE ON public.users FROM anon, authenticated;
  REVOKE INSERT, UPDATE, DELETE ON public.profiles FROM anon, authenticated;
END $$;

NOTIFY pgrst, 'reload schema';
