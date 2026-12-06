-- ==============================================================================
-- CodeExam Migration 0009: Enforce Single Admin Account (cse.admin@drngp.ac.in)
-- Removes all other ADMIN accounts from public.users and public.profiles
-- and provisions/updates cse.admin@drngp.ac.in with hashed Admin@123 password.
-- ==============================================================================

DELETE FROM public.users
WHERE UPPER(COALESCE(role, '')) = 'ADMIN'
  AND LOWER(COALESCE(email, '')) <> 'cse.admin@drngp.ac.in';

DELETE FROM public.profiles
WHERE UPPER(COALESCE(role, '')) = 'ADMIN'
  AND LOWER(COALESCE(email, '')) <> 'cse.admin@drngp.ac.in';

INSERT INTO public.users (
  id,
  name,
  email,
  role,
  department,
  institution_id,
  password,
  is_deleted,
  is_active,
  status,
  created_at,
  updated_at
) VALUES (
  'usr-admin-cse-drngp',
  'CSE Administrator',
  'cse.admin@drngp.ac.in',
  'ADMIN',
  'Computer Science and Engineering',
  'inst-01',
  '$2a$10$CQSSpupAtyPZZUxWYOw2uOJ.aR5jd3zZtgx802BRQmVXf5aJr9bC.',
  false,
  true,
  'ACTIVE',
  now(),
  now()
)
ON CONFLICT (email) DO UPDATE SET
  name = EXCLUDED.name,
  role = 'ADMIN',
  department = EXCLUDED.department,
  institution_id = EXCLUDED.institution_id,
  password = EXCLUDED.password,
  is_deleted = false,
  is_active = true,
  status = 'ACTIVE',
  deleted_at = NULL,
  deleted_by = NULL,
  updated_at = now();

INSERT INTO public.profiles (
  id,
  name,
  email,
  role,
  department,
  institution_id,
  password,
  is_deleted,
  is_active,
  status,
  created_at,
  updated_at
) VALUES (
  'usr-admin-cse-drngp',
  'CSE Administrator',
  'cse.admin@drngp.ac.in',
  'ADMIN',
  'Computer Science and Engineering',
  'inst-01',
  '$2a$10$CQSSpupAtyPZZUxWYOw2uOJ.aR5jd3zZtgx802BRQmVXf5aJr9bC.',
  false,
  true,
  'ACTIVE',
  now(),
  now()
)
ON CONFLICT (email) DO UPDATE SET
  name = EXCLUDED.name,
  role = 'ADMIN',
  department = EXCLUDED.department,
  institution_id = EXCLUDED.institution_id,
  password = EXCLUDED.password,
  is_deleted = false,
  is_active = true,
  status = 'ACTIVE',
  deleted_at = NULL,
  deleted_by = NULL,
  updated_at = now();

NOTIFY pgrst, 'reload schema';
