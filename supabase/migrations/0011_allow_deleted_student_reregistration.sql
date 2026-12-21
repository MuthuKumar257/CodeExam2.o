-- ==============================================================================
-- CodeExam Migration 0011: Allow Re-Registration of Deleted Student Emails
-- 1. Ensures soft-delete / auth linkage columns exist on `public.users` & `public.profiles`.
-- 2. Replaces unconditional UNIQUE(email) constraints with case-insensitive partial
--    unique indexes enforcing uniqueness across ACTIVE (is_deleted = false) accounts only.
-- 3. Archives email/register_number on existing soft-deleted student rows without
--    deleting any historical attempts, submissions, recordings, or audit logs.
-- ==============================================================================

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS auth_user_id UUID,
  ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT,
  ADD COLUMN IF NOT EXISTS deletion_reason TEXT;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS auth_user_id UUID,
  ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_by TEXT,
  ADD COLUMN IF NOT EXISTS deletion_reason TEXT;

-- Sync soft-delete flags from legacy JSONB payloads before archiving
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

-- Archive original email & register_number inside JSONB on soft-deleted student rows
-- so historical audit trails stay intact while freeing active email/register numbers.
UPDATE public.users
SET
  data = jsonb_set(
    jsonb_set(
      COALESCE(data, '{}'::jsonb),
      '{archived_email}',
      to_jsonb(COALESCE(NULLIF(data ->> 'archived_email', ''), email)),
      true
    ),
    '{archived_register_number}',
    to_jsonb(COALESCE(NULLIF(data ->> 'archived_register_number', ''), COALESCE(register_number, ''))),
    true
  ),
  email = 'deleted+' || LOWER(REGEXP_REPLACE(id, '[^a-zA-Z0-9._-]', '-', 'g')) || '@archived.codeexam.local',
  register_number = NULL,
  auth_user_id = NULL,
  password = NULL,
  class_ids = '[]'::jsonb,
  updated_at = now()
WHERE
  is_deleted = true
  AND UPPER(COALESCE(role, 'STUDENT')) IN ('STUDENT', 'CANDIDATE')
  AND LOWER(email) NOT LIKE '%@archived.codeexam.local';

UPDATE public.profiles
SET
  data = jsonb_set(
    jsonb_set(
      COALESCE(data, '{}'::jsonb),
      '{archived_email}',
      to_jsonb(COALESCE(NULLIF(data ->> 'archived_email', ''), email)),
      true
    ),
    '{archived_register_number}',
    to_jsonb(COALESCE(NULLIF(data ->> 'archived_register_number', ''), COALESCE(register_number, ''))),
    true
  ),
  email = 'deleted+' || LOWER(REGEXP_REPLACE(id, '[^a-zA-Z0-9._-]', '-', 'g')) || '@archived.codeexam.local',
  register_number = NULL,
  auth_user_id = NULL,
  password = NULL,
  class_ids = '[]'::jsonb,
  updated_at = now()
WHERE
  is_deleted = true
  AND UPPER(COALESCE(role, 'STUDENT')) IN ('STUDENT', 'CANDIDATE')
  AND LOWER(email) NOT LIKE '%@archived.codeexam.local';

-- Drop unconditional UNIQUE constraints on email if present and replace with
-- case-insensitive partial unique indexes scoped to active accounts only.
DO $$
DECLARE
  con RECORD;
BEGIN
  FOR con IN
    SELECT c.conname, t.relname
    FROM pg_constraint c
    JOIN pg_class t ON c.conrelid = t.oid
    JOIN pg_namespace n ON t.relnamespace = n.oid
    WHERE n.nspname = 'public'
      AND t.relname IN ('users', 'profiles')
      AND c.contype = 'u'
      AND pg_get_constraintdef(c.oid) ILIKE '%(email)%'
  LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', con.relname, con.conname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_active_email_unique
  ON public.users (LOWER(email))
  WHERE is_deleted = false;

CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_active_email_unique
  ON public.profiles (LOWER(email))
  WHERE is_deleted = false;

NOTIFY pgrst, 'reload schema';
