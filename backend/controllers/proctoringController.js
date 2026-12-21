import { memoryStore, persistRecordToSupabase, savePersistentStore } from '../services/supabaseService.js';
import { SessionService } from '../services/sessionService.js';
import { matchesStudentIdentity } from '../services/resultPrivacyService.js';
import { isStudentUser } from '../middleware/authMiddleware.js';
import { sendError, sendSuccess } from '../utils/response.js';
import { logger } from '../utils/logger.js';
import { isNonSessionRecord } from '../scripts/audit-corrupted-sessions.js';

function isPrivilegedViewer(user) {
  return ['ADMIN', 'FACULTY'].includes(String(user?.role || '').toUpperCase());
}

export class ProctoringController {
  static async recordEvent(req, res, next) {
    try {
      const body = req.body || {};
      const sessionId = String(body.sessionId || body.session_id || body.attemptId || body.attempt_id || '').trim();
      const assessmentId = String(body.assessmentId || body.assessment_id || body.testId || body.test_id || '').trim();
      const type = String(body.type || '').trim();
      const metadata = body.metadata && typeof body.metadata === 'object' ? body.metadata : {};

      if (!sessionId || !type) {
        return sendError(res, 'sessionId and type are required for proctoring events.', 400, 'MISSING_FIELDS', req.requestId);
      }

      if (isNonSessionRecord({ id: sessionId, assessment_id: assessmentId || 'check', student_id: 'check' }).invalid && /^(evt-|res-|log-|setting-)/i.test(sessionId)) {
        return sendError(res, 'Proctoring events must reference a valid assessment session ID.', 400, 'INVALID_SESSION_ID', req.requestId);
      }

      const session = await SessionService.getSessionById(sessionId);
      if (!session) {
        return sendError(res, 'Assessment session not found.', 404, 'SESSION_NOT_FOUND', req.requestId);
      }

      if (assessmentId && String(session.test_id || session.assessmentId || '') !== assessmentId) {
        return sendError(res, 'Session does not belong to the specified assessment.', 409, 'INVALID_ATTEMPT', req.requestId);
      }

      if (isStudentUser(req.user) && !matchesStudentIdentity(session, req.user)) {
        return sendError(res, 'Access denied. You can only log proctoring events for your own session.', 403, 'FORBIDDEN', req.requestId);
      } else if (!isStudentUser(req.user) && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }

      const canonicalStatus = SessionService.getCanonicalAttemptStatus(session);
      if (canonicalStatus === 'cancelled') {
        return sendError(res, 'Cannot log proctoring events for a cancelled session.', 409, 'SESSION_CANCELLED', req.requestId);
      }

      const nowIso = new Date().toISOString();
      const resolvedAssessmentId = assessmentId || String(session.test_id || session.assessmentId || '');
      const resolvedStudentId = String(session.student_id || session.candidateId || req.user?.id || '');
      const eventId = String(body.eventId || body.id || metadata.eventId || `evt-${sessionId}-${type}-${Date.now()}`).trim();

      if (!Array.isArray(memoryStore.proctoring_events)) {
        memoryStore.proctoring_events = [];
      }

      const existing = memoryStore.proctoring_events.find((e) => String(e.id) === eventId);
      const severity = String(
        body.severity ||
        (type.includes('MALPRACTICE') || type === 'TAB_SWITCH' ? 'CRITICAL' : 'HIGH')
      ).toUpperCase();

      const eventRecord = existing
        ? {
            ...existing,
            metadata: { ...(existing.metadata || {}), ...metadata },
            updated_at: nowIso,
          }
        : {
            id: eventId,
            sessionId,
            session_id: sessionId,
            attemptId: sessionId,
            attempt_id: sessionId,
            assessmentId: resolvedAssessmentId,
            assessment_id: resolvedAssessmentId,
            candidateId: resolvedStudentId,
            student_id: resolvedStudentId,
            type,
            severity,
            reviewStatus: 'NEEDS_INVESTIGATION',
            review_status: 'NEEDS_INVESTIGATION',
            description: String(metadata.message || body.description || type),
            timestamp: String(body.timestamp || metadata.timestamp || nowIso),
            metadata,
            isProctoringEvent: true,
            created_at: nowIso,
            updated_at: nowIso,
          };

      if (!existing) {
        memoryStore.proctoring_events.push(eventRecord);
      }

      const memSession = memoryStore.sessions.find((s) => String(s.id) === sessionId);
      if (memSession) {
        if (!Array.isArray(memSession.proctoringEvents)) {
          memSession.proctoringEvents = [];
        }
        if (!memSession.proctoringEvents.some((e) => String(e.id) === eventId)) {
          memSession.proctoringEvents.push({
            id: eventRecord.id,
            sessionId,
            assessmentId: resolvedAssessmentId,
            candidateId: resolvedStudentId,
            type: eventRecord.type,
            timestamp: eventRecord.timestamp,
            severity: eventRecord.severity,
            reviewStatus: eventRecord.reviewStatus,
            metadata: eventRecord.metadata,
          });
        }
        if (metadata.warningsCount !== undefined && Number.isFinite(Number(metadata.warningsCount))) {
          memSession.warningsCount = Math.max(Number(memSession.warningsCount || 0), Number(metadata.warningsCount));
          memSession.warnings_count = memSession.warningsCount;
        }
      }

      try {
        await persistRecordToSupabase(
          'proctoring_events',
          {
            id: eventRecord.id,
            session_id: sessionId,
            attempt_id: sessionId,
            assessment_id: resolvedAssessmentId,
            student_id: resolvedStudentId,
            type: eventRecord.type,
            severity: eventRecord.severity,
            review_status: eventRecord.reviewStatus,
            description: eventRecord.description,
            metadata: eventRecord.metadata,
            data: eventRecord,
            timestamp: eventRecord.timestamp,
            created_at: eventRecord.created_at,
            updated_at: eventRecord.updated_at,
          },
          { onConflict: 'id', fallbackTable: 'monitoring_events' }
        );
      } catch (dbErr) {
        logger.warn(`[ProctoringController] Supabase event persistence notice (${eventId}): ${dbErr.message}`);
      }

      savePersistentStore();

      try {
        const { broadcastSessionUpdate } = await import('../websocket/testSocket.js');
        if (memSession) {
          broadcastSessionUpdate(sessionId, 'proctoring_event', {
            event: eventRecord,
            session: memSession,
          });
        }
      } catch {}

      return sendSuccess(res, eventRecord, 'Proctoring event recorded.', existing ? 200 : 201);
    } catch (err) {
      return next(err);
    }
  }

  static async listEvents(req, res, next) {
    try {
      const sessionId = String(req.query.sessionId || req.query.session_id || '').trim();
      const assessmentId = String(req.query.assessmentId || req.query.assessment_id || '').trim();
      const isStudent = isStudentUser(req.user);

      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }

      let events = Array.isArray(memoryStore.proctoring_events) ? [...memoryStore.proctoring_events] : [];
      if (sessionId) {
        events = events.filter((e) => String(e.sessionId || e.session_id || '') === sessionId);
      }
      if (assessmentId) {
        events = events.filter((e) => String(e.assessmentId || e.assessment_id || '') === assessmentId);
      }
      if (isStudent) {
        events = events.filter((e) => matchesStudentIdentity({ student_id: e.student_id || e.candidateId }, req.user));
      }

      return sendSuccess(res, events, 'Proctoring events retrieved.');
    } catch (err) {
      return next(err);
    }
  }

  static async reviewEvent(req, res, next) {
    try {
      const eventId = String(req.params.eventId || '').trim();
      const { reviewStatus, notes } = req.body || {};
      const allowedStatuses = new Set(['REVIEWED', 'NEEDS_INVESTIGATION', 'FALSE_POSITIVE']);
      if (!eventId || !reviewStatus || !allowedStatuses.has(String(reviewStatus).toUpperCase())) {
        return sendError(res, 'A valid eventId and reviewStatus are required.', 400, 'INVALID_REVIEW_STATUS', req.requestId);
      }

      const normalizedStatus = String(reviewStatus).toUpperCase();
      const nowIso = new Date().toISOString();
      if (!Array.isArray(memoryStore.proctoring_events)) {
        memoryStore.proctoring_events = [];
      }

      let evt = memoryStore.proctoring_events.find((e) => String(e.id) === eventId);
      if (!evt) {
        for (const sess of memoryStore.sessions || []) {
          const foundInSess = (sess.proctoringEvents || []).find((e) => String(e.id) === eventId);
          if (foundInSess) {
            evt = foundInSess;
            memoryStore.proctoring_events.push(evt);
            break;
          }
        }
      }

      if (!evt) {
        return sendError(res, 'Proctoring event not found.', 404, 'NOT_FOUND', req.requestId);
      }

      evt.reviewStatus = normalizedStatus;
      evt.review_status = normalizedStatus;
      evt.reviewerNotes = notes ?? evt.reviewerNotes ?? '';
      evt.reviewer_notes = evt.reviewerNotes;
      evt.reviewedBy = req.user?.id || 'faculty';
      evt.reviewed_by = evt.reviewedBy;
      evt.reviewedAt = nowIso;
      evt.reviewed_at = nowIso;
      evt.updated_at = nowIso;

      const parentSess = (memoryStore.sessions || []).find((s) => String(s.id) === String(evt.sessionId || evt.session_id || ''));
      if (parentSess && Array.isArray(parentSess.proctoringEvents)) {
        const idx = parentSess.proctoringEvents.findIndex((e) => String(e.id) === eventId);
        if (idx !== -1) {
          parentSess.proctoringEvents[idx] = { ...parentSess.proctoringEvents[idx], ...evt };
        }
      }

      try {
        await persistRecordToSupabase(
          'proctoring_events',
          {
            id: evt.id,
            session_id: evt.sessionId || evt.session_id || null,
            attempt_id: evt.attemptId || evt.attempt_id || evt.sessionId || null,
            assessment_id: evt.assessmentId || evt.assessment_id || null,
            student_id: evt.candidateId || evt.student_id || '',
            type: evt.type || 'WARNING',
            severity: evt.severity || 'HIGH',
            review_status: normalizedStatus,
            reviewer_notes: evt.reviewerNotes,
            reviewed_by: evt.reviewedBy,
            reviewed_at: nowIso,
            description: evt.description || evt.type || '',
            metadata: evt.metadata || {},
            data: evt,
            updated_at: nowIso,
          },
          { onConflict: 'id', fallbackTable: 'monitoring_events' }
        );
      } catch (dbErr) {
        logger.warn(`[ProctoringController] Supabase review persistence notice (${eventId}): ${dbErr.message}`);
      }

      savePersistentStore();
      return sendSuccess(res, evt, 'Proctoring event review updated.');
    } catch (err) {
      return next(err);
    }
  }
}
