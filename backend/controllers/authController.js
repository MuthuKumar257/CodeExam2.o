import 'dotenv/config';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { UserService } from '../services/userService.js';
import { sendSuccess, sendError } from '../utils/response.js';

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET must be configured before starting the backend.');
}

import { memoryStore, supabase, isSupabaseConfigured } from '../services/supabaseService.js';

export class AuthController {
  static async login(req, res, next) {
    try {
      const { email, identifier, username, registerNumber, register_number, password } = req.body;
      const rawIdentifier = (identifier || email || username || registerNumber || register_number || '').trim();

      if (!rawIdentifier || !password) {
        return sendError(res, 'Email/identifier and password are required.', 400, 'MISSING_CREDENTIALS');
      }

      const normalizedEmail = UserService.normalizeEmail(rawIdentifier);

      // 1. Query by normalized email
      let user = normalizedEmail ? await UserService.findUserByNormalizedEmail(normalizedEmail) : null;

      // 2. Query by registration number
      if (!user) {
        user = await UserService.findUserByRegisterNumber(rawIdentifier);
      }

      // 3. Query by unique ID
      if (!user) {
        user = await UserService.findUserById(rawIdentifier);
      }

      // 4. Query in-memory users by username or register number or name
      if (!user) {
        const lowerId = rawIdentifier.toLowerCase();
        user = memoryStore.users.find((u) => {
          const uEmail = (u.email || '').toLowerCase();
          const uUser = (u.username || '').toLowerCase();
          const uReg = (u.register_number || u.registerNumber || u.registerNo || '').toLowerCase();
          const uName = (u.name || '').toLowerCase();
          const uId = (u.id || '').toLowerCase();
          return uEmail === lowerId || uUser === lowerId || uReg === lowerId || uName === lowerId || uId === lowerId;
        });
      }

      // 5. Query Supabase database directly if not in memory, or refresh if cached copy lacks password hash
      if ((!user || !user.password) && isSupabaseConfigured && supabase) {
        let refreshed = null;
        if (user?.id) {
          refreshed = await UserService.findUserInSupabase('id', user.id);
        }
        if (!refreshed && (user?.email || normalizedEmail)) {
          refreshed = await UserService.findUserInSupabase('email', user?.email || normalizedEmail, { ilike: true });
        }
        if (!refreshed && !user) {
          refreshed = await UserService.findUserInSupabase('register_number', rawIdentifier, { ilike: true });
        }
        if (!refreshed && !user) {
          refreshed = await UserService.findUserInSupabase('id', rawIdentifier);
        }
        if (refreshed) {
          user = refreshed;
        }
      }

      if (user && UserService.isDeletedStudent(user)) {
        return sendError(res, 'This student account has been deleted or deactivated.', 403, 'ACCOUNT_DELETED');
      }

      let isAuthenticated = false;
      let supabaseAuthUser = null;

      if (user && typeof user.password === 'string' && user.password.startsWith('$2')) {
        isAuthenticated = await bcrypt.compare(password, user.password).catch(() => false);
      }

      const authEmail = user?.email || (rawIdentifier.includes('@') ? normalizedEmail : '');
      if (!isAuthenticated && isSupabaseConfigured && supabase && authEmail) {
        try {
          const { data: sbData, error: sbError } = await supabase.auth.signInWithPassword({
            email: authEmail,
            password,
          });
          if (!sbError && sbData?.user) {
            isAuthenticated = true;
            supabaseAuthUser = sbData.user;
            if (!user) {
              user = await UserService.findUserByNormalizedEmail(UserService.normalizeEmail(sbData.user.email)) || {
                id: sbData.user.id,
                auth_user_id: sbData.user.id,
                name: sbData.user.user_metadata?.name || sbData.user.user_metadata?.full_name || sbData.user.email,
                email: sbData.user.email,
                email_normalized: UserService.normalizeEmail(sbData.user.email),
                role: (sbData.user.user_metadata?.role || sbData.user.app_metadata?.role || 'STUDENT').toUpperCase(),
                register_number: sbData.user.user_metadata?.register_number || '',
                department: sbData.user.user_metadata?.department || 'Computer Science & Engineering',
                institution_id: 'inst-01',
                created_at: sbData.user.created_at || new Date().toISOString(),
              };
            }
          }
        } catch {}
      }

      if (!user || !isAuthenticated) {
        return sendError(res, 'Invalid email or password credentials.', 401, 'INVALID_CREDENTIALS');
      }
      if (UserService.isDeletedStudent(user)) {
        return sendError(res, 'This student account has been deleted or deactivated.', 403, 'ACCOUNT_DELETED');
      }

      if (supabaseAuthUser && !user.auth_user_id) {
        user.auth_user_id = supabaseAuthUser.id;
        if (isSupabaseConfigured && supabase && user.id) {
          const { error: linkErr } = await supabase
            .from('users')
            .update({ auth_user_id: supabaseAuthUser.id, updated_at: new Date().toISOString() })
            .eq('id', user.id);
          if (linkErr?.code === 'PGRST205') {
            await supabase
              .from('profiles')
              .update({ auth_user_id: supabaseAuthUser.id, updated_at: new Date().toISOString() })
              .eq('id', user.id)
              .catch(() => {});
          }
        }
      }

      const role = String(user.role || 'STUDENT').toUpperCase();
      const token = jwt.sign(
        {
          id: user.id,
          auth_user_id: user.auth_user_id || supabaseAuthUser?.id || undefined,
          name: user.name,
          email: user.email,
          email_normalized: user.email_normalized || UserService.normalizeEmail(user.email),
          register_number: user.register_number || user.registerNumber || user.registerNo,
          role,
          department: user.department,
        },
        JWT_SECRET,
        { expiresIn: '7d' }
      );

      const { password: _, rawPassword: __, tempPassword: ___, ...safeUser } = user;
      return sendSuccess(res, { user: safeUser, token }, 'Login successful.');
    } catch (err) {
      next(err);
    }
  }

  static async register(req, res, next) {
    try {
      const { name, email, password, role = 'STUDENT', register_number, department, institution_id } = req.body;
      const created = await UserService.createUser({
        name,
        email,
        password,
        role,
        register_number,
        department,
        institution_id,
      });

      const token = jwt.sign(
        {
          id: created.id,
          name: created.name,
          email: created.email,
          email_normalized: created.email_normalized,
          role: (created.role || 'STUDENT').toUpperCase(),
          department: created.department,
        },
        JWT_SECRET,
        { expiresIn: '7d' }
      );

      return sendSuccess(res, { user: created, token }, 'Registration successful.', 201);
    } catch (err) {
      if (err.errorCode === 'EMAIL_ALREADY_EXISTS') {
        return sendError(res, err.message, 409, 'EMAIL_ALREADY_EXISTS');
      }
      if (err.errorCode === 'MISSING_FIELDS' || err.errorCode === 'INVALID_EMAIL') {
        return sendError(res, err.message, 400, err.errorCode);
      }
      next(err);
    }
  }

  static async logout(req, res, next) {
    try {
      return sendSuccess(res, { logged_out: true }, 'Logged out successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async me(req, res, next) {
    try {
      if (!req.user) {
        return sendError(res, 'Not authenticated.', 401, 'UNAUTHORIZED');
      }

      const user = await UserService.findUserById(req.user.id);
      if (user && UserService.isDeletedStudent(user)) {
        return sendError(res, 'This account has been deleted or deactivated.', 403, 'ACCOUNT_DELETED');
      }
      if (!user) {
        return sendSuccess(res, req.user);
      }

      const { password: _, rawPassword: __, tempPassword: ___, ...safeUser } = user;
      return sendSuccess(res, safeUser);
    } catch (err) {
      next(err);
    }
  }

  static async issueSessionToken(req, res, next) {
    try {
      const { userId, email, registerNumber, register_number, supabaseAccessToken } = req.body || {};
      const targetId = (userId || '').trim();
      const targetEmail = (email || '').trim().toLowerCase();
      const targetReg = (registerNumber || register_number || '').trim();

      let verifiedSupabaseUser = null;
      const candidateSbToken = typeof supabaseAccessToken === 'string'
        ? supabaseAccessToken.trim()
        : (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : '');

      if (candidateSbToken && isSupabaseConfigured && supabase) {
        try {
          const { data: sbUserData, error: sbErr } = await supabase.auth.getUser(candidateSbToken);
          if (!sbErr && sbUserData?.user) {
            verifiedSupabaseUser = sbUserData.user;
          }
        } catch {}
      }

      if (process.env.NODE_ENV === 'production' && !req.user && !verifiedSupabaseUser) {
        return sendError(res, 'Valid authenticated session is required to issue a session token.', 401, 'UNAUTHORIZED');
      }

      let user = null;
      if (verifiedSupabaseUser) {
        const verifiedEmail = UserService.normalizeEmail(verifiedSupabaseUser.email);
        user = (verifiedEmail && await UserService.findUserByNormalizedEmail(verifiedEmail))
          || await UserService.findUserById(verifiedSupabaseUser.id)
          || {
            id: verifiedSupabaseUser.id,
            auth_user_id: verifiedSupabaseUser.id,
            name: verifiedSupabaseUser.user_metadata?.name || verifiedSupabaseUser.email,
            email: verifiedSupabaseUser.email,
            role: (verifiedSupabaseUser.user_metadata?.role || 'STUDENT').toUpperCase(),
          };
      } else {
        if (targetId) {
          user = await UserService.findUserById(targetId);
        }
        if (!user && targetEmail) {
          user = await UserService.findUserByNormalizedEmail(targetEmail);
        }
        if (!user && targetReg) {
          user = await UserService.findUserByRegisterNumber(targetReg);
        }
        if (!user && req.user) {
          user = req.user;
        }
      }
      if (!user) {
        return sendError(res, 'User identity could not be resolved.', 404, 'USER_NOT_FOUND');
      }
      if (UserService.isDeletedStudent(user)) {
        return sendError(res, 'This account has been deleted or deactivated.', 403, 'ACCOUNT_DELETED');
      }

      const role = String(user.role || 'STUDENT').toUpperCase();
      const token = jwt.sign(
        {
          id: user.id,
          name: user.name,
          email: user.email,
          email_normalized: user.email_normalized || UserService.normalizeEmail(user.email),
          register_number: user.register_number || user.registerNumber || user.registerNo,
          role,
          department: user.department,
        },
        JWT_SECRET,
        { expiresIn: '7d' }
      );

      return sendSuccess(res, { token }, 'Session token issued.');
    } catch (err) {
      next(err);
    }
  }

  static async refreshToken(req, res, next) {
    try {
      if (!req.user) {
        return sendError(res, 'Not authenticated.', 401, 'UNAUTHORIZED');
      }
      const token = jwt.sign(
        {
          id: req.user.id,
          name: req.user.name,
          email: req.user.email,
          email_normalized: req.user.email_normalized || UserService.normalizeEmail(req.user.email),
          register_number: req.user.register_number,
          role: (req.user.role || 'STUDENT').toUpperCase(),
          department: req.user.department,
        },
        JWT_SECRET,
        { expiresIn: '7d' }
      );
      return sendSuccess(res, { token }, 'Token refreshed successfully.');
    } catch (err) {
      next(err);
    }
  }
}

