import { SessionService } from '../services/sessionService.js';
import { isNonSessionRecord } from '../scripts/audit-corrupted-sessions.js';
import { redactUnpublishedSessionForStudent } from '../services/resultPrivacyService.js';
import { memoryStore } from '../services/supabaseService.js';
import { isStudentUser } from '../middleware/authMiddleware.js';
import { sendSuccess, sendPaginated, sendError } from '../utils/response.js';
import { logger } from '../utils/logger.js';

function isPrivilegedViewer(user) {
  return ['ADMIN', 'FACULTY'].includes(String(user?.role || '').toUpperCase());
}

export class SessionController {
  static async getAllSessions(req, res, next) {
    try {
      const { test_id, testId, student_id, studentId, status, page = 1, limit = 50 } = req.query;
      const targetTest = test_id || testId;
      const requestedStudent = student_id || studentId;
      const isStudent = isStudentUser(req.user);
      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }

      let targetStudent = requestedStudent;
      if (isStudent) {
        if (requestedStudent && requestedStudent !== req.user.id && requestedStudent !== req.user.email) {
          return sendError(res, 'Access denied. You can only access your own sessions.', 403, 'FORBIDDEN', req.requestId);
        }
        targetStudent = req.user.id;
      }

      if (targetStudent) {
        await SessionService.getStudentSessions(targetStudent);
      }

      const p = Math.max(1, Number(page));
      const l = Math.max(1, Number(limit));

      let sessions = memoryStore.sessions
        .filter((s) => SessionService.isValidSessionId(s?.id) && !isNonSessionRecord(s).invalid)
        .map((s) => SessionService.normalizeSessionRecord(s));
      if (targetTest) {
        sessions = sessions.filter((s) => String(s.test_id || s.assessmentId) === String(targetTest));
      }
      if (targetStudent) {
        sessions = sessions.filter((s) => {
          const ownerId = String(s.student_id || s.candidateId || '').trim();
          if (ownerId) return ownerId === String(targetStudent);
          return Boolean(
            req.user?.email &&
            String(s.student_email || s.candidateEmail || '').toLowerCase() === String(req.user.email).toLowerCase()
          );
        });
      }
      if (status) {
        const upperFilter = status.toUpperCase();
        sessions = sessions.filter((s) => String(s.status || '').toUpperCase() === upperFilter || String(s.canonical_status || '').toUpperCase() === upperFilter);
      }

      const total = sessions.length;
      const paginated = sessions
        .slice((p - 1) * l, (p - 1) * l + l)
        .map((s) => (isStudent ? redactUnpublishedSessionForStudent(s) : s));
      return sendPaginated(res, paginated, { page: p, limit: l, total, hasMore: p * l < total }, 'Sessions retrieved successfully.');
    } catch (err) {
      return sendError(res, 'Unable to fetch data from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  static async createOrRestoreSession(req, res, next) {
    try {
      const { test_id, testId, student_id, studentId, student_name, studentName, student_email, studentEmail, candidateEmail } = req.body;
      const targetTestId = test_id || testId;
      const requestedStudentId = student_id || studentId;
      const isStudent = isStudentUser(req.user);
      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }

      let targetStudentId = requestedStudentId || req.user?.id;
      let targetName = student_name || studentName || req.user?.name || 'Student';
      let targetEmail = student_email || studentEmail || candidateEmail || req.user?.email || null;

      if (isStudent) {
        if (requestedStudentId && requestedStudentId !== req.user.id && requestedStudentId !== req.user.email) {
          return sendError(res, 'Access denied. You cannot start a session for another student.', 403, 'FORBIDDEN', req.requestId);
        }
        targetStudentId = req.user.id;
        targetName = req.user.name || 'Student';
        targetEmail = req.user.email || targetEmail;
      }

      if (!targetTestId || !targetStudentId) {
        return sendError(res, 'Test ID and Student ID are required.', 400, 'MISSING_FIELDS');
      }

      const result = await SessionService.startOrRestoreSession(targetTestId, targetStudentId, targetName, null, targetEmail);
      return sendSuccess(
        res,
        isStudent ? redactUnpublishedSessionForStudent(result.session) : result.session,
        result.isRestored ? 'Active session restored.' : 'New session started.',
        result.isRestored ? 200 : 201
      );
    } catch (err) {
      next(err);
    }
  }

  static async getSessionById(req, res, next) {
    try {
      if (!SessionService.isValidSessionId(req.params.id)) {
        return sendError(res, 'Invalid assessment session ID.', 400, 'INVALID_SESSION_ID', req.requestId);
      }
      const session = await SessionService.getSessionById(req.params.id);
      if (!session) {
        return sendError(res, 'Session not found.', 404, 'NOT_FOUND');
      }
      const isStudent = isStudentUser(req.user);
      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      if (isStudent) {
        const ownerId = session.student_id || session.candidateId;
        const ownerEmail = (session.student_email || session.candidateEmail || '').toLowerCase();
        const userEmail = (req.user.email || '').toLowerCase();
        const isOwner =
          ownerId === req.user.id ||
          (ownerEmail && userEmail && ownerEmail === userEmail) ||
          (ownerId && userEmail && ownerId.toLowerCase() === userEmail);
        if (!isOwner) {
          return sendError(res, 'Access denied. You can only access your own session.', 403, 'FORBIDDEN', req.requestId);
        }
        return sendSuccess(res, redactUnpublishedSessionForStudent(session));
      }
      return sendSuccess(res, session);
    } catch (err) {
      next(err);
    }
  }

  static async getStudentSessions(req, res, next) {
    try {
      const isStudent = isStudentUser(req.user);
      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      if (isStudent && req.params.studentId !== req.user.id && req.params.studentId !== req.user.email) {
        return sendError(res, 'Access denied. You can only view your own sessions.', 403, 'FORBIDDEN', req.requestId);
      }
      const sessions = await SessionService.getStudentSessions(req.params.studentId);
      return sendSuccess(res, isStudent ? sessions.map((s) => redactUnpublishedSessionForStudent(s)) : sessions);
    } catch (err) {
      next(err);
    }
  }

  static async recordHeartbeat(req, res, next) {
    try {
      if (!SessionService.isValidSessionId(req.params.id)) {
        return sendError(res, 'Invalid assessment session ID.', 400, 'INVALID_SESSION_ID', req.requestId);
      }
      const session = await SessionService.getSessionById(req.params.id);
      if (!session) {
        return sendError(res, 'Session not found.', 404, 'NOT_FOUND');
      }
      const isStudent = isStudentUser(req.user);
      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      const ownerId = session.student_id || session.candidateId;
      const ownerEmail = (session.student_email || session.candidateEmail || '').toLowerCase();
      const userEmail = (req.user.email || '').toLowerCase();
      const isOwner =
        ownerId === req.user.id ||
        (ownerEmail && userEmail && ownerEmail === userEmail) ||
        (ownerId && userEmail && ownerId.toLowerCase() === userEmail) ||
        (req.user.register_number && (session.candidateRegisterNo === req.user.register_number || session.student_id === req.user.register_number)) ||
        String(req.user.role || '').toUpperCase() === 'ADMIN';

      if (!isOwner) {
        logger.warn(`[${req.requestId || 'NO_REQUEST_ID'}] Heartbeat rejected: session_owner_mismatch.`);
        return sendError(res, 'Access denied. You can only update heartbeat for your own session.', 403, 'FORBIDDEN', req.requestId);
      }
      if (session.status?.toUpperCase() !== 'ACTIVE' || (session.attempt_status && session.attempt_status !== 'IN_PROGRESS')) {
        logger.warn(`[${req.requestId || 'NO_REQUEST_ID'}] Heartbeat rejected: session_not_active.`);
        return sendError(res, 'This assessment session is no longer active.', 409, 'SESSION_NOT_ACTIVE', req.requestId);
      }
      const result = await SessionService.recordHeartbeat(req.params.id);
      if (!result) return sendError(res, 'Session not found.', 404, 'NOT_FOUND', req.requestId);
      return sendSuccess(
        res,
        isStudent ? redactUnpublishedSessionForStudent(result) : result,
        'Heartbeat recorded.'
      );
    } catch (err) {
      next(err);
    }
  }

  static async submitSession(req, res, next) {
    try {
      if (!SessionService.isValidSessionId(req.params.id)) {
        return sendError(res, 'Invalid assessment session ID.', 400, 'INVALID_SESSION_ID', req.requestId);
      }
      const existing = await SessionService.getSessionById(req.params.id);
      if (!existing) {
        return sendError(res, 'Session not found.', 404, 'NOT_FOUND');
      }
      const isStudent = isStudentUser(req.user);
      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      if (isStudent) {
        const ownerId = existing.student_id || existing.candidateId;
        const ownerEmail = (existing.student_email || existing.candidateEmail || '').toLowerCase();
        const userEmail = (req.user.email || '').toLowerCase();
        const isOwner =
          ownerId === req.user.id ||
          (ownerEmail && userEmail && ownerEmail === userEmail) ||
          (ownerId && userEmail && ownerId.toLowerCase() === userEmail) ||
          (req.user.register_number && (existing.candidateRegisterNo === req.user.register_number || existing.student_id === req.user.register_number)) ||
          req.user.role === 'ADMIN';

        if (!isOwner) {
          return sendError(res, 'Access denied. You can only submit your own session.', 403, 'FORBIDDEN', req.requestId);
        }
      }
      const session = await SessionService.submitSession(req.params.id, req.body || {});
      return sendSuccess(
        res,
        isStudent ? redactUnpublishedSessionForStudent(session) : session,
        'Test session submitted.'
      );
    } catch (err) {
      next(err);
    }
  }

  static async terminateSession(req, res, next) {
    try {
      if (!SessionService.isValidSessionId(req.params.id)) {
        return sendError(res, 'Invalid assessment session ID.', 400, 'INVALID_SESSION_ID', req.requestId);
      }
      const existing = await SessionService.getSessionById(req.params.id);
      if (!existing) {
        return sendError(res, 'Session not found.', 404, 'NOT_FOUND');
      }
      const isStudent = isStudentUser(req.user);
      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      if (isStudent) {
        const ownerId = existing.student_id || existing.candidateId;
        const ownerEmail = existing.student_email || existing.candidateEmail;
        if (ownerId !== req.user.id && ownerEmail !== req.user.email) {
          return sendError(res, 'Access denied. You can only terminate your own session.', 403, 'FORBIDDEN', req.requestId);
        }
      }
      const reason = req.body.reason || 'Terminated by administrative supervisor';
      const session = await SessionService.terminateSession(req.params.id, reason);
      return sendSuccess(
        res,
        isStudent ? redactUnpublishedSessionForStudent(session) : session,
        'Test session terminated.'
      );
    } catch (err) {
      next(err);
    }
  }

  static async getSessionsByTest(req, res, next) {
    try {
      let sessions = await SessionService.getSessionsByTestId(req.params.testId);
      const isStudent = isStudentUser(req.user);
      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      if (isStudent) {
        sessions = sessions
          .filter((s) => s.student_id === req.user.id || s.candidateId === req.user.id)
          .map((s) => redactUnpublishedSessionForStudent(s));
      }
      return sendSuccess(res, sessions);
    } catch (err) {
      next(err);
    }
  }

  static async endSession(req, res, next) {
    try {
      if (!SessionService.isValidSessionId(req.params.id)) {
        return sendError(res, 'Invalid assessment session ID.', 400, 'INVALID_SESSION_ID', req.requestId);
      }
      const existing = await SessionService.getSessionById(req.params.id);
      if (!existing) {
        return sendError(res, 'Session not found.', 404, 'SESSION_NOT_FOUND');
      }
      const isStudent = isStudentUser(req.user);
      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      if (isStudent) {
        const ownerId = existing.student_id || existing.candidateId;
        const ownerEmail = (existing.student_email || existing.candidateEmail || '').toLowerCase();
        const userEmail = (req.user.email || '').toLowerCase();
        const isOwner =
          ownerId === req.user.id ||
          (ownerEmail && userEmail && ownerEmail === userEmail) ||
          (ownerId && userEmail && ownerId.toLowerCase() === userEmail);
        if (!isOwner) {
          return sendError(res, 'Access denied. You can only end your own session.', 403, 'FORBIDDEN', req.requestId);
        }
      }

      const explicit = req.body?.explicit === true;
      const reason = req.body?.reason || (explicit ? 'Session ended explicitly' : 'Temporary disconnect');
      if (!explicit) {
        const updated = await SessionService.updateConnectionStatus(req.params.id, 'disconnected');
        return sendSuccess(res, isStudent ? redactUnpublishedSessionForStudent(updated) : updated, 'Connection status updated.');
      }

      const canonical = SessionService.getCanonicalAttemptStatus(existing);
      if (canonical === 'completed' || canonical === 'expired') {
        const updated = await SessionService.updateConnectionStatus(req.params.id, 'disconnected');
        return sendSuccess(res, isStudent ? redactUnpublishedSessionForStudent(updated) : updated, 'Session already finalized.');
      }

      const updated = await SessionService.updateConnectionStatus(req.params.id, 'disconnected');
      if (updated) {
        updated.isLive = false;
        updated.endedAt = req.body?.endedAt || new Date().toISOString();
        updated.exit_reason = reason;
        updated.exitReason = reason;
        await SessionService.persistSessionState(updated);
      }
      return sendSuccess(res, isStudent ? redactUnpublishedSessionForStudent(updated) : updated, 'Session closed.');
    } catch (err) {
      next(err);
    }
  }
}


