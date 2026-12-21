import 'dotenv/config';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { UserService } from '../services/userService.js';
import { sendSuccess, sendError } from '../utils/response.js';

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET must be configured before starting the backend.');
}

import { supabase, isSupabaseConfigured, persistRecordToSupabase } from '../services/supabaseService.js';

export class AuthController {
  static async login(req, res, next) {
    try {
      const { email, identifier, username, registerNumber, register_number, password } = req.body || {};
      const identifierValue = identifier || email || username || registerNumber || register_number || '';
      const rawIdentifier = typeof identifierValue === 'string' ? identifierValue.trim() : '';

      if (!rawIdentifier || typeof password !== 'string' || !password) {
        return sendError(res, 'Email/identifier and password are required.', 400, 'MISSING_CREDENTIALS');
      }

      const normalizedEmail = UserService.normalizeEmail(rawIdentifier);
      let user = await UserService.findUserForAuthentication(rawIdentifier);

      if (user && UserService.isDeletedStudent(user)) {
        return sendError(res, 'This student account has been deleted or deactivated.', 403, 'ACCOUNT_DELETED');
      }
      if (user && !UserService.isActiveAccount(user)) {
        return sendError(res, 'This account is disabled. Please contact your administrator.', 403, 'ACCOUNT_DISABLED');
      }

      let isAuthenticated = false;
      let supabaseAuthUser = null;

      if (user && typeof user.password === 'string' && user.password.startsWith('$2')) {
        isAuthenticated = await bcrypt.compare(password, user.password);
      }

      const authEmail = UserService.normalizeEmail(user?.email || (rawIdentifier.includes('@') ? normalizedEmail : ''));
      if (!isAuthenticated && isSupabaseConfigured && supabase && authEmail) {
        const { data: sbData, error: sbError } = await supabase.auth.signInWithPassword({
          email: authEmail,
          password,
        });
        if (sbError?.code === 'email_not_confirmed') {
          return sendError(res, 'Please confirm your email address before signing in.', 403, 'EMAIL_NOT_CONFIRMED');
        }
        if (sbError && sbError.code !== 'invalid_credentials' && ![400, 401].includes(Number(sbError.status))) {
          const authError = new Error('The authentication service is temporarily unavailable.');
          authError.statusCode = 503;
          authError.errorCode = 'AUTH_PROVIDER_UNAVAILABLE';
          throw authError;
        }
        if (!sbError && sbData?.user) {
          isAuthenticated = true;
          supabaseAuthUser = sbData.user;
          if (!user) {
            user = await UserService.findUserForAuthentication(UserService.normalizeEmail(sbData.user.email)) || {
              id: sbData.user.id,
              auth_user_id: sbData.user.id,
              name: sbData.user.user_metadata?.name || sbData.user.user_metadata?.full_name || sbData.user.email,
              email: UserService.normalizeEmail(sbData.user.email),
              email_normalized: UserService.normalizeEmail(sbData.user.email),
              role: String(sbData.user.app_metadata?.role || 'STUDENT').toUpperCase(),
              register_number: sbData.user.user_metadata?.register_number || '',
              department: sbData.user.user_metadata?.department || 'Computer Science & Engineering',
              institution_id: 'inst-01',
              created_at: sbData.user.created_at || new Date().toISOString(),
            };
          }
        }
      }

      if (!user || !isAuthenticated) {
        return sendError(res, 'Invalid email or password credentials.', 401, 'INVALID_CREDENTIALS');
      }
      if (UserService.isDeletedStudent(user)) {
        return sendError(res, 'This student account has been deleted or deactivated.', 403, 'ACCOUNT_DELETED');
      }
      if (!UserService.isActiveAccount(user)) {
        return sendError(res, 'This account is disabled. Please contact your administrator.', 403, 'ACCOUNT_DISABLED');
      }

      if (supabaseAuthUser && !user.auth_user_id) {
        user.auth_user_id = supabaseAuthUser.id;
        if (isSupabaseConfigured && supabase && user.id) {
          try {
            const linkRow = UserService.buildUserSupabaseRow({
              ...user,
              auth_user_id: supabaseAuthUser.id,
              updated_at: new Date().toISOString(),
            });
            await persistRecordToSupabase('users', linkRow, { onConflict: 'id', fallbackTable: 'profiles' });
          } catch {}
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
      const { name, email, password, role = 'STUDENT', register_number, department, institution_id } = req.body || {};
      const requestedRole = String(role).trim().toUpperCase();
      if (!['STUDENT', 'CANDIDATE'].includes(requestedRole)) {
        return sendError(res, 'Public registration is limited to student accounts.', 403, 'FORBIDDEN');
      }
      if (typeof password !== 'string' || password.length < 6) {
        return sendError(res, 'Password must be at least 6 characters.', 400, 'WEAK_PASSWORD');
      }

      const created = await UserService.createUser({
        name,
        email,
        password,
        role: requestedRole,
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
      if (['EMAIL_ALREADY_EXISTS', 'REGISTER_NUMBER_ALREADY_EXISTS'].includes(err.errorCode)) {
        return sendError(res, err.message, 409, err.errorCode, req.requestId);
      }
      if (err.errorCode === 'MISSING_FIELDS' || err.errorCode === 'INVALID_EMAIL') {
        return sendError(res, err.message, 400, err.errorCode, req.requestId);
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
            role: String(verifiedSupabaseUser.app_metadata?.role || 'STUDENT').toUpperCase(),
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

