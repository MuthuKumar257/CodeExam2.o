import bcrypt from 'bcryptjs';
import { UserService } from '../services/userService.js';
import {
  memoryStore,
  supabase,
  isSupabaseConfigured,
  persistRecordToSupabase,
  unpackSupabaseRow,
  savePersistentStore,
} from '../services/supabaseService.js';
import { sendSuccess, sendPaginated, sendError } from '../utils/response.js';
import { broadcastDatabaseUpdate } from '../websocket/testSocket.js';
import { logger } from '../utils/logger.js';

export function normalizeRegisterNumber(val) {
  if (val === undefined || val === null) return '';
  return String(val).trim();
}

function sanitizeUser(user) {
  if (!user) return user;
  const { password: _, ...safeUser } = user;
  const reg = normalizeRegisterNumber(
    safeUser.register_number ?? safeUser.registerNumber ?? safeUser.registerNo ?? safeUser.rollNumber
  );
  return {
    ...safeUser,
    register_number: reg,
    registerNumber: reg,
    registerNo: reg,
  };
}

export class UserController {
  /**
   * List users with optional role & department filtering and pagination
   */
  static async getUsers(req, res, next) {
    try {
      const { role, department, page = 1, limit = 50 } = req.query;
      const result = await UserService.listUsers({ role, department, page, limit });
      const safeData = result.data.map(sanitizeUser);
      return sendPaginated(res, safeData, result.pagination, 'Users retrieved successfully.');
    } catch (err) {
      return sendError(res, 'Unable to fetch users from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  /**
   * Get user by unique ID
   */
  static async getUserById(req, res, next) {
    try {
      const user = await UserService.findUserById(req.params.id);
      if (!user) {
        return sendError(res, 'User not found.', 404, 'NOT_FOUND', req.requestId);
      }
      return sendSuccess(res, sanitizeUser(user));
    } catch (err) {
      return sendError(res, 'Unable to fetch user from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  /**
   * Create a user
   */
  static async createUser(req, res, next) {
    try {
      const { name, email, password, role = 'STUDENT', department, institution_id, ...extra } = req.body;
      const reg = normalizeRegisterNumber(
        req.body.register_number ?? req.body.registerNumber ?? req.body.registerNo
      );

      const created = await UserService.createUser({
        name,
        email,
        password,
        role,
        register_number: reg,
        department,
        institution_id,
        extraFields: {
          ...extra,
          registerNumber: reg,
          registerNo: reg,
        },
      });

      const safeCreated = sanitizeUser(created);
      broadcastDatabaseUpdate({ table: 'users', id: created.id, data: safeCreated, action: 'save' });
      if (UserService.isStudentRecord(safeCreated)) {
        broadcastDatabaseUpdate({ table: 'students', id: created.id, data: safeCreated, action: 'save' });
      }
      return sendSuccess(res, safeCreated, 'User created successfully.', 201);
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

  /**
   * Update a user profile
   */
  static async updateUser(req, res, next) {
    try {
      const userId = req.params.id;
      const updated = await UserService.updateUser({
        userId,
        updates: req.body || {},
        actor: req.user,
        requireStudentRole: false,
      });
      const safeUser = sanitizeUser(updated);
      broadcastDatabaseUpdate({ table: 'users', id: userId, data: safeUser, action: 'save' });
      if (UserService.isStudentRecord(safeUser)) {
        broadcastDatabaseUpdate({ table: 'students', id: userId, data: safeUser, action: 'save' });
      } else if (String(safeUser?.role || '').toUpperCase() === 'FACULTY') {
        broadcastDatabaseUpdate({ table: 'faculty', id: userId, data: safeUser, action: 'save' });
      }
      return sendSuccess(res, safeUser, 'User updated successfully.');
    } catch (err) {
      if (err.statusCode && err.errorCode) {
        return sendError(res, err.message, err.statusCode, err.errorCode, req.requestId);
      }
      next(err);
    }
  }

  /**
   * Delete a user across memory, database, and class associations
   */
  static async deleteUser(req, res, next) {
    const requestId = req.requestId || `REQ-${Date.now().toString(36)}`;
    try {
      const result = await UserService.deleteStudentAccount({
        studentId: req.params.id,
        actor: req.user,
        requireStudentRole: false,
        requestId,
      });
      const msg = result.alreadyDeleted ? 'User has already been deleted.' : 'User deleted successfully.';
      return sendSuccess(res, result, msg);
    } catch (err) {
      logger.error(`[UserController] [${requestId}] Error deleting user: ${err.message}`);
      if (err.statusCode && err.errorCode) {
        return sendError(res, err.message, err.statusCode, err.errorCode, requestId);
      }
      if (typeof next === 'function') {
        return next(err);
      }
      return sendError(res, err.message, err.statusCode || 500, err.errorCode || 'INTERNAL_ERROR', requestId);
    }
  }

  /**
   * Reset user password
   */
  static async resetPassword(req, res, next) {
    try {
      const userId = req.params.id;
      let index = memoryStore.users.findIndex((u) => String(u.id) === String(userId));
      if (index === -1 && isSupabaseConfigured && supabase) {
        try {
          const loaded = await UserService.findUserById(userId);
          if (loaded) {
            index = memoryStore.users.findIndex((u) => String(u.id) === String(userId));
          }
        } catch {}
      }
      if (index === -1) {
        return sendError(res, 'User not found.', 404, 'NOT_FOUND', req.requestId);
      }

      const user = memoryStore.users[index];
      const upperRole = String(user.role || 'STUDENT').toUpperCase();
      const defaultPass = upperRole === 'FACULTY' ? 'Faculty@123' : upperRole === 'ADMIN' ? 'Admin@123' : 'Student@123';
      const newPassword = req.body.password || req.body.newPassword || defaultPass;
      const hashedPassword = await bcrypt.hash(newPassword, 10);
      const updatedAt = new Date().toISOString();

      delete memoryStore.users[index].rawPassword;
      delete memoryStore.users[index].tempPassword;
      memoryStore.users[index].password = hashedPassword;
      memoryStore.users[index].updated_at = updatedAt;

      if (isSupabaseConfigured && supabase) {
        let nextAuthUid = user.auth_user_id || null;
        try {
          if (nextAuthUid && supabase.auth?.admin?.updateUserById) {
            const { error: authUpdErr } = await supabase.auth.admin.updateUserById(nextAuthUid, { password: newPassword });
            if (authUpdErr) {
              logger.warn(`[UserController] Auth password reset warning for ${userId}: ${authUpdErr.message}`);
            }
          } else if (!nextAuthUid && user.email && supabase.auth?.admin?.createUser) {
            const { data: sbCreated, error: authCreateErr } = await supabase.auth.admin.createUser({
              email: UserService.normalizeEmail(user.email),
              password: newPassword,
              email_confirm: true,
              user_metadata: {
                name: user.name || '',
                role: upperRole,
              },
              app_metadata: { role: upperRole },
            });
            if (authCreateErr) {
              logger.warn(`[UserController] Auth account creation warning on password reset for ${userId}: ${authCreateErr.message}`);
            } else if (sbCreated?.user?.id) {
              nextAuthUid = sbCreated.user.id;
            }
          }
        } catch (authErr) {
          logger.warn(`[UserController] Auth password reset exception for ${userId}: ${authErr?.message}`);
        }

        const updatedUserForDb = {
          ...user,
          password: hashedPassword,
          ...(nextAuthUid ? { auth_user_id: nextAuthUid } : {}),
          updated_at: updatedAt,
          updatedAt,
        };
        delete updatedUserForDb.rawPassword;
        delete updatedUserForDb.tempPassword;
        const dbRow = UserService.buildUserSupabaseRow(updatedUserForDb);
        await persistRecordToSupabase('users', dbRow, { onConflict: 'id', fallbackTable: 'profiles' });
        if (nextAuthUid) {
          memoryStore.users[index].auth_user_id = nextAuthUid;
        }
      }

      savePersistentStore();
      return sendSuccess(res, { id: userId, reset: true }, 'Password reset successfully.');
    } catch (err) {
      next(err);
    }
  }

  /**
   * Update current user's password
   */
  static async updatePassword(req, res, next) {
    try {
      const userId = req.params.id;
      const actorRole = String(req.user?.role || '').toUpperCase();
      if (!req.user || (String(req.user.id) !== String(userId) && !['ADMIN', 'FACULTY'].includes(actorRole))) {
        return sendError(res, 'You do not have permission to update this user password.', 403, 'FORBIDDEN', req.requestId);
      }

      let index = memoryStore.users.findIndex((u) => String(u.id) === String(userId));
      if (index === -1 && isSupabaseConfigured && supabase) {
        try {
          const loaded = await UserService.findUserById(userId);
          if (loaded) {
            index = memoryStore.users.findIndex((u) => String(u.id) === String(userId));
          }
        } catch {}
      }
      if (index === -1) {
        return sendError(res, 'User not found.', 404, 'NOT_FOUND', req.requestId);
      }

      const newPassword = req.body.password || req.body.newPassword;
      if (!newPassword || newPassword.length < 6) {
        return sendError(res, 'Password must be at least 6 characters long.', 400, 'INVALID_PASSWORD', req.requestId);
      }

      const hashedPassword = await bcrypt.hash(newPassword, 10);
      const updatedAt = new Date().toISOString();
      delete memoryStore.users[index].rawPassword;
      delete memoryStore.users[index].tempPassword;
      memoryStore.users[index].password = hashedPassword;
      memoryStore.users[index].mustChangePassword = false;
      memoryStore.users[index].updated_at = updatedAt;

      if (isSupabaseConfigured && supabase) {
        try {
          const authUid = memoryStore.users[index].auth_user_id;
          if (authUid && supabase.auth?.admin?.updateUserById) {
            const { error: authErr } = await supabase.auth.admin.updateUserById(authUid, { password: newPassword });
            if (authErr) {
              logger.warn(`[UserController] Auth password update warning for ${userId}: ${authErr.message}`);
            }
          }
        } catch (authErr) {
          logger.warn(`[UserController] Auth password update exception for ${userId}: ${authErr?.message}`);
        }
        const dbRow = UserService.buildUserSupabaseRow(memoryStore.users[index]);
        await persistRecordToSupabase('users', dbRow, { onConflict: 'id', fallbackTable: 'profiles' });
      }

      savePersistentStore();
      return sendSuccess(res, { id: userId }, 'Password updated successfully.');
    } catch (err) {
      next(err);
    }
  }
}
