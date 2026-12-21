import { memoryStore } from '../services/supabaseService.js';
import { SessionService } from '../services/sessionService.js';
import { isNonSessionRecord } from '../scripts/audit-corrupted-sessions.js';
import { matchesStudentIdentity } from '../services/resultPrivacyService.js';
import { isStudentUser } from '../middleware/authMiddleware.js';
import { normalizeDifficulty, getAssessmentAllocationConfig } from '../services/allocationService.js';
import { getAuthoritativeQuestionMaxMarks, roundMarks } from '../services/scoringService.js';
import { sendSuccess, sendError } from '../utils/response.js';

function buildAllocationDetailsForSession(session, test = null) {
  const allocatedIds = Array.isArray(session.allocated_question_ids) && session.allocated_question_ids.length > 0
    ? session.allocated_question_ids
    : Array.isArray(session.questionOrder) && session.questionOrder.length > 0
    ? session.questionOrder
    : [];

  const qMap = new Map((memoryStore.questions || []).map((q) => [String(q.id), q]));
  const allocatedQuestions = allocatedIds
    .map((qId) => {
      const q = qMap.get(String(qId));
      const tcs = (memoryStore.testcases || []).filter((tc) => String(tc.question_id) === String(qId));
      const difficulty = normalizeDifficulty(q?.difficulty, { fallback: 'EASY' });
      const marks = getAuthoritativeQuestionMaxMarks(q, tcs, test);
      return {
        id: String(qId),
        title: q?.title || `Question ${qId}`,
        difficulty,
        marks,
      };
    });

  const easyCount = Number(
    session.allocated_easy_count ??
    session.allocatedEasyCount ??
    allocatedQuestions.filter((q) => q.difficulty === 'EASY').length
  );
  const mediumCount = Number(
    session.allocated_medium_count ??
    session.allocatedMediumCount ??
    allocatedQuestions.filter((q) => q.difficulty === 'MEDIUM').length
  );
  const hardCount = Number(
    session.allocated_hard_count ??
    session.allocatedHardCount ??
    allocatedQuestions.filter((q) => q.difficulty === 'HARD').length
  );

  const studentUser = (memoryStore.users || []).find(
    (u) =>
      u.id === (session.student_id || session.candidateId) ||
      (session.student_email && (u.email || '').toLowerCase() === String(session.student_email).toLowerCase())
  );
  const registerNumber =
    session.candidateRegisterNo ||
    session.candidate_register_no ||
    studentUser?.register_number ||
    studentUser?.registerNumber ||
    studentUser?.registerNo ||
    '';

  return {
    studentId: session.student_id || session.candidateId,
    studentName: session.student_name || session.candidateName || studentUser?.name || 'Student',
    registerNumber,
    studentEmail: session.student_email || session.candidateEmail || studentUser?.email || '',
    attemptNumber: Number(session.attempt_number || session.attemptNumber || 1),
    allocationStatus:
      session.allocation_status ||
      session.allocationStatus ||
      (allocatedQuestions.length > 0 ? 'ALLOCATED' : 'PENDING'),
    allocatedAt: session.allocated_at || session.allocatedAt || session.started_at || null,
    easyCount,
    mediumCount,
    hardCount,
    totalAllocated: allocatedQuestions.length,
    totalMarks: roundMarks(
      Number(session.total_marks || session.totalPoints || allocatedQuestions.reduce((acc, q) => acc + Number(q.marks || 0), 0))
    ),
    allocatedQuestionIds: allocatedIds.map(String),
    allocatedQuestions,
  };
}

export class MonitoringController {
  static async getAssessmentMonitoring(req, res, next) {
    try {
      const assessmentId = req.params.assessmentId;
      const test = memoryStore.tests.find((t) => t.id === assessmentId);
      const students = memoryStore.sessions
        .filter((session) => !isNonSessionRecord(session).invalid && (session.test_id || session.assessmentId) === assessmentId)
        .map((session) => {
          const allocDetails = buildAllocationDetailsForSession(session, test);
          return {
            sessionId: session.id,
            attemptId: session.id,
            assessmentId,
            studentId: allocDetails.studentId,
            studentName: allocDetails.studentName,
            registerNumber: allocDetails.registerNumber,
            studentEmail: allocDetails.studentEmail,
            attemptNumber: allocDetails.attemptNumber,
            status: session.status,
            streamStatus: session.status === 'ACTIVE' ? 'LIVE' : 'OFFLINE',
            screenActive: session.status === 'ACTIVE',
            cameraActive: session.status === 'ACTIVE',
            connectionStatus: session.connection_status || 'disconnected',
            warningsCount: session.warnings_count || 0,
            timeSpentSeconds: Math.max(0, Math.floor((Date.now() - new Date(session.started_at).getTime()) / 1000)),
            allocationStatus: allocDetails.allocationStatus,
            easyCount: allocDetails.easyCount,
            mediumCount: allocDetails.mediumCount,
            hardCount: allocDetails.hardCount,
            totalAllocated: allocDetails.totalAllocated,
            totalMarks: allocDetails.totalMarks,
            allocatedQuestionIds: allocDetails.allocatedQuestionIds,
            allocatedQuestions: allocDetails.allocatedQuestions,
          };
        });
      return sendSuccess(res, { students });
    } catch (err) {
      next(err);
    }
  }

  static async getAssessmentAllocations(req, res, next) {
    try {
      const assessmentId = req.params.assessmentId;
      const test = memoryStore.tests.find((t) => t.id === assessmentId && !t.is_deleted);
      if (!test) {
        return sendError(res, 'Assessment not found.', 404, 'TEST_NOT_FOUND');
      }

      const config = getAssessmentAllocationConfig(test);
      const matchingSessions = memoryStore.sessions.filter(
        (s) => !isNonSessionRecord(s).invalid && (s.test_id || s.assessmentId) === assessmentId
      );

      const allocRows = matchingSessions.map((sess) => {
        const details = buildAllocationDetailsForSession(sess, test);
        return {
          sessionId: sess.id,
          assessmentId,
          assessmentTitle: test.title || sess.test_title || 'Assessment',
          sessionStatus: sess.status || sess.state || 'ACTIVE',
          score: Number(sess.score || 0),
          ...details,
        };
      });

      // Also include any standalone allocations without an active session record in memoryStore.sessions
      const coveredKeys = new Set(allocRows.map((r) => `${r.studentId}:${r.attemptNumber}`));
      for (const alloc of memoryStore.allocations || []) {
        if (String(alloc.assessment_id) !== String(assessmentId)) continue;
        const key = `${alloc.student_id}:${alloc.attempt_number || 1}`;
        if (coveredKeys.has(key)) continue;
        const details = buildAllocationDetailsForSession(
          {
            ...alloc,
            student_id: alloc.student_id,
            student_email: alloc.student_email,
            allocated_question_ids: alloc.allocated_question_ids,
            allocated_easy_count: alloc.easy_count,
            allocated_medium_count: alloc.medium_count,
            allocated_hard_count: alloc.hard_count,
            total_marks: alloc.total_marks,
          },
          test
        );
        allocRows.push({
          sessionId: alloc.session_id || null,
          assessmentId,
          assessmentTitle: test.title || 'Assessment',
          sessionStatus: 'ALLOCATED',
          score: 0,
          ...details,
        });
      }

      return sendSuccess(res, {
        assessmentId,
        assessmentTitle: test.title || 'Assessment',
        config,
        allocations: allocRows,
      });
    } catch (err) {
      next(err);
    }
  }

  static async updateMonitoringStatus(req, res, next) {
    try {
      const session = memoryStore.sessions.find((item) => !isNonSessionRecord(item).invalid && item.id === req.params.sessionId);
      if (!session) return sendError(res, 'Session not found.', 404, 'NOT_FOUND');
      if (req.user && isStudentUser(req.user) && !matchesStudentIdentity(session, req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }

      const canonical = SessionService.getCanonicalAttemptStatus(session);
      const isFinalized = canonical === 'completed' || canonical === 'expired' || canonical === 'cancelled';

      const { status, state, streamStatus, screenActive, cameraActive, isLive, isActive, connectionStatus, endedAt, event } = req.body || {};
      if (!isFinalized) {
        if (status && !['ENDED', 'CLOSED'].includes(String(status).toUpperCase())) {
          session.status = status;
        }
        if (state && !['ENDED', 'CLOSED'].includes(String(state).toUpperCase())) {
          session.state = state;
        }
        if (connectionStatus) {
          session.connection_status = String(connectionStatus).toLowerCase();
          session.connectionStatus = connectionStatus;
        }
        if (isLive !== undefined) session.isLive = Boolean(isLive);
        if (isActive !== undefined) session.isActive = Boolean(isActive);
      } else {
        session.isLive = false;
        session.isActive = false;
        session.connection_status = 'disconnected';
        session.connectionStatus = 'DISCONNECTED';
      }
      if (endedAt) session.endedAt = endedAt;
      if (streamStatus) session.stream_status = streamStatus;
      if (screenActive !== undefined) session.screen_active = Boolean(screenActive);
      if (cameraActive !== undefined) session.camera_active = Boolean(cameraActive);
      if (event) session.last_monitoring_event = { ...event, timestamp: new Date().toISOString() };
      session.updated_at = new Date().toISOString();
      return sendSuccess(res, { session });
    } catch (err) {
      next(err);
    }
  }

  static async getActiveMonitoring(req, res, next) {
    try {
      // ONLY live IN_PROGRESS sessions appear in live monitoring (never completed, exited, paused, or corrupted rows)
      const activeSessions = memoryStore.sessions
        .filter((s) => {
          if (isNonSessionRecord(s).invalid) return false;
          const test = memoryStore.tests.find((t) => String(t.id) === String(s.test_id || s.assessmentId));
          if (SessionService.getCanonicalAttemptStatus(s, test) !== 'in_progress') return false;
          if (s.isPaused === true || String(s.status || '').toUpperCase() === 'PAUSED') return false;
          if (s.isLive === false || s.isActive === false) return false;
          if (String(s.connection_status || s.connectionStatus || '').toUpperCase() === 'DISCONNECTED') return false;
          return true;
        })
        .map((s) => {
          const test = memoryStore.tests.find((t) => t.id === s.test_id);
          return {
            ...s,
            test_title: test?.title || s.test_title,
          };
        });

      return sendSuccess(res, activeSessions);
    } catch (err) {
      next(err);
    }
  }

  static async getSessionMonitoringDetails(req, res, next) {
    try {
      const sessionId = req.params.sessionId;
      const session = memoryStore.sessions.find((s) => s.id === sessionId);

      if (!session) {
        return sendError(res, 'Session not found.', 404, 'NOT_FOUND');
      }

      // If no longer ACTIVE, return notice
      const isStillActive = session.status === 'ACTIVE';
      const submissions = memoryStore.submissions.filter((sub) => sub.session_id === sessionId);

      return sendSuccess(res, {
        session,
        is_active: isStillActive,
        submissions_count: submissions.length,
        submissions,
      });
    } catch (err) {
      next(err);
    }
  }
}
