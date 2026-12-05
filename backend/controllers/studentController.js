import { UserService } from '../services/userService.js';
import { memoryStore, supabase, isSupabaseConfigured, savePersistentStore, persistRecordToSupabase } from '../services/supabaseService.js';
import { sendSuccess, sendPaginated, sendError } from '../utils/response.js';
import { broadcastDatabaseUpdate } from '../websocket/testSocket.js';

export class StudentController {
  static async getStudents(req, res, next) {
    try {
      const { page = 1, limit = 50, department } = req.query;
      const result = await UserService.listUsers({
        role: 'STUDENT',
        department,
        page,
        limit,
      });
      return sendPaginated(res, result.data, result.pagination, 'Students retrieved successfully.');
    } catch (err) {
      return sendError(res, 'Unable to fetch data from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  static async getStudentStats(req, res, next) {
    try {
      const stats = await UserService.getStudentStats();
      return sendSuccess(res, stats, 'Student statistics retrieved successfully.');
    } catch (err) {
      return sendError(res, 'Unable to retrieve student statistics.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  static async getStudentById(req, res, next) {
    try {
      const student = await UserService.findUserById(req.params.id);
      if (!student || String(student.role).toUpperCase() !== 'STUDENT') {
        return sendError(res, 'Student not found.', 404, 'NOT_FOUND');
      }
      const { password: _, ...safeStudent } = student;
      return sendSuccess(res, safeStudent);
    } catch (err) {
      return sendError(res, 'Unable to fetch student from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  static async createStudent(req, res, next) {
    try {
      const { email, name, password, department, institution_id, ...extra } = req.body;
      const rawReg = req.body.register_number ?? req.body.registerNumber ?? req.body.registerNo;
      const reg = rawReg !== undefined && rawReg !== null ? String(rawReg).trim() : '';

      const created = await UserService.createUser({
        name,
        email,
        password,
        role: 'STUDENT',
        register_number: reg,
        department,
        institution_id,
        extraFields: {
          registerNumber: reg,
          registerNo: reg,
          ...extra,
        },
      });
      broadcastDatabaseUpdate({ table: 'users', id: created.id, data: created, action: 'save' });
      broadcastDatabaseUpdate({ table: 'students', id: created.id, data: created, action: 'save' });
      return sendSuccess(res, created, 'Student created successfully.', 201);
    } catch (err) {
      if (err.errorCode === 'EMAIL_ALREADY_EXISTS') {
        return sendError(res, err.message, 409, 'EMAIL_ALREADY_EXISTS');
      }
      if (err.errorCode === 'REGISTER_NUMBER_ALREADY_EXISTS') {
        return sendError(res, err.message, 409, 'REGISTER_NUMBER_ALREADY_EXISTS');
      }
      if (err.errorCode === 'MISSING_FIELDS' || err.errorCode === 'INVALID_EMAIL') {
        return sendError(res, err.message, 400, err.errorCode);
      }
      next(err);
    }
  }

  static async bulkImport(req, res, next) {
    try {
      const studentsList = Array.isArray(req.body) ? req.body : req.body.students || [];
      if (!Array.isArray(studentsList) || studentsList.length === 0) {
        return sendError(res, 'List of students is required for bulk import.', 400, 'MISSING_STUDENTS_LIST');
      }
      const result = await UserService.bulkImportStudents(studentsList);
      if (result.imported && result.imported.length > 0) {
        broadcastDatabaseUpdate({ table: 'users', data: result.imported, action: 'save' });
        broadcastDatabaseUpdate({ table: 'students', data: result.imported, action: 'save' });
      }
      return sendSuccess(res, result, 'Bulk student import processed.', 200);
    } catch (err) {
      next(err);
    }
  }

  static async updateStudent(req, res, next) {
    try {
      const index = memoryStore.users.findIndex((u) => u.id === req.params.id && ['STUDENT', 'CANDIDATE'].includes(String(u.role).toUpperCase()));
      if (index === -1) {
        return sendError(res, 'Student not found.', 404, 'NOT_FOUND');
      }

      // If email is being updated, verify it doesn't collide with existing user
      if (req.body.email) {
        const normalized = UserService.normalizeEmail(req.body.email);
        const existing = await UserService.findUserByNormalizedEmail(normalized);
        if (existing && existing.id !== req.params.id) {
          return sendError(res, 'This email is already registered to another person.', 409, 'EMAIL_ALREADY_EXISTS');
        }
        req.body.email = normalized;
        req.body.email_normalized = normalized;
      }

      let regVal = memoryStore.users[index].register_number ?? memoryStore.users[index].registerNumber ?? memoryStore.users[index].registerNo ?? '';
      if (req.body.register_number !== undefined || req.body.registerNumber !== undefined || req.body.registerNo !== undefined) {
        const raw = req.body.register_number ?? req.body.registerNumber ?? req.body.registerNo;
        regVal = raw !== undefined && raw !== null ? String(raw).trim() : '';
      }

      const {
        password: _ignorePass,
        rawPassword: _ignoreRawPass,
        tempPassword: _ignoreTempPass,
        ...sanitizedBody
      } = req.body || {};

      const updated = {
        ...memoryStore.users[index],
        ...sanitizedBody,
        id: req.params.id,
        register_number: regVal,
        registerNumber: regVal,
        registerNo: regVal,
        updated_at: new Date().toISOString(),
      };

      if (isSupabaseConfigured && supabase) {
        const supabaseRow = UserService.buildUserSupabaseRow(updated);
        await persistRecordToSupabase('users', supabaseRow, {
          onConflict: 'id',
          fallbackTable: 'profiles',
        });
      }

      memoryStore.users[index] = updated;
      savePersistentStore();

      const { password: _, ...safeStudent } = updated;
      broadcastDatabaseUpdate({ table: 'users', id: req.params.id, data: safeStudent, action: 'save' });
      broadcastDatabaseUpdate({ table: 'students', id: req.params.id, data: safeStudent, action: 'save' });
      return sendSuccess(res, safeStudent, 'Student updated successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async deleteStudent(req, res, next) {
    const requestId = req.requestId || `REQ-${Date.now().toString(36)}`;
    try {
      const studentId = req.params.id;
      if (!studentId || typeof studentId !== 'string' || !studentId.trim()) {
        return sendError(res, 'Student ID is required.', 400, 'MISSING_ID', requestId);
      }

      if (!memoryStore.deletedUserIds) {
        memoryStore.deletedUserIds = new Set();
      }
      if (memoryStore.deletedUserIds.has(studentId)) {
        return sendSuccess(res, { id: studentId, deleted: true, alreadyDeleted: true }, 'Student already deleted.');
      }

      const index = memoryStore.users.findIndex((u) => u.id === studentId && ['STUDENT', 'CANDIDATE'].includes(String(u.role).toUpperCase()));
      if (index === -1) {
        return sendError(res, 'Student not found.', 404, 'NOT_FOUND', requestId);
      }

      if (isSupabaseConfigured && supabase) {
        const usersDelete = await supabase.from('users').delete().eq('id', studentId);
        if (usersDelete.error && usersDelete.error.code !== 'PGRST205') throw usersDelete.error;
        if (usersDelete.error?.code === 'PGRST205') {
          const profilesDelete = await supabase.from('profiles').delete().eq('id', studentId);
          if (profilesDelete.error) throw profilesDelete.error;
        } else {
          const profilesDelete = await supabase.from('profiles').delete().eq('id', studentId);
          if (profilesDelete.error && profilesDelete.error.code !== 'PGRST205') throw profilesDelete.error;
        }
        if (supabase.auth?.admin?.deleteUser) {
          try { await supabase.auth.admin.deleteUser(studentId); } catch {}
        }
      }

      memoryStore.users.splice(index, 1);
      memoryStore.deletedUserIds.add(studentId);

      // Cascade remove student from classes
      if (Array.isArray(memoryStore.classes)) {
        for (const cls of memoryStore.classes) {
          if (Array.isArray(cls.studentIds) && cls.studentIds.includes(studentId)) {
            cls.studentIds = cls.studentIds.filter((id) => id !== studentId);
            if (isSupabaseConfigured && supabase) {
              try {
                await supabase.from('classes').update(cls).eq('id', cls.id);
              } catch {}
            }
          }
        }
      }

      savePersistentStore();

      const { broadcastDatabaseUpdate } = await import('../websocket/testSocket.js');
      broadcastDatabaseUpdate({ table: 'users', id: studentId, action: 'delete' });
      broadcastDatabaseUpdate({ table: 'students', id: studentId, action: 'delete' });

      return sendSuccess(res, { id: studentId, deleted: true }, 'Student deleted.');
    } catch (err) {
      if (typeof next === 'function') {
        return next(err);
      }
      return sendError(res, err.message, err.statusCode || 500, err.errorCode || 'INTERNAL_ERROR', requestId);
    }
  }
}
