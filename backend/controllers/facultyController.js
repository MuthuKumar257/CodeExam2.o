import { UserService } from '../services/userService.js';
import { memoryStore, supabase, isSupabaseConfigured, persistRecordToSupabase, savePersistentStore } from '../services/supabaseService.js';
import { sendSuccess, sendPaginated, sendError } from '../utils/response.js';
import { broadcastDatabaseUpdate } from '../websocket/testSocket.js';

export class FacultyController {
  static async getFaculty(req, res, next) {
    try {
      const { page = 1, limit = 50, department } = req.query;
      const result = await UserService.listUsers({
        role: 'FACULTY',
        department,
        page,
        limit,
      });
      return sendPaginated(res, result.data, result.pagination, 'Faculty members retrieved successfully.');
    } catch (err) {
      return sendError(res, 'Unable to fetch data from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  static async getFacultyById(req, res, next) {
    try {
      const faculty = await UserService.findUserById(req.params.id);
      if (!faculty || String(faculty.role).toUpperCase() !== 'FACULTY') {
        return sendError(res, 'Faculty member not found.', 404, 'NOT_FOUND');
      }
      const { password: _, ...safeFaculty } = faculty;
      return sendSuccess(res, safeFaculty);
    } catch (err) {
      return sendError(res, 'Unable to fetch faculty member from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  static async createFaculty(req, res, next) {
    try {
      const { email, name, password, department, institution_id } = req.body;
      const created = await UserService.createUser({
        name,
        email,
        password,
        role: 'FACULTY',
        department,
        institution_id,
      });
      broadcastDatabaseUpdate({ table: 'users', id: created.id, data: created, action: 'save' });
      broadcastDatabaseUpdate({ table: 'faculty', id: created.id, data: created, action: 'save' });
      return sendSuccess(res, created, 'Faculty member created.', 201);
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

  static async updateFaculty(req, res, next) {
    try {
      const safeFaculty = await UserService.updateUser({
        userId: req.params.id,
        updates: { ...(req.body || {}), role: 'FACULTY' },
        actor: req.user,
        requireStudentRole: false,
      });
      broadcastDatabaseUpdate({ table: 'users', id: req.params.id, data: safeFaculty, action: 'save' });
      broadcastDatabaseUpdate({ table: 'faculty', id: req.params.id, data: safeFaculty, action: 'save' });
      return sendSuccess(res, safeFaculty, 'Faculty updated.');
    } catch (err) {
      if (err.statusCode && err.errorCode) {
        return sendError(res, err.message, err.statusCode, err.errorCode, req.requestId);
      }
      next(err);
    }
  }

  static async deleteFaculty(req, res, next) {
    const requestId = req.requestId || `REQ-${Date.now().toString(36)}`;
    try {
      const facultyId = req.params.id;
      if (!facultyId || typeof facultyId !== 'string' || !facultyId.trim()) {
        return sendError(res, 'Faculty ID is required.', 400, 'MISSING_ID', requestId);
      }

      if (!memoryStore.deletedUserIds) {
        memoryStore.deletedUserIds = new Set();
      }
      if (memoryStore.deletedUserIds.has(facultyId)) {
        return sendSuccess(res, { id: facultyId, deleted: true, alreadyDeleted: true }, 'Faculty member already deleted.');
      }

      const index = memoryStore.users.findIndex((u) => u.id === facultyId && u.role === 'FACULTY');
      if (index === -1) {
        return sendError(res, 'Faculty member not found.', 404, 'NOT_FOUND', requestId);
      }

      memoryStore.users.splice(index, 1);
      memoryStore.deletedUserIds.add(facultyId);

      if (isSupabaseConfigured && supabase) {
        try {
          await supabase.from('users').delete().eq('id', facultyId);
          await supabase.from('profiles').delete().eq('id', facultyId);
        } catch {}
        if (supabase.auth?.admin?.deleteUser) {
          try { await supabase.auth.admin.deleteUser(facultyId); } catch {}
        }
      }

      // Cascade remove faculty from classes
      if (Array.isArray(memoryStore.classes)) {
        for (const cls of memoryStore.classes) {
          let modified = false;
          if (Array.isArray(cls.staffIds) && cls.staffIds.includes(facultyId)) {
            cls.staffIds = cls.staffIds.filter((id) => id !== facultyId);
            modified = true;
          }
          if (Array.isArray(cls.facultyIds) && cls.facultyIds.includes(facultyId)) {
            cls.facultyIds = cls.facultyIds.filter((id) => id !== facultyId);
            modified = true;
          }
          if (modified && isSupabaseConfigured && supabase) {
            try {
              await persistRecordToSupabase('classes', UserService.buildClassPersistenceRow(cls), { onConflict: 'id' });
            } catch {}
          }
        }
      }
      savePersistentStore();

      const { broadcastDatabaseUpdate } = await import('../websocket/testSocket.js');
      broadcastDatabaseUpdate({ table: 'users', id: facultyId, action: 'delete' });
      broadcastDatabaseUpdate({ table: 'faculty', id: facultyId, action: 'delete' });

      return sendSuccess(res, { id: facultyId, deleted: true }, 'Faculty member deleted.');
    } catch (err) {
      if (typeof next === 'function') {
        return next(err);
      }
      return sendError(res, err.message, err.statusCode || 500, err.errorCode || 'INTERNAL_ERROR', requestId);
    }
  }
}
