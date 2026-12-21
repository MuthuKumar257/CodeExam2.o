import { TestService } from '../services/testService.js';
import { SessionService } from '../services/sessionService.js';
import { validateAssessmentAllocationConfig } from '../services/allocationService.js';
import {
  getAssessmentAggregateStatistics,
  isAssessmentResultsPublished,
  getStudentAssessmentResult,
  redactUnpublishedSessionForStudent,
} from '../services/resultPrivacyService.js';
import { memoryStore } from '../services/supabaseService.js';
import { isStudentUser } from '../middleware/authMiddleware.js';
import { sendSuccess, sendPaginated, sendError } from '../utils/response.js';

export class TestController {
  static async getTests(req, res, next) {
    try {
      const { facultyId, status, page = 1, limit = 50 } = req.query;
      const role = req.user?.role || 'STUDENT';
      const result = await TestService.listTests({ facultyId, status, page, limit });
      const sanitized = (result.data || []).map((t) => TestService.sanitizeTestForRole(t, role, req.user));
      return sendPaginated(res, sanitized, result.pagination, 'Tests retrieved successfully.');
    } catch (err) {
      return sendError(res, 'Unable to fetch data from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  static async getTestById(req, res, next) {
    try {
      const role = req.user?.role || 'STUDENT';
      const test = await TestService.getTestById(req.params.id, role, req.user);
      if (!test) {
        return sendError(res, 'Test not found.', 404, 'TEST_NOT_FOUND');
      }
      return sendSuccess(res, TestService.sanitizeTestForRole(test, role, req.user));
    } catch (err) {
      next(err);
    }
  }

  static async validateAllocation(req, res, next) {
    try {
      const result = validateAssessmentAllocationConfig(req.body || {}, memoryStore.questions);
      return sendSuccess(res, result, 'Assessment difficulty pool validated successfully.');
    } catch (err) {
      if (err?.statusCode) {
        return sendError(res, err.message, err.statusCode, err.errorCode || 'INVALID_ALLOCATION', req.requestId);
      }
      next(err);
    }
  }

  static async createTest(req, res, next) {
    try {
      const facultyId = req.user?.id || req.body.faculty_id || 'usr-faculty-01';
      const facultyName = req.user?.name || req.body.faculty_name || 'Faculty Member';
      const newTest = await TestService.createTest(req.body, facultyId, facultyName);
      return sendSuccess(res, newTest, 'Test created successfully.', 201);
    } catch (err) {
      if (err?.statusCode) {
        return sendError(res, err.message, err.statusCode, err.errorCode || 'BAD_REQUEST', req.requestId);
      }
      next(err);
    }
  }

  static async updateTest(req, res, next) {
    try {
      const updated = await TestService.updateTest(req.params.id, req.body);
      if (!updated) {
        return sendError(res, 'Test not found.', 404, 'TEST_NOT_FOUND');
      }
      return sendSuccess(res, updated, 'Test updated successfully.');
    } catch (err) {
      if (err?.statusCode) {
        return sendError(res, err.message, err.statusCode, err.errorCode || 'BAD_REQUEST', req.requestId);
      }
      next(err);
    }
  }

  static async deleteTest(req, res, next) {
    try {
      const success = await TestService.deleteTest(req.params.id);
      if (!success) {
        return sendError(res, 'Test not found.', 404, 'TEST_NOT_FOUND');
      }

      const { broadcastDatabaseUpdate } = await import('../websocket/testSocket.js');
      broadcastDatabaseUpdate({ table: 'assessments', id: req.params.id, action: 'delete' });
      broadcastDatabaseUpdate({ table: 'tests', id: req.params.id, action: 'delete' });

      return sendSuccess(res, { id: req.params.id, deleted: true }, 'Test deleted successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async startTest(req, res, next) {
    try {
      const testId = req.params.id;
      const requestedStudentId = req.body.student_id || req.body.studentId || req.body.candidateId;
      if (req.user && isStudentUser(req.user)) {
        if (requestedStudentId && requestedStudentId !== req.user.id && requestedStudentId !== req.user.email) {
          return sendError(res, 'Access denied. You cannot start an assessment for another student.', 403, 'FORBIDDEN', req.requestId);
        }
      }

      const studentId = (req.user && isStudentUser(req.user))
        ? req.user.id
        : (req.user?.id || requestedStudentId);
      const studentName =
        req.user?.name ||
        req.body.student_name ||
        req.body.studentName ||
        req.body.candidateName ||
        'Student';

      const studentEmail =
        req.user?.email ||
        req.body.student_email ||
        req.body.studentEmail ||
        req.body.candidateEmail ||
        req.body.candidate_email ||
        null;

      if (!studentId) {
        return sendError(res, 'Student ID is required.', 400, 'MISSING_STUDENT_ID');
      }

      const result = await SessionService.startOrRestoreSession(testId, studentId, studentName, null, studentEmail);
      return sendSuccess(
        res,
        result,
        result.isRestored ? 'Session restored.' : 'Test session started.',
        result.isRestored ? 200 : 201
      );
    } catch (err) {
      if (err.statusCode && err.errorCode) {
        return sendError(res, err.message, err.statusCode, err.errorCode, req.requestId);
      }
      next(err);
    }
  }

  static async submitTest(req, res, next) {
    try {
      const sessionId = req.body.session_id || req.body.sessionId;
      if (!sessionId) {
        return sendError(res, 'Session ID is required to submit test.', 400, 'MISSING_SESSION_ID');
      }
      if (!SessionService.isValidSessionId(sessionId)) {
        return sendError(res, 'Invalid assessment session ID.', 400, 'INVALID_SESSION_ID', req.requestId);
      }

      const existing = await SessionService.getSessionById(sessionId);
      if (!existing) {
        return sendError(res, 'Session not found.', 404, 'SESSION_NOT_FOUND');
      }
      if (String(existing.test_id || existing.assessmentId || '') !== String(req.params.id)) {
        return sendError(res, 'Session does not belong to this assessment.', 409, 'INVALID_ATTEMPT');
      }
      if (isStudentUser(req.user)) {
        const ownerIds = [existing.student_id, existing.candidateId, existing.studentId].filter(Boolean).map(String);
        const ownerEmails = [existing.student_email, existing.candidateEmail].filter(Boolean).map((value) => String(value).toLowerCase());
        const userIds = [req.user.id, req.user.supabase_uid, req.user.auth_user_id].filter(Boolean).map(String);
        const ownsSession =
          ownerIds.some((ownerId) => userIds.includes(ownerId)) ||
          ownerEmails.includes(String(req.user.email || '').toLowerCase()) ||
          ownerIds.some((ownerId) => ownerId.toLowerCase() === String(req.user.email || '').toLowerCase());
        if (!ownsSession) {
          return sendError(res, 'Access denied. You can only submit your own assessment.', 403, 'FORBIDDEN', req.requestId);
        }
      }

      const session = await SessionService.submitSession(sessionId, req.body);
      if (!session) {
        return sendError(res, 'Session not found.', 404, 'SESSION_NOT_FOUND');
      }
      if (session.attempt_status === 'AUTO_SUBMITTED' && session.canonical_status === 'expired') {
        return sendError(res, 'Attempt expired before the submission was accepted.', 409, 'ATTEMPT_EXPIRED');
      }
      return sendSuccess(
        res,
        isStudentUser(req.user) ? redactUnpublishedSessionForStudent(session) : session,
        'Test submitted successfully.'
      );
    } catch (err) {
      next(err);
    }
  }

  static async getAttempt(req, res, next) {
    try {
      const requestedStudentId = req.query.studentId || req.query.student_id;
      if (
        isStudentUser(req.user) &&
        requestedStudentId &&
        ![req.user.id, req.user.email, req.user.supabase_uid].filter(Boolean).map(String).includes(String(requestedStudentId))
      ) {
        return sendError(res, 'Access denied. You can only access your own attempt.', 403, 'FORBIDDEN', req.requestId);
      }
      const studentId = isStudentUser(req.user)
        ? req.user.id
        : (requestedStudentId || req.user.id);
      const attempt = await SessionService.getAttempt(req.params.id, studentId);
      if (attempt) {
        return sendSuccess(
          res,
          isStudentUser(req.user) ? redactUnpublishedSessionForStudent(attempt) : attempt
        );
      }
      const test = memoryStore.tests.find((t) => String(t.id) === String(req.params.id)) || null;
      const canonical = SessionService.getCanonicalAttemptStatus(null, test);
      return sendSuccess(res, {
        status: canonical.toUpperCase(),
        canonical_status: canonical,
        server_time: SessionService.getServerTime().toISOString(),
      });
    } catch (err) { next(err); }
  }

  static async heartbeat(req, res, next) {
    try {
      const sessionId = req.body.session_id || req.body.sessionId;
      if (!sessionId) return sendError(res, 'Session ID is required.', 400, 'MISSING_SESSION_ID');
      if (!SessionService.isValidSessionId(sessionId)) {
        return sendError(res, 'Invalid assessment session ID.', 400, 'INVALID_SESSION_ID', req.requestId);
      }
      const session = await SessionService.getSessionById(sessionId);
      if (!session || String(session.test_id || session.assessmentId || '') !== String(req.params.id)) {
        return sendError(res, 'Session not found.', 404, 'SESSION_NOT_FOUND');
      }
      if (isStudentUser(req.user)) {
        const ownerIds = [session.student_id, session.candidateId, session.studentId].filter(Boolean).map(String);
        const ownerEmails = [session.student_email, session.candidateEmail].filter(Boolean).map((value) => String(value).toLowerCase());
        const userIds = [req.user.id, req.user.supabase_uid, req.user.auth_user_id].filter(Boolean).map(String);
        const ownsSession =
          ownerIds.some((ownerId) => userIds.includes(ownerId)) ||
          ownerEmails.includes(String(req.user.email || '').toLowerCase()) ||
          ownerIds.some((ownerId) => ownerId.toLowerCase() === String(req.user.email || '').toLowerCase());
        if (!ownsSession) {
          return sendError(res, 'Access denied. You can only update your own assessment session.', 403, 'FORBIDDEN', req.requestId);
        }
      } else if (!['ADMIN', 'FACULTY'].includes(String(req.user.role || '').toUpperCase())) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      const result = await SessionService.recordHeartbeat(sessionId);
      return result
        ? sendSuccess(res, isStudentUser(req.user) ? redactUnpublishedSessionForStudent(result) : result)
        : sendError(res, 'Session not found.', 404, 'SESSION_NOT_FOUND');
    } catch (err) { next(err); }
  }

  static async autoSubmit(req, res, next) {
    try {
      const sessionId = req.body.session_id || req.body.sessionId;
      if (!sessionId) return sendError(res, 'Session ID is required.', 400, 'MISSING_SESSION_ID');
      if (!SessionService.isValidSessionId(sessionId)) {
        return sendError(res, 'Invalid assessment session ID.', 400, 'INVALID_SESSION_ID', req.requestId);
      }
      const session = await SessionService.getSessionById(sessionId);
      if (!session || String(session.test_id || session.assessmentId || '') !== String(req.params.id)) {
        return sendError(res, 'Session not found.', 404, 'SESSION_NOT_FOUND');
      }
      if (isStudentUser(req.user)) {
        const ownerIds = [session.student_id, session.candidateId, session.studentId].filter(Boolean).map(String);
        const ownerEmails = [session.student_email, session.candidateEmail].filter(Boolean).map((value) => String(value).toLowerCase());
        const userIds = [req.user.id, req.user.supabase_uid, req.user.auth_user_id].filter(Boolean).map(String);
        const ownsSession =
          ownerIds.some((ownerId) => userIds.includes(ownerId)) ||
          ownerEmails.includes(String(req.user.email || '').toLowerCase()) ||
          ownerIds.some((ownerId) => ownerId.toLowerCase() === String(req.user.email || '').toLowerCase());
        if (!ownsSession) {
          return sendError(res, 'Access denied. You can only auto-submit your own assessment.', 403, 'FORBIDDEN', req.requestId);
        }
      } else if (!['ADMIN', 'FACULTY'].includes(String(req.user.role || '').toUpperCase())) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      const result = await SessionService.autoSubmitSession(sessionId, SessionService.getServerTime(), req.body);
      return result
        ? sendSuccess(res, isStudentUser(req.user) ? redactUnpublishedSessionForStudent(result) : result)
        : sendError(res, 'Session not found.', 404, 'SESSION_NOT_FOUND');
    } catch (err) { next(err); }
  }

  static async serverTime(req, res) {
    return sendSuccess(res, { serverTime: SessionService.getServerTime().toISOString() });
  }

  static async terminateTest(req, res, next) {
    try {
      const sessionId = req.body.session_id || req.body.sessionId;
      const reason = req.body.reason || 'Terminated by proctor/administrator';
      if (!sessionId) {
        return sendError(res, 'Session ID is required.', 400, 'MISSING_SESSION_ID');
      }
      if (!SessionService.isValidSessionId(sessionId)) {
        return sendError(res, 'Invalid assessment session ID.', 400, 'INVALID_SESSION_ID', req.requestId);
      }
      const session = await SessionService.terminateSession(sessionId, reason);
      if (!session) {
        return sendError(res, 'Session not found.', 404, 'SESSION_NOT_FOUND');
      }
      return sendSuccess(res, session, 'Test session terminated.');
    } catch (err) {
      next(err);
    }
  }

  static async publishResults(req, res, next) {
    try {
      const visibility =
        req.body?.resultsPublished ??
        req.body?.results_published ??
        req.body?.showResultsToStudents ??
        req.body?.published;
      if (typeof visibility !== 'boolean') {
        return sendError(res, 'A boolean result visibility value is required.', 400, 'INVALID_RESULT_VISIBILITY', req.requestId);
      }
      const published = visibility;
      const updated = await TestService.updateTest(req.params.id, {
        resultsPublished: published,
        results_published: published,
        showResultsToStudents: published,
      });
      if (!updated) {
        return sendError(res, 'Assessment not found.', 404, 'TEST_NOT_FOUND');
      }

      try {
        const { broadcastDatabaseUpdate } = await import('../websocket/testSocket.js');
        broadcastDatabaseUpdate({ table: 'assessments', id: req.params.id, data: updated, action: 'save' });
        broadcastDatabaseUpdate({ table: 'tests', id: req.params.id, data: updated, action: 'save' });
      } catch {}

      return sendSuccess(
        res,
        updated,
        published ? 'Assessment results published to students.' : 'Assessment results unpublished.'
      );
    } catch (err) {
      next(err);
    }
  }

  static async getMyResult(req, res, next) {
    try {
      if (!req.user) {
        return sendError(res, 'Authentication required.', 401, 'UNAUTHORIZED', req.requestId);
      }
      const isStudent = isStudentUser(req.user);
      const requestedStudentId = req.query.studentId || req.query.student_id;

      if (isStudent && requestedStudentId && String(requestedStudentId) !== String(req.user.id) && String(requestedStudentId) !== String(req.user.email)) {
        return sendError(res, 'Access denied. You can only view your own assessment result.', 403, 'FORBIDDEN', req.requestId);
      }
      if (
        !isStudent &&
        requestedStudentId &&
        !['ADMIN', 'FACULTY'].includes(String(req.user.role || '').toUpperCase())
      ) {
        return sendError(res, 'Access denied. Only administrators and faculty may view another student result.', 403, 'FORBIDDEN', req.requestId);
      }

      let targetUser = req.user;
      if (!isStudent && requestedStudentId) {
        const found = memoryStore.users.find((u) => String(u.id) === String(requestedStudentId) || String(u.email).toLowerCase() === String(requestedStudentId).toLowerCase());
        targetUser = found || { id: String(requestedStudentId) };
      }

      const result = getStudentAssessmentResult({
        assessmentId: req.params.id,
        studentUser: targetUser,
      });
      if (!result) {
        return sendError(res, 'Assessment not found.', 404, 'TEST_NOT_FOUND', req.requestId);
      }
      return sendSuccess(res, result);
    } catch (err) {
      next(err);
    }
  }

  static async getAssessmentStatistics(req, res, next) {
    try {
      if (!req.user) {
        return sendError(res, 'Authentication required.', 401, 'UNAUTHORIZED', req.requestId);
      }
      const assessment = memoryStore.tests.find(
        (test) => String(test.id) === String(req.params.id) && !test.is_deleted && test.status !== 'DELETED'
      );
      if (!assessment) {
        return sendError(res, 'Assessment not found.', 404, 'TEST_NOT_FOUND', req.requestId);
      }
      if (!isAssessmentResultsPublished(assessment)) {
        return sendError(
          res,
          'Results not yet published',
          403,
          'RESULTS_NOT_PUBLISHED',
          req.requestId
        );
      }
      const stats = getAssessmentAggregateStatistics(req.params.id);
      if (!stats) {
        return sendError(res, 'Assessment not found.', 404, 'TEST_NOT_FOUND', req.requestId);
      }
      // Return strictly ONLY the three aggregate statistics without identifying metadata
      return sendSuccess(res, {
        lowestScore: stats.lowestScore,
        averageScore: stats.averageScore,
        highestScore: stats.highestScore,
      });
    } catch (err) {
      next(err);
    }
  }
}
