import {
  memoryStore,
  supabase,
  isSupabaseConfigured,
  unpackSupabaseRow,
  persistRecordToSupabase,
  savePersistentStore,
} from './supabaseService.js';
import { logger } from '../utils/logger.js';
import { getAuthoritativeAssessmentMaxMarks, getAuthoritativeQuestionMaxMarks, roundMarks } from './scoringService.js';
import { allocateQuestionsForStudent } from './allocationService.js';
import { sanitizeQuestionForRole } from './questionService.js';
import { isNonSessionRecord } from '../scripts/audit-corrupted-sessions.js';

const GRACE_PERIOD_MS = 0;
const inFlightSessionStarts = new Map();

const COMPLETED_STATUS_SET = new Set([
  'SUBMITTED',
  'COMPLETED',
  'AUTO_SUBMITTED',
  'TERMINATED_MALPRACTICE',
  'DISQUALIFIED',
  'ENDED',
  'CLOSED',
]);

function computeAuthoritativeSessionScore(session, test) {
  const allocatedIds =
    Array.isArray(session.allocated_question_ids) && session.allocated_question_ids.length > 0
      ? new Set(session.allocated_question_ids.map(String))
      : Array.isArray(session.questionOrder) && session.questionOrder.length > 0
      ? new Set(session.questionOrder.map(String))
      : null;

  const studentTestSubs = memoryStore.submissions.filter(
    (s) =>
      (s.student_id === session.student_id || s.candidateId === session.student_id) &&
      (s.test_id === session.test_id || s.assessmentId === session.test_id)
  );

  // Pick the latest backend-evaluated submission per allocated question
  const latestByQuestion = new Map();
  for (const sub of studentTestSubs) {
    const qId = sub.question_id || sub.questionId;
    if (!qId) continue;
    if (allocatedIds && !allocatedIds.has(String(qId))) continue;
    const prev = latestByQuestion.get(qId);
    const subTime = new Date(sub.submitted_at || sub.submittedAt || 0).getTime();
    const prevTime = prev ? new Date(prev.submitted_at || prev.submittedAt || 0).getTime() : -1;
    if (!prev || subTime >= prevTime) {
      latestByQuestion.set(qId, sub);
    }
  }

  let totalScore = 0;
  for (const [qId, sub] of latestByQuestion.entries()) {
    const qObj = memoryStore.questions.find((q) => q.id === qId);
    const qTcs = memoryStore.testcases.filter((tc) => tc.question_id === qId);
    const qMax = getAuthoritativeQuestionMaxMarks(qObj, qTcs, test);
    totalScore += Math.max(0, Math.min(Number(sub.score || 0), qMax));
  }

  const allocatedList = allocatedIds ? Array.from(allocatedIds) : null;
  const totalMarks = test
    ? getAuthoritativeAssessmentMaxMarks(test, memoryStore.questions, memoryStore.testcases, allocatedList)
    : roundMarks(session.total_marks || 100);
  const clampedScore = Math.max(0, Math.min(roundMarks(totalScore), totalMarks));
  const percentage = totalMarks > 0 ? roundMarks((clampedScore / totalMarks) * 100) : 0;

  return {
    score: clampedScore,
    totalMarks,
    percentage,
  };
}

export class SessionService {
  static isValidSessionId(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return false;
    return !/^(evt-|res-|log-|setting-)/i.test(id);
  }

  static getServerTime() {
    return new Date();
  }

  static getEffectiveMaxAttempts(test = null) {
    if (!test || typeof test !== 'object') return 1;
    const rawMax = Number(test.max_attempts ?? test.maxAttempts ?? 1);
    const parsedMax = Number.isFinite(rawMax) && rawMax >= 1 ? Math.floor(rawMax) : 1;
    const allowRetake = Boolean(test.allowRetake ?? test.allow_retake ?? test.data?.allowRetake);
    if (allowRetake && parsedMax <= 1) return 2;
    return parsedMax;
  }

  static getCanonicalAttemptStatus(session, test = null) {
    const testStatus = String(test?.status || '').trim().toUpperCase();
    if (testStatus === 'CANCELLED') return 'cancelled';

    if (!session) {
      if (test && typeof test === 'object') {
        const endRaw = test.end_time || test.endTime;
        const endMs = endRaw ? new Date(endRaw).getTime() : 0;
        const isTestClosed =
          ['CLOSED', 'EXPIRED', 'ENDED'].includes(testStatus) ||
          (Boolean(endMs) && Number.isFinite(endMs) && Date.now() >= endMs && testStatus !== 'PAUSED');
        if (isTestClosed) return 'expired';
      }
      return 'not_started';
    }

    const statusCandidates = [
      session.canonical_status,
      session.status,
      session.state,
      session.attempt_status,
      session.submissionStatus,
    ]
      .filter(Boolean)
      .map((v) => String(v).trim().toUpperCase());

    if (statusCandidates.includes('CANCELLED')) return 'cancelled';
    if (
      statusCandidates.includes('EXPIRED') &&
      !statusCandidates.includes('SUBMITTED') &&
      !statusCandidates.includes('COMPLETED') &&
      !session.submitted_at
    ) {
      return 'expired';
    }

    const hasCompletionTimestamp = Boolean(
      session.completed_at ||
      session.completedAt ||
      session.submitted_at ||
      session.submissionTime
    );
    if (
      hasCompletionTimestamp ||
      statusCandidates.some((st) => COMPLETED_STATUS_SET.has(st) || st === 'TERMINATED')
    ) {
      return 'completed';
    }

    if (statusCandidates.some((st) => ['ACTIVE', 'IN_PROGRESS', 'ENVIRONMENT_CHECK', 'PAUSED'].includes(st))) {
      return 'in_progress';
    }

    return 'not_started';
  }

  static normalizeSessionRecord(rawSession, test = null) {
    if (!rawSession || typeof rawSession !== 'object') return rawSession;
    const session = unpackSupabaseRow(rawSession);
    const testId = session.test_id || session.assessmentId || session.assessment_id || '';
    const studentId = session.student_id || session.candidateId || session.studentId || session.candidate_id || '';
    const studentEmail = (session.student_email || session.candidateEmail || session.candidate_email || '').trim().toLowerCase() || undefined;
    const attemptNumber = Math.max(1, Number(session.attempt_number || session.attemptNumber || 1));
    const startedAt = session.started_at || session.start_time || session.startedAt || session.startTime || session.created_at;
    const completedAt = session.completed_at || session.completedAt || session.submitted_at || session.submissionTime || null;
    const submittedAt = session.submitted_at || session.completed_at || session.completedAt || session.submissionTime || null;

    const canonicalStatus = this.getCanonicalAttemptStatus(session, test);
    const rawUpperStatus = String(session.status || session.state || '').trim().toUpperCase();
    const rawUpperAttemptStatus = String(session.attempt_status || session.submissionStatus || '').trim().toUpperCase();

    const normalizedStatus =
      canonicalStatus === 'completed'
        ? (COMPLETED_STATUS_SET.has(rawUpperStatus) ? rawUpperStatus : 'SUBMITTED')
        : canonicalStatus === 'expired'
        ? 'EXPIRED'
        : canonicalStatus === 'cancelled'
        ? 'CANCELLED'
        : 'ACTIVE';
    const normalizedAttemptStatus =
      canonicalStatus === 'completed'
        ? (COMPLETED_STATUS_SET.has(rawUpperAttemptStatus) ? rawUpperAttemptStatus : normalizedStatus)
        : canonicalStatus === 'expired'
        ? 'AUTO_SUBMITTED'
        : canonicalStatus === 'cancelled'
        ? 'CANCELLED'
        : 'IN_PROGRESS';

    return {
      ...session,
      ...(rawSession.data && typeof rawSession.data === 'object' && !Array.isArray(rawSession.data)
        ? { data: rawSession.data }
        : {}),
      test_id: testId,
      assessment_id: testId,
      assessmentId: testId,
      student_id: studentId,
      studentId,
      candidateId: studentId,
      candidate_id: studentId,
      ...(studentEmail ? { student_email: studentEmail, candidateEmail: studentEmail } : {}),
      attempt_number: attemptNumber,
      attemptNumber,
      status: normalizedStatus,
      state: session.state && COMPLETED_STATUS_SET.has(String(session.state).toUpperCase()) ? String(session.state).toUpperCase() : normalizedStatus,
      attempt_status: normalizedAttemptStatus,
      submissionStatus: normalizedAttemptStatus,
      canonical_status: canonicalStatus,
      ...(startedAt ? { started_at: startedAt, start_time: startedAt, startedAt, startTime: startedAt } : {}),
      ...(submittedAt ? { submitted_at: submittedAt, submissionTime: submittedAt } : {}),
      ...(completedAt ? { completed_at: completedAt, completedAt } : {}),
      ...(session.total_marks !== undefined || session.totalPoints !== undefined || session.total_points !== undefined
        ? {
            total_marks: Number(session.total_marks ?? session.totalPoints ?? session.total_points),
            totalPoints: Number(session.total_marks ?? session.totalPoints ?? session.total_points),
          }
        : {}),
    };
  }

  static buildSessionPersistenceRow(rawSession, targetTable = 'sessions') {
    const normalized = this.normalizeSessionRecord(rawSession);
    const { data: _rawNested, ...cleanData } = normalized;
    const nowIso = new Date().toISOString();

    const base = {
      id: String(normalized.id),
      assessment_id: normalized.assessmentId || normalized.test_id || null,
      student_id: String(normalized.student_id || normalized.candidateId || ''),
      status: normalized.status || 'ACTIVE',
      started_at: normalized.started_at || nowIso,
      completed_at: normalized.completed_at || null,
      remaining_time: Number(normalized.remaining_time ?? normalized.timeLeftSec ?? 3600),
      final_score: Number(normalized.final_score ?? normalized.score ?? 0),
      total_points: Number(normalized.total_points ?? normalized.total_marks ?? normalized.totalPoints ?? 100),
      warnings_count: Number(normalized.warnings_count ?? normalized.warningsCount ?? 0),
      risk_score: Number(normalized.risk_score ?? normalized.riskScore ?? 0),
      risk_category: normalized.risk_category || normalized.riskCategory || 'NORMAL',
      data: cleanData,
      created_at: normalized.created_at || normalized.started_at || nowIso,
      updated_at: normalized.updated_at || nowIso,
    };

    if (targetTable === 'attempts') {
      return {
        ...base,
        test_id: normalized.test_id || normalized.assessmentId || null,
        student_email: normalized.student_email || normalized.candidateEmail || null,
        attempt_number: Number(normalized.attempt_number || normalized.attemptNumber || 1),
        attempt_status: normalized.attempt_status || 'IN_PROGRESS',
        submitted_at: normalized.submitted_at || null,
        ended_at: normalized.ended_at || normalized.completed_at || null,
        percentage: Number(normalized.percentage ?? 0),
        exit_reason: normalized.exit_reason || normalized.exitReason || null,
      };
    }

    return {
      ...base,
      test_id: normalized.test_id || normalized.assessmentId || null,
      attempt_number: Number(normalized.attempt_number || normalized.attemptNumber || 1),
      student_email: normalized.student_email || normalized.candidateEmail || null,
      candidate_id: normalized.candidateId || normalized.student_id || null,
      candidate_name: normalized.candidateName || normalized.student_name || '',
      candidate_email: normalized.candidateEmail || normalized.student_email || '',
      candidate_register_no: normalized.candidateRegisterNo || normalized.candidate_register_no || '',
      attempt_status: normalized.attempt_status || 'IN_PROGRESS',
      last_heartbeat: normalized.last_heartbeat || nowIso,
      last_seen_at: normalized.last_seen_at || nowIso,
      submitted_at: normalized.submitted_at || null,
      tab_switch_count: Number(normalized.tab_switch_count || 0),
      copy_paste_count: Number(normalized.copy_paste_count || 0),
      connection_status: normalized.connection_status || normalized.connectionStatus || 'connected',
      allocated_question_ids: Array.isArray(normalized.allocated_question_ids) ? normalized.allocated_question_ids : [],
      allocated_easy_count: Number(normalized.allocated_easy_count || 0),
      allocated_medium_count: Number(normalized.allocated_medium_count || 0),
      allocated_hard_count: Number(normalized.allocated_hard_count || 0),
      allocation_status: normalized.allocation_status || 'PENDING',
      allocated_at: normalized.allocated_at || null,
      percentage: Number(normalized.percentage ?? 0),
    };
  }

  static async persistSessionState(rawSession) {
    if (!this.isValidSessionId(rawSession?.id) || rawSession?.isProctoringEvent || rawSession?.isResultRecord || rawSession?.isAuditLog) {
      const err = new Error('Refusing to persist a non-session record into attempts/sessions.');
      err.statusCode = 400;
      err.errorCode = 'INVALID_SESSION_ID';
      throw err;
    }
    const normalized = this.normalizeSessionRecord(rawSession);
    const idx = memoryStore.sessions.findIndex((s) => String(s.id) === String(normalized.id));
    if (idx === -1) {
      memoryStore.sessions.unshift(normalized);
    } else {
      memoryStore.sessions[idx] = { ...memoryStore.sessions[idx], ...normalized };
    }

    if (isSupabaseConfigured && supabase) {
      await persistRecordToSupabase(
        'attempts',
        this.buildSessionPersistenceRow(normalized, 'attempts'),
        { onConflict: 'id', fallbackTable: 'sessions' }
      );
      try {
        await persistRecordToSupabase(
          'sessions',
          this.buildSessionPersistenceRow(normalized, 'sessions'),
          { onConflict: 'id' }
        );
      } catch (sessErr) {
        logger.warn(`[SessionService] Secondary sessions table sync notice (${normalized.id}): ${sessErr?.message}`);
      }
    }

    savePersistentStore();
    return idx === -1 ? memoryStore.sessions[0] : memoryStore.sessions[idx];
  }

  static matchesStudentSession(session, testId, studentId, normalizedEmail = '') {
    const sTestId = String(session?.test_id || session?.assessmentId || session?.assessment_id || '').trim();
    if (sTestId !== String(testId)) return false;
    const sStudentId = String(session?.student_id || session?.candidateId || session?.studentId || '').trim();
    if (studentId && sStudentId === String(studentId)) return true;
    const sEmail = String(session?.student_email || session?.candidateEmail || '').trim().toLowerCase();
    return Boolean(normalizedEmail && sEmail === normalizedEmail);
  }

  static async hydrateStudentTestSessions(testId, studentId, studentEmail = null) {
    if (!isSupabaseConfigured || !supabase) return;
    const normalizedEmail = (studentEmail || '').trim().toLowerCase();
    const candidateRows = [];
      for (const tableName of ['sessions', 'attempts']) {
      try {
        const colName = tableName === 'attempts' ? 'assessment_id' : 'test_id';
        const { data } = await supabase.from(tableName).select('*').eq(colName, testId);
        if (Array.isArray(data)) {
          for (const row of data) {
            if (isNonSessionRecord(row).invalid) continue;
            const norm = this.normalizeSessionRecord(row);
            if (this.matchesStudentSession(norm, testId, studentId, normalizedEmail)) {
              candidateRows.push(norm);
            }
          }
        }
      } catch {}
    }

    for (const row of candidateRows) {
      const idx = memoryStore.sessions.findIndex((s) => String(s.id) === String(row.id));
      if (idx === -1) {
        memoryStore.sessions.push(row);
      } else {
        const curCanonical = this.getCanonicalAttemptStatus(memoryStore.sessions[idx]);
        const rowCanonical = this.getCanonicalAttemptStatus(row);
        if (rowCanonical === 'completed' && curCanonical !== 'completed') {
          memoryStore.sessions[idx] = { ...memoryStore.sessions[idx], ...row };
        }
      }
    }
  }

  static calculateRemainingSeconds(endTimeStr, currentTime = new Date()) {
    if (!endTimeStr) return 0;
    const endMs = new Date(endTimeStr).getTime();
    const nowMs = currentTime.getTime();
    return Math.max(0, Math.floor((endMs - nowMs) / 1000));
  }

  static isSessionExpired(endTimeStr, currentTime = new Date()) {
    if (!endTimeStr) return false;
    const endMs = new Date(endTimeStr).getTime();
    const nowMs = currentTime.getTime();
    return nowMs >= endMs + GRACE_PERIOD_MS;
  }

  static async getSessionById(sessionId) {
    if (!this.isValidSessionId(sessionId)) return null;
    let session = memoryStore.sessions.find((s) => s.id === sessionId && !isNonSessionRecord(s).invalid);
    if (!session && isSupabaseConfigured && supabase) {
      for (const tableName of ['attempts', 'sessions']) {
        try {
          const { data, error } = await supabase.from(tableName).select('*').eq('id', sessionId).maybeSingle();
          if (!error && data && !isNonSessionRecord(data).invalid) {
            session = this.normalizeSessionRecord(data);
            memoryStore.sessions.push(session);
            break;
          }
        } catch (err) {
          logger.warn(`Supabase getSessionById (${tableName}) error:`, err.message);
        }
      }
    }
    if (!session) return null;

    const normalized = this.normalizeSessionRecord(session);
    const remainingTime = this.calculateRemainingSeconds(normalized.end_time);
    return {
      ...normalized,
      remaining_seconds: remainingTime,
    };
  }

  static async getStudentSessions(studentId) {
    if (isSupabaseConfigured && supabase) {
      for (const tableName of ['sessions', 'attempts']) {
        try {
          const { data, error } = await supabase
            .from(tableName)
            .select('*')
            .or(`student_id.eq.${studentId},candidate_id.eq.${studentId}`);
          if (!error && Array.isArray(data)) {
            for (const s of data) {
              if (isNonSessionRecord(s).invalid) continue;
              const unpacked = this.normalizeSessionRecord(s);
              const existingIdx = memoryStore.sessions.findIndex((x) => x.id === unpacked.id);
              if (existingIdx === -1) {
                memoryStore.sessions.push(unpacked);
              } else if (
                this.getCanonicalAttemptStatus(unpacked) === 'completed' &&
                this.getCanonicalAttemptStatus(memoryStore.sessions[existingIdx]) !== 'completed'
              ) {
                memoryStore.sessions[existingIdx] = { ...memoryStore.sessions[existingIdx], ...unpacked };
              }
            }
          }
        } catch (err) {
          logger.warn(`Supabase getStudentSessions (${tableName}) error:`, err.message);
        }
      }
    }
    return memoryStore.sessions
      .filter((s) => !isNonSessionRecord(s).invalid && (s.student_id === studentId || s.candidateId === studentId || s.studentId === studentId))
      .map((s) => this.normalizeSessionRecord(s));
  }

  static async getAllCompletedSessions() {
    return memoryStore.sessions.filter(
      (s) => !isNonSessionRecord(s).invalid && s.status !== 'ACTIVE' && s.state !== 'ACTIVE'
    );
  }

  static async getActiveSessions() {
    return memoryStore.sessions.filter((s) => !isNonSessionRecord(s).invalid && s.status === 'ACTIVE');
  }

  static async startOrRestoreSession(testId, studentId, studentName = 'Student', currentTime = null, studentEmail = null) {
    const startLockKey = `${String(testId)}:${String(studentId)}`;
    if (inFlightSessionStarts.has(startLockKey)) {
      return inFlightSessionStarts.get(startLockKey);
    }

    const runPromise = (async () => {
      let test = memoryStore.tests.find((t) => t.id === testId && !t.is_deleted);
      if (!test && isSupabaseConfigured && supabase) {
        try {
          const { data } = await supabase.from('assessments').select('*').eq('id', testId).maybeSingle();
          if (data) {
            test = unpackSupabaseRow(data);
            memoryStore.tests.push(test);
          }
        } catch {}
      }
      if (!test) {
        throw new Error('Test not found or has been deleted.');
      }

      const normalizedCheckEmail = (studentEmail || '').trim().toLowerCase();
      const matchedAccount = (memoryStore.users || []).find(
        (u) =>
          (studentId && String(u.id) === String(studentId)) ||
          (normalizedCheckEmail && String(u.email || '').trim().toLowerCase() === normalizedCheckEmail)
      );
      const isDeletedAccount = Boolean(
        (studentId && memoryStore.deletedUserIds?.has(String(studentId))) ||
        matchedAccount?.isDeleted === true ||
        matchedAccount?.is_deleted === true ||
        matchedAccount?.deletedAt ||
        matchedAccount?.deleted_at ||
        String(matchedAccount?.status || '').toUpperCase() === 'DELETED'
      );
      if (isDeletedAccount) {
        const err = new Error('This student account has been deleted and cannot access examinations.');
        err.statusCode = 403;
        err.errorCode = 'ACCOUNT_DELETED';
        throw err;
      }

      const testStatusUpper = String(test.status || '').trim().toUpperCase();
      if (testStatusUpper === 'CANCELLED') {
        const error = new Error('This assessment has been cancelled by the administrator.');
        error.statusCode = 409;
        error.errorCode = 'ASSESSMENT_CANCELLED';
        throw error;
      }

      const now = currentTime ? new Date(currentTime) : this.getServerTime();

      // Hydrate prior student attempts from Supabase before deciding restore vs new vs blocked
      await this.hydrateStudentTestSessions(testId, studentId, normalizedCheckEmail);

      const priorSessions = (memoryStore.sessions || [])
        .filter((s) => this.matchesStudentSession(s, testId, studentId, normalizedCheckEmail))
        .map((s) => this.normalizeSessionRecord(s, test));

      // 1. Session Locking / Resuming: check for existing active session FIRST
      const existingActive = priorSessions.find(
        (s) => this.getCanonicalAttemptStatus(s, test) === 'in_progress'
      );

      if (existingActive) {
        if (existingActive.end_time && now.getTime() >= new Date(existingActive.end_time).getTime()) {
          await this.autoSubmitSession(existingActive.id, now);
          const error = new Error('Assessment session duration has expired.');
          error.statusCode = 409;
          error.errorCode = 'ATTEMPT_EXPIRED';
          throw error;
        }

        const attemptNum = Number(existingActive.attempt_number || existingActive.attemptNumber || 1);
        const allocResult = await allocateQuestionsForStudent({
          test,
          studentId: existingActive.student_id || studentId,
          studentEmail: existingActive.student_email || studentEmail,
          sessionId: existingActive.id,
          attemptNumber: attemptNum,
        });

        const sanitizedAllocated = allocResult.allocatedQuestions.map((q) => sanitizeQuestionForRole(q, 'STUDENT'));
        const updatedActive = {
          ...existingActive,
          allocated_question_ids: allocResult.allocatedQuestionIds,
          allocatedQuestionIds: allocResult.allocatedQuestionIds,
          questionOrder: allocResult.allocatedQuestionIds,
          question_order: allocResult.allocatedQuestionIds,
          allocated_easy_count: allocResult.counts.easy,
          allocatedEasyCount: allocResult.counts.easy,
          allocated_medium_count: allocResult.counts.medium,
          allocatedMediumCount: allocResult.counts.medium,
          allocated_hard_count: allocResult.counts.hard,
          allocatedHardCount: allocResult.counts.hard,
          allocation_status: allocResult.allocation.allocation_status,
          allocationStatus: allocResult.allocation.allocation_status,
          allocated_at: allocResult.allocation.allocated_at,
          allocatedAt: allocResult.allocation.allocated_at,
          total_marks: allocResult.totalMarks,
          totalPoints: allocResult.totalMarks,
          connection_status: 'connected',
          last_heartbeat: now.toISOString(),
          last_seen_at: now.toISOString(),
          updated_at: now.toISOString(),
        };
        const persisted = await this.persistSessionState(updatedActive);

        const remainingTime = this.calculateRemainingSeconds(persisted.end_time, now);
        logger.info(`Restoring existing active session ${persisted.id} for student ${studentId}. Remaining: ${remainingTime}s`);

        return {
          session: {
            ...persisted,
            allocatedQuestions: sanitizedAllocated,
            allocated_questions: sanitizedAllocated,
            remaining_seconds: remainingTime,
            remainingSec: remainingTime,
          },
          allocatedQuestions: sanitizedAllocated,
          isRestored: true,
          serverTime: now.toISOString(),
        };
      }

      // 2. Authoritative scheduling validation for NEW attempts
      const scheduledStart = test.start_time || test.startTime ? new Date(test.start_time || test.startTime).getTime() : null;
      const scheduledEnd = test.end_time || test.endTime ? new Date(test.end_time || test.endTime).getTime() : null;

      if (['DRAFT', 'CLOSED', 'DELETED'].includes(testStatusUpper)) {
        const error = new Error('Assessment is not available.');
        error.statusCode = 409;
        error.errorCode = 'ASSESSMENT_NOT_AVAILABLE';
        throw error;
      }
      if (scheduledStart && now.getTime() < scheduledStart) {
        const error = new Error('Assessment has not started yet. Please wait until scheduled start time.');
        error.statusCode = 409;
        error.errorCode = 'ASSESSMENT_NOT_STARTED';
        throw error;
      }
      if (scheduledEnd && now.getTime() >= scheduledEnd) {
        const error = new Error('Assessment availability has ended.');
        error.statusCode = 409;
        error.errorCode = 'ASSESSMENT_CLOSED';
        throw error;
      }

      // 3. Enforce attempt limits (and unconsumed faculty restart permissions)
      const finishedAttempts = priorSessions.filter((s) =>
        ['completed', 'expired'].includes(this.getCanonicalAttemptStatus(s, test))
      );
      const maxAllowed = this.getEffectiveMaxAttempts(test);
      const registerNo =
        matchedAccount?.register_number ||
        matchedAccount?.registerNumber ||
        matchedAccount?.registerNo ||
        '';
      const aliasKeys = [studentId, normalizedCheckEmail, registerNo].filter(Boolean).map((x) => String(x));
      let hasUnconsumedRestartPerm = false;
      if (test.restartPermissions && typeof test.restartPermissions === 'object') {
        for (const alias of aliasKeys) {
          if (test.restartPermissions[alias]?.allowed && !test.restartPermissions[alias]?.consumed) {
            hasUnconsumedRestartPerm = true;
            break;
          }
        }
      }

      if (finishedAttempts.length >= maxAllowed && !hasUnconsumedRestartPerm) {
        const error = new Error(
          maxAllowed === 1
            ? 'You have already completed this assessment. Multiple attempts are not permitted.'
            : `All ${maxAllowed} allowed attempts have been completed for this assessment.`
        );
        error.statusCode = 409;
        error.errorCode = 'MAX_ATTEMPTS_REACHED';
        throw error;
      }

      if (hasUnconsumedRestartPerm && test.restartPermissions) {
        const consumedAt = now.toISOString();
        for (const alias of aliasKeys) {
          if (test.restartPermissions[alias]?.allowed && !test.restartPermissions[alias]?.consumed) {
            test.restartPermissions[alias] = {
              ...test.restartPermissions[alias],
              consumed: true,
              consumedAt,
            };
          }
        }
      }

      // 4. Compute unique monotonic attempt number & allocate questions
      const maxPrevAttemptNum = priorSessions.reduce(
        (maxVal, s) => Math.max(maxVal, Number(s.attempt_number || s.attemptNumber || 1)),
        0
      );
      const attemptNumber = maxPrevAttemptNum + 1;
      const durationMinutes = Number(test.duration_minutes || test.durationMinutes || test.duration || 60);
      const startedAt = now.toISOString();
      const endTime = new Date(now.getTime() + durationMinutes * 60000).toISOString();
      const sessionId = `sess-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

      const allocResult = await allocateQuestionsForStudent({
        test,
        studentId,
        studentEmail,
        sessionId,
        attemptNumber,
      });
      const sanitizedAllocated = allocResult.allocatedQuestions.map((q) => sanitizeQuestionForRole(q, 'STUDENT'));
      const calculatedTotalMarks = allocResult.totalMarks;

      const newSession = this.normalizeSessionRecord({
        id: sessionId,
        student_id: studentId,
        student_name: studentName,
        student_email: studentEmail,
        candidateId: studentId,
        candidateName: studentName,
        candidateEmail: studentEmail,
        candidateRegisterNo: registerNo,
        test_id: testId,
        assessmentId: testId,
        test_title: test.title,
        attempt_number: attemptNumber,
        attemptNumber,
        status: 'ACTIVE',
        state: 'ACTIVE',
        attempt_status: 'IN_PROGRESS',
        submissionStatus: 'IN_PROGRESS',
        canonical_status: 'in_progress',
        assessment_status: testStatusUpper || 'ACTIVE',
        started_at: startedAt,
        start_time: startedAt,
        startedAt,
        startTime: startedAt,
        end_time: endTime,
        submitted_at: null,
        completed_at: null,
        connection_status: 'connected',
        last_heartbeat: startedAt,
        last_seen_at: startedAt,
        allocated_question_ids: allocResult.allocatedQuestionIds,
        allocatedQuestionIds: allocResult.allocatedQuestionIds,
        question_order: allocResult.allocatedQuestionIds,
        questionOrder: allocResult.allocatedQuestionIds,
        allocated_easy_count: allocResult.counts.easy,
        allocatedEasyCount: allocResult.counts.easy,
        allocated_medium_count: allocResult.counts.medium,
        allocatedMediumCount: allocResult.counts.medium,
        allocated_hard_count: allocResult.counts.hard,
        allocatedHardCount: allocResult.counts.hard,
        allocation_status: allocResult.allocation.allocation_status,
        allocationStatus: allocResult.allocation.allocation_status,
        allocated_at: allocResult.allocation.allocated_at,
        allocatedAt: allocResult.allocation.allocated_at,
        score: 0,
        total_marks: calculatedTotalMarks,
        totalPoints: calculatedTotalMarks,
        percentage: 0,
        warnings_count: 0,
        created_at: startedAt,
        updated_at: startedAt,
      });

      const savedSession = await this.persistSessionState(newSession);

      logger.info(`Created active session ${sessionId} (attempt #${attemptNumber}) for student ${studentId} on test ${testId} with ${allocResult.allocatedQuestionIds.length} allocated questions.`);

      return {
        session: {
          ...savedSession,
          allocatedQuestions: sanitizedAllocated,
          allocated_questions: sanitizedAllocated,
          remaining_seconds: durationMinutes * 60,
          remainingSec: durationMinutes * 60,
        },
        allocatedQuestions: sanitizedAllocated,
        isRestored: false,
        serverTime: startedAt,
      };
    })();

    inFlightSessionStarts.set(startLockKey, runPromise);
    try {
      return await runPromise;
    } finally {
      inFlightSessionStarts.delete(startLockKey);
    }
  }

  static async recordHeartbeat(sessionId) {
    if (!this.isValidSessionId(sessionId)) return null;
    let session = memoryStore.sessions.find((s) => s.id === sessionId && !isNonSessionRecord(s).invalid);
    if (!session && isSupabaseConfigured && supabase) {
      for (const tbl of ['attempts', 'sessions']) {
        try {
          const { data } = await supabase.from(tbl).select('*').eq('id', sessionId).maybeSingle();
          if (data && !isNonSessionRecord(data).invalid) {
            session = this.normalizeSessionRecord(data);
            memoryStore.sessions.push(session);
            break;
          }
        } catch {}
      }
    }
    if (!session) return null;

    // Heartbeats may update a live attempt or finalize it at its deadline, but
    // must never revive a submitted, terminated, or previously expired session.
    if (session.status?.toUpperCase() !== 'ACTIVE' || (session.attempt_status && session.attempt_status !== 'IN_PROGRESS')) {
      const error = new Error('This assessment session is no longer active.');
      error.statusCode = 409;
      error.errorCode = 'SESSION_NOT_ACTIVE';
      throw error;
    }

    const now = this.getServerTime();
    const nowIso = now.toISOString();
    session.last_heartbeat = nowIso;
    session.last_seen_at = nowIso;
    session.connection_status = 'connected';
    session.connectionStatus = 'CONNECTED';
    session.isLive = true;
    session.updated_at = nowIso;

    const remainingTime = this.calculateRemainingSeconds(session.end_time, now);
    const isExpired = this.isSessionExpired(session.end_time, now);

    if (isExpired && (session.attempt_status === 'IN_PROGRESS' || session.status === 'ACTIVE')) {
      session.status = 'EXPIRED';
      session.state = 'EXPIRED';
      session.attempt_status = 'AUTO_SUBMITTED';
      session.submissionStatus = 'AUTO_SUBMITTED';
      session.submitted_at = nowIso;
      session.completed_at = nowIso;
      session.ended_at = nowIso;
      session.isLive = false;
      session.isActive = false;
      session.connection_status = 'disconnected';
      session.connectionStatus = 'DISCONNECTED';
      logger.info(`Session ${sessionId} marked EXPIRED by authoritative server clock.`);
    }

    // Asynchronously sync to Supabase via schema-safe upsert without blocking the HTTP response
    if (isSupabaseConfigured && supabase) {
      persistRecordToSupabase(
        'attempts',
        this.buildSessionPersistenceRow(session, 'attempts'),
        { onConflict: 'id', fallbackTable: 'sessions' }
      ).catch((err) => logger.warn('Supabase heartbeat attempts sync error:', err.message));
      persistRecordToSupabase(
        'sessions',
        this.buildSessionPersistenceRow(session, 'sessions'),
        { onConflict: 'id' }
      ).catch(() => {});
    }

    return {
      success: true,
      session,
      serverTime: nowIso,
      remaining_seconds: remainingTime,
      remainingSec: remainingTime,
      isExpired,
      status: session.status,
      connection_status: session.connection_status,
    };
  }

  static async updateConnectionStatus(sessionId, connectionStatus) {
    if (!this.isValidSessionId(sessionId)) return null;
    const session = memoryStore.sessions.find((s) => s.id === sessionId && !isNonSessionRecord(s).invalid);
    if (!session) return null;

    const lower = String(connectionStatus || '').toLowerCase();
    session.connection_status = lower; // 'connected' or 'disconnected'
    session.connectionStatus = lower.toUpperCase();
    session.isLive = lower === 'connected' && this.getCanonicalAttemptStatus(session) === 'in_progress';
    session.updated_at = new Date().toISOString();
    return session;
  }

  static async submitSession(sessionId, submission = {}) {
    let session = memoryStore.sessions.find((s) => s.id === sessionId);
    if (!session) {
      session = await this.getSessionById(sessionId);
    }
    if (!session) return null;

    const canonical = this.getCanonicalAttemptStatus(session);
    if (canonical === 'completed' || canonical === 'expired') {
      return this.normalizeSessionRecord(session);
    }

    const nowDate = this.getServerTime();
    const now = nowDate.toISOString();
    if (session.end_time && nowDate.getTime() >= new Date(session.end_time).getTime()) {
      return this.autoSubmitSession(sessionId, nowDate, submission);
    }

    const test = memoryStore.tests.find((t) => t.id === (session.test_id || session.assessmentId));
    const computed = computeAuthoritativeSessionScore(session, test);

    const requestedState = String(submission.state || '').trim().toUpperCase();
    const isMalpractice = requestedState === 'TERMINATED_MALPRACTICE';
    const terminalStatus = isMalpractice ? 'TERMINATED_MALPRACTICE' : 'SUBMITTED';

    const updated = this.normalizeSessionRecord({
      ...session,
      score: computed.score,
      final_score: computed.score,
      total_marks: computed.totalMarks,
      totalPoints: computed.totalMarks,
      percentage: computed.percentage,
      ...(submission.codeMap && typeof submission.codeMap === 'object' ? { codeMap: submission.codeMap } : {}),
      ...(submission.selectedAnswers && typeof submission.selectedAnswers === 'object' ? { selectedAnswers: submission.selectedAnswers } : {}),
      ...(submission.languageMap && typeof submission.languageMap === 'object' ? { languageMap: submission.languageMap } : {}),
      ...(submission.exitReason !== undefined ? { exitReason: submission.exitReason, exit_reason: submission.exitReason } : {}),
      ...(submission.warningsCount !== undefined ? { warningsCount: Number(submission.warningsCount), warnings_count: Number(submission.warningsCount) } : {}),
      status: terminalStatus,
      state: terminalStatus,
      attempt_status: terminalStatus,
      submissionStatus: terminalStatus,
      canonical_status: 'completed',
      submitted_at: now,
      completed_at: now,
      completedAt: now,
      ended_at: now,
      endedAt: now,
      isLive: false,
      isActive: false,
      connection_status: 'disconnected',
      connectionStatus: 'DISCONNECTED',
      submissionTime: now,
      updated_at: now,
    }, test);

    const persisted = await this.persistSessionState(updated);

    const { broadcastDatabaseUpdate } = await import('../websocket/testSocket.js');
    broadcastDatabaseUpdate({ table: 'attempts', id: persisted.id, data: persisted, action: 'save' });

    logger.info(`Session ${sessionId} successfully ${terminalStatus}. Score: ${persisted.score}/${persisted.total_marks} (${persisted.percentage}%)`);
    return persisted;
  }

  static async autoSubmitSession(sessionId, currentTime = this.getServerTime(), submission = {}) {
    let session = memoryStore.sessions.find((s) => s.id === sessionId);
    if (!session) {
      session = await this.getSessionById(sessionId);
    }
    if (!session) return null;

    const canonical = this.getCanonicalAttemptStatus(session);
    if (canonical === 'completed' || canonical === 'expired') {
      return this.normalizeSessionRecord(session);
    }
    if (session.end_time && currentTime.getTime() < new Date(session.end_time).getTime()) {
      const error = new Error('Assessment has not reached its end time.');
      error.statusCode = 409;
      error.errorCode = 'ASSESSMENT_NOT_EXPIRED';
      throw error;
    }
    const now = currentTime.toISOString();

    const test = memoryStore.tests.find((t) => t.id === (session.test_id || session.assessmentId));
    const computed = computeAuthoritativeSessionScore(session, test);
    const hasSubmittedContent = Boolean(
      (submission && submission.codeMap && Object.keys(submission.codeMap).length > 0) ||
      (memoryStore.submissions || []).some(
        (sub) =>
          (sub.student_id === session.student_id || sub.candidateId === session.candidateId) &&
          (sub.test_id === session.test_id || sub.assessmentId === session.assessmentId)
      )
    );

    const updated = this.normalizeSessionRecord({
      ...session,
      score: computed.score,
      final_score: computed.score,
      total_marks: computed.totalMarks,
      totalPoints: computed.totalMarks,
      percentage: computed.percentage,
      ...(submission.codeMap && typeof submission.codeMap === 'object' ? { codeMap: submission.codeMap } : {}),
      status: hasSubmittedContent ? 'AUTO_SUBMITTED' : 'EXPIRED',
      state: hasSubmittedContent ? 'AUTO_SUBMITTED' : 'EXPIRED',
      attempt_status: 'AUTO_SUBMITTED',
      submissionStatus: 'AUTO_SUBMITTED',
      canonical_status: hasSubmittedContent ? 'completed' : 'expired',
      submitted_at: session.submitted_at || now,
      completed_at: session.completed_at || now,
      completedAt: session.completedAt || now,
      ended_at: now,
      endedAt: now,
      isLive: false,
      isActive: false,
      connection_status: 'disconnected',
      connectionStatus: 'DISCONNECTED',
      updated_at: now,
    }, test);

    const persisted = await this.persistSessionState(updated);
    const { broadcastDatabaseUpdate } = await import('../websocket/testSocket.js');
    broadcastDatabaseUpdate({ table: 'attempts', id: persisted.id, data: persisted, action: 'save' });
    return persisted;
  }

  static async getAttempt(testId, studentId) {
    await this.getStudentSessions(studentId);
    const matchingSessions = memoryStore.sessions.filter(
      (item) =>
        !isNonSessionRecord(item).invalid &&
        String(item.test_id || item.assessmentId || '') === String(testId) &&
        String(item.student_id || item.candidateId || '') === String(studentId)
    );
    const test = memoryStore.tests.find((t) => String(t.id) === String(testId)) || null;
    const activeSession = matchingSessions.find((item) =>
      this.getCanonicalAttemptStatus(item, test) === 'in_progress'
    );
    const serverTime = this.getServerTime();
    if (activeSession) {
      if (this.isSessionExpired(activeSession.end_time || activeSession.testEndTime || activeSession.test_end_time, serverTime)) {
        const autoSubmitted = await this.autoSubmitSession(activeSession.id, serverTime);
        const normalizedAuto = this.normalizeSessionRecord(autoSubmitted || activeSession, test);
        return {
          ...normalizedAuto,
          server_time: serverTime.toISOString(),
          remaining_seconds: 0,
        };
      }
      const normalizedActive = this.normalizeSessionRecord(activeSession, test);
      return {
        ...normalizedActive,
        server_time: serverTime.toISOString(),
        remaining_seconds: this.calculateRemainingSeconds(normalizedActive.end_time || normalizedActive.testEndTime, serverTime),
      };
    }

    if (matchingSessions.length > 0) {
      const sorted = [...matchingSessions].sort(
        (a, b) =>
          Number(b.attempt_number || b.attemptNumber || 1) - Number(a.attempt_number || a.attemptNumber || 1) ||
          new Date(b.completed_at || b.completedAt || b.started_at || 0).getTime() -
            new Date(a.completed_at || a.completedAt || a.started_at || 0).getTime()
      );
      const latestNormalized = this.normalizeSessionRecord(sorted[0], test);
      return {
        ...latestNormalized,
        server_time: serverTime.toISOString(),
        remaining_seconds: 0,
      };
    }

    return null;
  }

  static async expireDueSessions() {
    if (this._isExpiringDueSessions) return;
    this._isExpiringDueSessions = true;
    try {
      const now = this.getServerTime();
      for (const session of memoryStore.sessions) {
        if (isNonSessionRecord(session).invalid) continue;
        if (['IN_PROGRESS', 'ACTIVE'].includes(session.attempt_status || session.status) &&
            session.end_time && new Date(session.end_time).getTime() <= now.getTime()) {
          await this.autoSubmitSession(session.id, now);
        }
      }
    } finally {
      this._isExpiringDueSessions = false;
    }
  }

  static async terminateSession(sessionId, reason = 'Terminated by proctor') {
    const session = memoryStore.sessions.find((s) => s.id === sessionId);
    if (!session) return null;

    const now = new Date().toISOString();
    session.status = 'TERMINATED';
    session.submitted_at = now;
    session.termination_reason = reason;
    session.updated_at = now;

    if (isSupabaseConfigured && supabase) {
      try {
        await supabase.from('sessions').update({ status: 'TERMINATED', submitted_at: now, updated_at: now }).eq('id', sessionId);
      } catch (err) {
        logger.warn('Supabase terminate session fallback:', err.message);
      }
    }

    logger.info(`Session ${sessionId} TERMINATED. Reason: ${reason}`);
    return session;
  }

  static async getSessionsByTestId(testId) {
    return memoryStore.sessions.filter((s) => !isNonSessionRecord(s).invalid && (s.test_id === testId || s.assessmentId === testId));
  }
}
