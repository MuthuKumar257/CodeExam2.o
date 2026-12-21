import { UserService } from '../services/userService.js';
import { sendSuccess, sendPaginated, sendError } from '../utils/response.js';
import { broadcastDatabaseUpdate } from '../websocket/testSocket.js';

export class StudentController {
  static async getStudents(req, res, next) {
    try {
      const { page = 1, limit = 50, department } = req.query;
      const viewerRole = String(req.user?.role || '').trim().toUpperCase();
      // Students may only view their own personal record, never peer rosters.
      if (viewerRole === 'STUDENT' || viewerRole === 'CANDIDATE') {
        const self = req.user?.id ? await UserService.findUserById(req.user.id) : null;
        if (!self || UserService.isDeletedStudent(self)) {
          return sendPaginated(res, [], { page: 1, limit: Number(limit), total: 0, hasMore: false }, 'Students retrieved successfully.');
        }
        const { password: _, rawPassword: __, tempPassword: ___, ...safeSelf } = self;
        return sendPaginated(res, [safeSelf], { page: 1, limit: Number(limit), total: 1, hasMore: false }, 'Students retrieved successfully.');
      }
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
      const viewerRole = String(req.user?.role || '').trim().toUpperCase();
      if ((viewerRole === 'STUDENT' || viewerRole === 'CANDIDATE') && String(req.user?.id) !== String(req.params.id)) {
        return sendError(res, 'You do not have permission to view another student record.', 403, 'FORBIDDEN', req.requestId);
      }
      const student = await UserService.findUserById(req.params.id);
      if (!student || !UserService.isStudentRecord(student) || UserService.isDeletedStudent(student)) {
        return sendError(res, 'Student not found.', 404, 'NOT_FOUND');
      }
      const { password: _, rawPassword: __, tempPassword: ___, ...safeStudent } = student;
      return sendSuccess(res, safeStudent);
    } catch (err) {
      return sendError(res, 'Unable to fetch student from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  static async createStudent(req, res, next) {
    try {
      const { email, name, password, department, institution_id, ...extra } = req.body || {};
      const rawReg = req.body?.register_number ?? req.body?.registerNumber ?? req.body?.registerNo;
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
          ...extra,
          registerNumber: reg,
          registerNo: reg,
        },
      });
      broadcastDatabaseUpdate({ table: 'users', id: created.id, data: created, action: 'save' });
      broadcastDatabaseUpdate({ table: 'students', id: created.id, data: created, action: 'save' });
      return sendSuccess(res, created, 'Student created successfully.', 201);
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
      const actorRole = String(req.user?.role || '').trim().toUpperCase();
      if (actorRole === 'FACULTY') {
        const target = await UserService.findUserById(req.params.id);
        if (!target || !UserService.isStudentRecord(target) || UserService.isDeletedStudent(target)) {
          return sendError(res, 'Student not found.', 404, 'NOT_FOUND', req.requestId);
        }
        await UserService.canActorDeleteStudent({ actor: req.user, targetUser: target });
      }
      const safeStudent = await UserService.updateUser({
        userId: req.params.id,
        updates: req.body || {},
        actor: req.user,
        requireStudentRole: true,
      });
      broadcastDatabaseUpdate({ table: 'users', id: req.params.id, data: safeStudent, action: 'save' });
      broadcastDatabaseUpdate({ table: 'students', id: req.params.id, data: safeStudent, action: 'save' });
      return sendSuccess(res, safeStudent, 'Student updated successfully.');
    } catch (err) {
      if (err.statusCode && err.errorCode) {
        return sendError(res, err.message, err.statusCode, err.errorCode, req.requestId);
      }
      next(err);
    }
  }

  static async deleteStudent(req, res, next) {
    const requestId = req.requestId || `REQ-${Date.now().toString(36)}`;
    try {
      const result = await UserService.deleteStudentAccount({
        studentId: req.params.id,
        actor: req.user,
        requireStudentRole: true,
        requestId,
      });
      const msg = result.alreadyDeleted ? 'Student already deleted.' : 'Student deleted.';
      return sendSuccess(res, result, msg);
    } catch (err) {
      if (err.statusCode && err.errorCode) {
        return sendError(res, err.message, err.statusCode, err.errorCode, requestId);
      }
      if (typeof next === 'function') {
        return next(err);
      }
      return sendError(res, err.message || 'Unable to delete student.', 500, 'INTERNAL_ERROR', requestId);
    }
  }
}
