import { Router } from 'express';
import { memoryStore, supabase, isSupabaseConfigured, persistRecordToSupabase, unpackSupabaseRow, savePersistentStore } from '../services/supabaseService.js';
import { sendError, sendSuccess } from '../utils/response.js';
import { broadcastDatabaseUpdate } from '../websocket/testSocket.js';
import { authenticate, optionalAuthenticate } from '../middleware/authMiddleware.js';
import { requireRole } from '../middleware/roleMiddleware.js';
import { logger } from '../utils/logger.js';
import { validateQuestionTestCaseMarks } from '../services/scoringService.js';
import { sanitizeQuestionForRole } from '../services/questionService.js';
import {
  normalizeDifficulty,
  validateAssessmentAllocationConfig,
  getStudentAllocatedQuestionIds,
} from '../services/allocationService.js';
import {
  matchesStudentIdentity,
  redactUnpublishedSessionForStudent,
  redactUnpublishedSubmissionForStudent,
} from '../services/resultPrivacyService.js';
import { TestService } from '../services/testService.js';
import { UserService } from '../services/userService.js';
import { SessionService } from '../services/sessionService.js';
import { isNonSessionRecord } from '../scripts/audit-corrupted-sessions.js';

const router = Router();

const TABLE_CONFIG = {
  users: { memoryKey: 'users', supabaseTable: 'users' },
  assessments: { memoryKey: 'tests', supabaseTable: 'assessments' },
  questions: { memoryKey: 'questions', supabaseTable: 'questions' },
  attempts: { memoryKey: 'sessions', supabaseTable: 'attempts' },
  sessions: { memoryKey: 'sessions', supabaseTable: 'attempts' },
  submissions: { memoryKey: 'submissions', supabaseTable: 'submissions' },
  proctoring_events: { memoryKey: 'proctoring_events', supabaseTable: 'proctoring_events' },
  proctoringEvents: { memoryKey: 'proctoring_events', supabaseTable: 'proctoring_events' },
  recordings: { memoryKey: null, supabaseTable: 'recordings' },
};

function resolveTable(table) {
  if (TABLE_CONFIG[table]) return TABLE_CONFIG[table];
  if (table === 'results') return { memoryKey: null, supabaseTable: 'results' };
  if (table === 'proctoring_events' || table === 'proctoringEvents') {
    return { memoryKey: 'proctoring_events', supabaseTable: 'proctoring_events' };
  }
  if (table === 'recordings') {
    return { memoryKey: null, supabaseTable: 'recordings' };
  }
  if (table === 'classes' || table === 'departments' || table === 'institutions') {
    return { memoryKey: table, supabaseTable: table };
  }
  if (table === 'students' || table === 'faculty') {
    return { memoryKey: 'users', supabaseTable: 'users' };
  }
  if (table === 'tests') {
    return { memoryKey: 'tests', supabaseTable: 'assessments' };
  }
  if (table === 'testcases') {
    return { memoryKey: 'testcases', supabaseTable: 'testcases' };
  }
  if (table === 'audit_logs' || table === 'auditLogs') {
    return { memoryKey: null, supabaseTable: 'audit_events' };
  }
  if (table === 'system_settings' || table === 'systemSettings') {
    return { memoryKey: 'settings', supabaseTable: 'institutions' };
  }
  if (table === 'faculty_settings' || table === 'student_settings' || table === 'facultySettings' || table === 'studentSettings') {
    return { memoryKey: null, supabaseTable: 'institutions' };
  }
  return null;
}

function buildSupabaseRow(table, id, data) {
  if (table === 'results') {
    return { id: `res-${id}`, data: { ...data, isResultRecord: true }, updated_at: new Date().toISOString() };
  }
  if (table === 'proctoring_events' || table === 'proctoringEvents') {
    const sessId = data.sessionId || data.session_id || data.attemptId || data.attempt_id || null;
    const asmId = data.assessmentId || data.assessment_id || null;
    const stuId = data.candidateId || data.studentId || data.student_id || '';
    return {
      id: String(id),
      session_id: sessId,
      attempt_id: sessId,
      assessment_id: asmId,
      student_id: String(stuId),
      type: String(data.type || 'WARNING'),
      severity: String(data.severity || 'HIGH').toUpperCase(),
      review_status: String(data.reviewStatus || data.review_status || 'NEEDS_INVESTIGATION').toUpperCase(),
      description: String(data.metadata?.message || data.description || data.type || ''),
      metadata: data.metadata && typeof data.metadata === 'object' ? data.metadata : {},
      data: { ...data, isProctoringEvent: true },
      timestamp: data.timestamp || new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
  }
  if (table === 'recordings') {
    return {
      id: String(id),
      attempt_id: data.attempt_id || data.attemptId || data.sessionId || null,
      session_id: data.session_id || data.sessionId || null,
      student_id: data.student_id || data.studentId || data.candidateId || null,
      assessment_id: data.assessment_id || data.assessmentId || null,
      drive_file_id: data.drive_file_id || data.driveFileId || null,
      drive_folder_id: data.drive_folder_id || data.driveFolderId || null,
      recording_type: data.recording_type || data.recordingType || 'screen',
      file_name: data.file_name || data.fileName || null,
      mime_type: data.mime_type || data.mimeType || 'video/webm',
      duration_seconds: Number(data.duration_seconds || data.durationSeconds || data.duration || 0),
      upload_status: data.upload_status || data.uploadStatus || 'PENDING',
      storage_provider: data.storage_provider || data.storageProvider || 'LOCAL_PENDING',
      is_drive_verified: Boolean(data.is_drive_verified ?? data.isDriveVerified ?? false),
      resumable_upload_uri: data.resumable_upload_uri || data.resumableUploadUri || null,
      bytes_uploaded: Number(data.bytes_uploaded || data.bytesUploaded || 0),
      status: data.status || 'PENDING',
      started_at: data.started_at || data.startedAt || null,
      ended_at: data.ended_at || data.endedAt || null,
      uploaded_at: data.uploaded_at || data.uploadedAt || null,
      file_size: Number(data.file_size || data.fileSize || 0),
      error: data.error || null,
      data,
      updated_at: new Date().toISOString(),
    };
  }
  if (table === 'audit_logs' || table === 'auditLogs') {
    return {
      id: String(id),
      data: { ...data, isAuditLog: true },
      updated_at: new Date().toISOString(),
    };
  }
  if (table.includes('settings') || table.includes('Settings')) {
    return {
      id: `setting-${table}`,
      data: { settingKey: table, data, updatedAt: new Date().toISOString() },
      updated_at: new Date().toISOString(),
    };
  }
  if (table === 'classes') {
    return {
      id,
      name: data.name || '',
      code: data.code || '',
      department: data.department || data.department_id || data.departmentId || '',
      semester: Number(data.semester || 1),
      academic_year: data.academic_year || data.academicYear || '2025-2026',
      staff_ids: Array.isArray(data.staff_ids || data.staffIds) ? (data.staff_ids || data.staffIds) : [],
      faculty_ids: Array.isArray(data.faculty_ids || data.facultyIds) ? (data.faculty_ids || data.facultyIds) : [],
      student_ids: Array.isArray(data.student_ids || data.studentIds) ? (data.student_ids || data.studentIds) : [],
      data,
      updated_at: new Date().toISOString(),
    };
  }
  if (table === 'users' || table === 'students' || table === 'faculty') {
    const { password: rawPass, rawPassword: _rp, tempPassword: _tp, ...sanitizedData } = data || {};
    const authUid = sanitizedData.auth_user_id || sanitizedData.authUserId || null;
    return {
      id,
      ...(authUid ? { auth_user_id: authUid } : {}),
      name: sanitizedData.name || '',
      email: sanitizedData.email || '',
      role: (sanitizedData.role || 'STUDENT').toUpperCase(),
      register_number: sanitizedData.register_number || sanitizedData.registerNumber || sanitizedData.registrationNumber || null,
      department: sanitizedData.department || 'Computer Science & Engineering',
      institution_id: sanitizedData.institution_id || sanitizedData.institutionId || 'inst-01',
      avatar: sanitizedData.avatar || null,
      class_ids: Array.isArray(sanitizedData.class_ids || sanitizedData.classIds) ? (sanitizedData.class_ids || sanitizedData.classIds) : [],
      data: sanitizedData,
      updated_at: new Date().toISOString(),
    };
  }
  if (table === 'departments') {
    return {
      id,
      name: data.name || '',
      code: data.code || '',
      head_of_department: data.head_of_department || data.headOfDepartment || '',
      faculty_count: Number(data.faculty_count || data.facultyCount || 0),
      data,
      updated_at: new Date().toISOString(),
    };
  }
  if (table === 'institutions') {
    return {
      id,
      name: data.name || '',
      code: data.code || '',
      data,
      updated_at: new Date().toISOString(),
    };
  }
  if (table === 'questions') {
    return {
      id,
      title: data.title || '',
      type: data.type || 'CODING',
      problem_statement: data.problem_statement || data.problemStatement || data.description || '',
      input_format: data.input_format || data.inputFormat || '',
      output_format: data.output_format || data.outputFormat || '',
      constraints: data.constraints || '',
      explanation: data.explanation || '',
      points: Number(data.points || data.marks || 20),
      difficulty: data.difficulty || 'MEDIUM',
      tags: Array.isArray(data.tags) ? data.tags : [],
      starter_code: data.starter_code || data.starterCode || data.boilerplateCode || '',
      function_signature: data.function_signature || data.functionSignature || {},
      data,
      updated_at: new Date().toISOString(),
    };
  }
  if (table === 'assessments' || table === 'tests') {
    const randomizeQuestions = Boolean(data.randomize_questions ?? data.randomizeQuestions ?? false);
    const easyCount = Number(data.easy_count ?? data.easyCount ?? data.difficultyDistribution?.easy ?? 0) || 0;
    const mediumCount = Number(data.medium_count ?? data.mediumCount ?? data.difficultyDistribution?.medium ?? 0) || 0;
    const hardCount = Number(data.hard_count ?? data.hardCount ?? data.difficultyDistribution?.hard ?? 0) || 0;
    const totalQuestionsCount = randomizeQuestions && (easyCount + mediumCount + hardCount > 0)
      ? easyCount + mediumCount + hardCount
      : Number(data.total_questions_count ?? data.totalQuestionsCount ?? data.questions_per_candidate ?? data.questionsPerCandidate ?? 0) || 0;
    const questionPoolIds = Array.isArray(data.question_pool_ids ?? data.questionPoolIds)
      ? (data.question_pool_ids ?? data.questionPoolIds)
      : Array.isArray(data.questionIds ?? data.question_ids)
      ? (data.questionIds ?? data.question_ids)
      : [];

    return {
      id,
      title: data.title || '',
      description: data.description || '',
      instructions: data.instructions || '',
      duration_minutes: Number(data.duration_minutes || data.durationMinutes || data.duration || 60),
      start_time: data.start_time || data.startTime || null,
      end_time: data.end_time || data.endTime || null,
      max_attempts: Number(data.max_attempts || data.maxAttempts || 1),
      passing_score: Number(data.passing_score || data.passingScore || 50),
      maximum_marks: Number(data.maximum_marks || data.maximumMarks || data.totalMarks || 100),
      status: (data.status || 'ACTIVE').toUpperCase(),
      faculty_id: data.faculty_id || data.facultyId || data.authorId || '',
      results_published: Boolean(
        data.resultsPublished ??
        data.results_published ??
        data.showResultsToStudents ??
        data.securitySettings?.showResultsToStudents ??
        false
      ),
      randomize_questions: randomizeQuestions,
      easy_count: easyCount,
      medium_count: mediumCount,
      hard_count: hardCount,
      total_questions_count: totalQuestionsCount,
      questions_per_candidate: totalQuestionsCount || null,
      question_pool_ids: questionPoolIds,
      allowed_languages: Array.isArray(data.allowed_languages || data.allowedLanguages) ? (data.allowed_languages || data.allowedLanguages) : ['python', 'javascript', 'java', 'cpp', 'c'],
      security_settings: data.security_settings || data.securitySettings || {},
      risk_weights: data.risk_weights || data.riskWeights || {},
      data,
      is_deleted: Boolean(data.is_deleted || data.deleted),
      updated_at: new Date().toISOString(),
    };
  }
  if (table === 'attempts' || table === 'sessions') {
    const targetCfg = TABLE_CONFIG[table] || TABLE_CONFIG.attempts;
    return SessionService.buildSessionPersistenceRow({ ...data, id }, targetCfg.supabaseTable || 'attempts');
  }
  return { ...data, id, data, updated_at: new Date().toISOString() };
}

function saveInMemory(table, id, data, config) {
  if (config.memoryKey === 'settings') {
    memoryStore.settings = { ...memoryStore.settings, ...data, updated_at: new Date().toISOString() };
    return memoryStore.settings;
  }
  if (!config.memoryKey) return data;

  if (!Array.isArray(memoryStore[config.memoryKey])) {
    memoryStore[config.memoryKey] = [];
  }
  const records = memoryStore[config.memoryKey];
  if (data && data.deleted === true) {
    memoryStore[config.memoryKey] = records.filter((record) => String(record.id) !== String(id));
    return { id, deleted: true };
  }

  const index = records.findIndex((record) => String(record.id) === String(id));
  const saved = index === -1 ? { ...data, id } : { ...records[index], ...data, id };
  if (index === -1) records.push(saved);
  else records[index] = saved;

  if (table === 'questions' && data) {
    const rawCases = data.testcases || data.testCases;
    const sampleCases = data.sampleTestCases || [];
    const hiddenCases = data.hiddenTestCases || [];
    const allExtracted = [];

    if (Array.isArray(rawCases) && rawCases.length > 0) {
      rawCases.forEach((tc, idx) => {
        const markVal = tc.marks ?? tc.points;
        allExtracted.push({
          id: tc.id || `tc-${id}-${idx}`,
          question_id: id,
          input: String(tc.input ?? ''),
          expected_output: String(tc.expectedOutput ?? tc.expected_output ?? tc.output ?? ''),
          is_hidden: Boolean(tc.isPublic === false || tc.is_hidden),
          ...(markVal !== undefined && markVal !== null && markVal !== ''
            ? { marks: Number(markVal), points: Number(markVal) }
            : {}),
        });
      });
    } else {
      if (Array.isArray(sampleCases)) {
        sampleCases.forEach((tc, idx) => {
          allExtracted.push({
            id: `tc-sample-${id}-${idx}`,
            question_id: id,
            input: String(tc.input ?? ''),
            expected_output: String(tc.output ?? tc.expectedOutput ?? ''),
            is_hidden: false,
          });
        });
      }
      if (Array.isArray(hiddenCases)) {
        hiddenCases.forEach((tc, idx) => {
          const markVal = tc.marks ?? tc.points;
          allExtracted.push({
            id: `tc-hidden-${id}-${idx}`,
            question_id: id,
            input: String(tc.input ?? ''),
            expected_output: String(tc.output ?? tc.expectedOutput ?? ''),
            is_hidden: true,
            ...(markVal !== undefined && markVal !== null && markVal !== ''
              ? { marks: Number(markVal), points: Number(markVal) }
              : {}),
          });
        });
      }
    }

    if (allExtracted.length > 0) {
      if (!Array.isArray(memoryStore.testcases)) memoryStore.testcases = [];
      // Keep existing non-matching cases and append/replace extracted cases
      memoryStore.testcases = [
        ...memoryStore.testcases.filter((tc) => tc.question_id !== id),
        ...allExtracted,
      ];
    }
  }

  if ((table === 'proctoring_events' || table === 'proctoringEvents') && data && data.sessionId) {
    const sess = memoryStore.sessions.find((s) => s.id === data.sessionId);
    if (sess) {
      if (!Array.isArray(sess.proctoringEvents)) sess.proctoringEvents = [];
      if (!sess.proctoringEvents.some((e) => e.id === id)) {
        sess.proctoringEvents.push(data);
      }
    }
  }

  return saved;
}

function sanitizeSavedRecord(table, record) {
  if (table === 'users' && record && typeof record === 'object') {
    const { password: _password, ...safeRecord } = record;
    return safeRecord;
  }
  return record;
}

async function readTable(table, fallback = []) {
  if (!isSupabaseConfigured || !supabase) {
    if (process.env.NODE_ENV === 'production') throw new Error('[DB] Production database is unavailable.');
    return fallback;
  }
  const { data, error } = await supabase.from(table).select('*');
  if (error) {
    throw error;
  }
  return Array.isArray(data) ? data : fallback;
}

const unpackRow = unpackSupabaseRow;

router.get('/all', optionalAuthenticate, async (req, res, next) => {
  try {
    const role = String(req.user?.role || 'STUDENT').toUpperCase();
    const isPrivileged = role === 'ADMIN' || role === 'FACULTY';
    const [
      usersRows,
      assessments,
      questions,
      attempts,
      submissions,
      classes,
      departments,
      institutions,
      auditLogs,
      systemSettings,
      facultySettings,
      studentSettings,
    ] = await Promise.all([
      readTable('users', memoryStore.users),
      readTable('assessments', memoryStore.tests),
      readTable('questions', memoryStore.questions),
      readTable('attempts', memoryStore.sessions),
      readTable('submissions', memoryStore.submissions),
      readTable('classes'),
      readTable('departments'),
      readTable('institutions'),
      readTable('audit_events'),
      readTable('system_settings'),
      readTable('faculty_settings'),
      readTable('student_settings'),
    ]);
    const rawUsers = usersRows
      .map(unpackRow)
      .filter((u) => !UserService.isDeletedStudent(u) && !memoryStore.deletedUserIds?.has(String(u.id || '').trim()))
      .map(({ password: _password, rawPassword: _rp, tempPassword: _tp, ...user }) => user);
    // Students must never receive peer students' records or scores
    const visibleUsers = isPrivileged
      ? rawUsers
      : req.user
      ? rawUsers.filter((u) => {
          const uRole = String(u.role || '').toUpperCase();
          if (uRole === 'ADMIN' || uRole === 'FACULTY') return true;
          return String(u.id) === String(req.user.id) || (req.user.email && String(u.email || '').toLowerCase() === String(req.user.email).toLowerCase());
        })
      : [];

    const allocatedIdsForViewer = isPrivileged
      ? null
      : getStudentAllocatedQuestionIds(req.user?.id, req.user?.email);

    const visibleQuestions = isPrivileged
      ? questions.map(unpackRow)
      : req.user
      ? questions
          .map(unpackRow)
          .filter((q) => allocatedIdsForViewer.has(String(q.id)))
          .map((q) => sanitizeQuestionForRole(q, role))
      : [];

    const unpackedAssessments = assessments.map(unpackRow);
    const assessmentMap = new Map(unpackedAssessments.map((a) => [String(a.id), a]));

    const unpackedAttempts = attempts
      .map(unpackRow)
      .filter((a) => !isNonSessionRecord(a).invalid)
      .map((a) => SessionService.normalizeSessionRecord(a, assessmentMap.get(String(a.test_id || a.assessmentId))));
    const visibleAttempts = isPrivileged
      ? unpackedAttempts
      : req.user
      ? unpackedAttempts
          .filter((a) => matchesStudentIdentity(a, req.user))
          .map((a) => redactUnpublishedSessionForStudent(a, assessmentMap.get(String(a.test_id || a.assessmentId))))
      : [];

    const unpackedSubmissions = submissions.map(unpackRow);
    const visibleSubmissions = isPrivileged
      ? unpackedSubmissions
      : req.user
      ? unpackedSubmissions
          .filter((s) => matchesStudentIdentity(s, req.user))
          .map((s) => redactUnpublishedSubmissionForStudent(s, assessmentMap.get(String(s.test_id || s.assessmentId))))
      : [];

    return sendSuccess(res, {
      users: visibleUsers,
      assessments: unpackedAssessments.map((asm) => TestService.sanitizeTestForRole(asm, role, req.user)),
      questions: visibleQuestions,
      attempts: visibleAttempts,
      sessions: visibleAttempts,
      submissions: visibleSubmissions,
      results: [],
      classes: classes.map(unpackRow),
      departments: departments.map(unpackRow),
      institutions: institutions.map(unpackRow),
      auditLogs: auditLogs.map(unpackRow),
      systemSettings: unpackRow(systemSettings[0]) || memoryStore.settings,
      facultySettings: unpackRow(facultySettings[0]) || {},
      studentSettings: unpackRow(studentSettings[0]) || {},
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/save', authenticate, async (req, res, next) => {
  try {
    const { table, id, data } = req.body || {};
    const config = typeof table === 'string' ? resolveTable(table) : null;

    if (!config || !id || !data || typeof data !== 'object' || Array.isArray(data)) {
      return sendError(res, 'A supported table, record id, and object data are required.', 400, 'INVALID_DB_WRITE');
    }

    const production = process.env.NODE_ENV === 'production';
    if (production && (!isSupabaseConfigured || !supabase)) {
      return sendError(res, 'Persistent database is unavailable.', 503, 'DATABASE_UNAVAILABLE');
    }

    const role = String(req.user?.role || '').toUpperCase();
    const isPrivileged = role === 'ADMIN' || role === 'FACULTY';
    const isStudent = role === 'STUDENT' || role === 'CANDIDATE';
    if (!isPrivileged && (table === 'questions' || table === 'testcases' || data.deleted === true)) {
      return sendError(res, 'This account cannot modify or delete the requested record.', 403, 'FORBIDDEN');
    }

    if (isStudent && table === 'results') {
      return sendError(res, 'Assessment results are generated by the scoring service.', 403, 'FORBIDDEN');
    }

    if (['attempts', 'sessions'].includes(table)) {
      const idStr = String(id).trim();
      if (
        /^(evt-|res-|log-|setting-)/i.test(idStr) ||
        data.isProctoringEvent === true ||
        data.isResultRecord === true ||
        data.isAuditLog === true
      ) {
        return sendError(
          res,
          'Invalid session identifier: proctoring events, results, or logs cannot be stored as assessment sessions.',
          400,
          'INVALID_SESSION_ID'
        );
      }
      const existingSess = memoryStore.sessions.find((s) => String(s.id) === idStr);
      const sessTestId =
        data.assessmentId ||
        data.assessment_id ||
        data.test_id ||
        existingSess?.assessmentId ||
        existingSess?.test_id;
      const sessStudentId =
        data.student_id ||
        data.studentId ||
        data.candidateId ||
        existingSess?.student_id ||
        existingSess?.candidateId;
      if (!sessTestId || !sessStudentId) {
        return sendError(
          res,
          'Valid assessmentId and studentId are required for assessment sessions.',
          400,
          'INVALID_SESSION_PAYLOAD'
        );
      }
    }

    if (table === 'proctoring_events' || table === 'proctoringEvents') {
      const parentSessId = String(data.sessionId || data.session_id || data.attemptId || data.attempt_id || '').trim();
      if (!parentSessId || /^(evt-|res-|log-|setting-)/i.test(parentSessId)) {
        return sendError(
          res,
          'Proctoring events must reference a valid parent assessment session ID.',
          400,
          'INVALID_SESSION_ID'
        );
      }
    }

    if (isStudent && ['attempts', 'sessions', 'submissions'].includes(table)) {
      const records = table === 'submissions' ? memoryStore.submissions : memoryStore.sessions;
      const existingRecord = records.find((record) => String(record.id) === String(id));
      const hasOwnerIdentity = [
        'student_id',
        'studentId',
        'candidateId',
        'student_email',
        'studentEmail',
        'candidateEmail',
      ].some((key) => data[key] !== undefined && data[key] !== null && String(data[key]).trim() !== '');
      const ownsRecord = existingRecord
        ? matchesStudentIdentity(existingRecord, req.user)
        : matchesStudentIdentity(data, req.user);
      if (!ownsRecord || (existingRecord && hasOwnerIdentity && !matchesStudentIdentity(data, req.user))) {
        return sendError(res, 'This account cannot modify the requested record.', 403, 'FORBIDDEN');
      }

      if (table === 'submissions') {
        if (!existingRecord) {
          return sendError(res, 'Submissions must be created by the code evaluation service.', 403, 'FORBIDDEN');
        }

        return sendSuccess(res, {
          saved: redactUnpublishedSubmissionForStudent(existingRecord),
          resolvedTable: config.supabaseTable,
          supabaseStatus: null,
          supabaseWarning: null,
        });
      }
    }

    if (production) {
      if (!isPrivileged) {
        const studentTables = ['attempts', 'sessions', 'submissions', 'proctoring_events', 'proctoringEvents', 'results', 'recordings'];
        const ownerIdentifiers = [
          data.student_id,
          data.studentId,
          data.candidateId,
          data.user_id,
          data.userId,
        ].filter(Boolean).map(String);

        const isOwner =
          ownerIdentifiers.length > 0 &&
          ownerIdentifiers.some(
            (ownerId) =>
              ownerId === String(req.user?.id) ||
              (req.user?.email && ownerId.toLowerCase() === String(req.user.email).toLowerCase())
          );

        const ownedStudentWrite = studentTables.includes(table) && data.deleted !== true && isOwner;
        if (!ownedStudentWrite) {
          return sendError(res, 'This account cannot modify the requested record.', 403, 'FORBIDDEN');
        }
      }
    }

    // Check if client dispatched a DELETE action masquerading as a save
    if (data.deleted === true) {
      if (table === 'users' || table === 'students') {
        const result = await UserService.deleteStudentAccount({
          studentId: String(id),
          actor: req.user,
          requireStudentRole: table === 'students',
          requestId: req.requestId,
        });
        return sendSuccess(res, { ...result, resolvedTable: config.supabaseTable });
      }
      if (isSupabaseConfigured && supabase) {
        const { error } = await supabase.from(config.supabaseTable).delete().eq('id', id);
        if (error) throw error;
      }
      saveInMemory(table, id, data, config);
      broadcastDatabaseUpdate({ table, id: String(id), action: 'delete' });
      return sendSuccess(res, { id, deleted: true, resolvedTable: config.supabaseTable });
    }

    // Validate question test case mark sums & difficulty classification before saving
    if (table === 'questions' && data.deleted !== true) {
      try {
        data.difficulty = normalizeDifficulty(data.difficulty, { strict: true, fallback: 'EASY' });
      } catch (diffErr) {
        return sendError(res, diffErr.message, diffErr.statusCode || 400, diffErr.errorCode || 'INVALID_DIFFICULTY');
      }
      const qMaxMarks = Number(data.points ?? data.marks ?? 20);
      const rawCases = Array.isArray(data.testcases)
        ? data.testcases
        : Array.isArray(data.testCases)
        ? data.testCases
        : [
            ...(Array.isArray(data.sampleTestCases) ? data.sampleTestCases.map((tc) => ({ ...tc, is_hidden: false })) : []),
            ...(Array.isArray(data.hiddenTestCases) ? data.hiddenTestCases.map((tc) => ({ ...tc, is_hidden: true })) : []),
          ];
      if (rawCases.length > 0) {
        try {
          validateQuestionTestCaseMarks({ questionMaxMarks: qMaxMarks, testcases: rawCases });
        } catch (valErr) {
          return sendError(res, valErr.message, valErr.statusCode || 400, valErr.errorCode || 'INVALID_TESTCASE_MARKS');
        }
      }
    }

    // Validate randomized difficulty question counts before saving/publishing assessments
    if ((table === 'assessments' || table === 'tests') && data.deleted !== true && String(data.status || 'ACTIVE').toUpperCase() !== 'DRAFT') {
      try {
        validateAssessmentAllocationConfig({ ...data, id }, memoryStore.questions);
      } catch (allocErr) {
        return sendError(res, allocErr.message, allocErr.statusCode || 400, allocErr.errorCode || 'INVALID_ALLOCATION_CONFIG');
      }
    }

    // Never trust student-submitted scores or allocated questions via /api/db/save on attempts/sessions
    const isNonPrivileged = String(req.user?.role || '').toUpperCase() !== 'ADMIN' && String(req.user?.role || '').toUpperCase() !== 'FACULTY';
    let payloadToSave = data;
    if (isNonPrivileged && (table === 'attempts' || table === 'sessions')) {
      const existingSession = memoryStore.sessions.find((s) => String(s.id) === String(id));
      const {
        score: _s,
        final_score: _fs,
        total_points: _tp,
        total_marks: _tm,
        totalPoints: _tP,
        percentage: _pct,
        allocated_question_ids: _aqids,
        allocatedQuestionIds: _aQids,
        questionOrder: _qo,
        question_order: _q_o,
        allocated_easy_count: _aec,
        allocatedEasyCount: _aEc,
        allocated_medium_count: _amc,
        allocatedMediumCount: _aMc,
        allocated_hard_count: _ahc,
        allocatedHardCount: _aHc,
        allocation_status: _as,
        allocationStatus: _aS,
        allocated_at: _aa,
        allocatedAt: _aA,
        allocatedQuestions: _aQs,
        allocated_questions: _a_qs,
        ...safeRest
      } = data;
      payloadToSave = {
        ...safeRest,
        ...(existingSession ? {
          score: existingSession.score ?? 0,
          total_marks: existingSession.total_marks,
          totalPoints: existingSession.total_marks ?? existingSession.totalPoints,
          percentage: existingSession.percentage ?? 0,
          ...(Array.isArray(existingSession.allocated_question_ids || existingSession.questionOrder)
            ? {
                allocated_question_ids: existingSession.allocated_question_ids || existingSession.questionOrder,
                allocatedQuestionIds: existingSession.allocated_question_ids || existingSession.questionOrder,
                questionOrder: existingSession.allocated_question_ids || existingSession.questionOrder,
                allocated_easy_count: existingSession.allocated_easy_count ?? existingSession.allocatedEasyCount ?? 0,
                allocated_medium_count: existingSession.allocated_medium_count ?? existingSession.allocatedMediumCount ?? 0,
                allocated_hard_count: existingSession.allocated_hard_count ?? existingSession.allocatedHardCount ?? 0,
                allocation_status: existingSession.allocation_status ?? existingSession.allocationStatus ?? 'ALLOCATED',
              }
            : {}),
        } : { score: 0 }),
      };
    }

    // Merge partial updates with existing record so updates never accidentally wipe
    // existing questions, assignments, schedules, passwords, or allocations.
    if (['users', 'students', 'faculty'].includes(table)) {
      const trimmedId = String(id).trim();
      let existingUserRec = (memoryStore.users || []).find(
        (rec) => String(rec.id) === String(id) || String(rec.id || '').trim() === trimmedId
      );
      if (!existingUserRec && isSupabaseConfigured && supabase) {
        try {
          existingUserRec = await UserService.findUserInSupabase('id', trimmedId, { fresh: true });
        } catch {}
      }
      if (
        memoryStore.deletedUserIds?.has(String(id)) ||
        memoryStore.deletedUserIds?.has(trimmedId) ||
        (existingUserRec && UserService.isDeletedStudent(existingUserRec))
      ) {
        if (!memoryStore.deletedUserIds) memoryStore.deletedUserIds = new Set();
        memoryStore.deletedUserIds.add(trimmedId);
        return sendSuccess(res, {
          id,
          ignoredDeletedUser: true,
          deleted: true,
          resolvedTable: config.supabaseTable,
        });
      }
      // Prevent /api/db/save from creating passwordless/unvalidated user records outside UserService.createUser
      if (!existingUserRec && isSupabaseConfigured && supabase) {
        return sendError(
          res,
          'New user accounts must be created through /api/students or /api/users.',
          400,
          'USE_USER_CREATE_ENDPOINT'
        );
      }
      // Normalize & guard active email uniqueness on user updates through /api/db/save
      if (data.email && existingUserRec) {
        const normalizedEmail = UserService.normalizeEmail(data.email);
        const collision = isSupabaseConfigured && supabase
          ? (await UserService.findMatchingUsersInSupabase('email', normalizedEmail, { ilike: true })).active
          : memoryStore.users.find((u) => !UserService.isDeletedStudent(u) && (u.email_normalized || UserService.normalizeEmail(u.email)) === normalizedEmail);
        if (collision && String(collision.id) !== trimmedId) {
          return sendError(res, 'This email is already registered to another person.', 409, 'EMAIL_ALREADY_EXISTS');
        }
        data.email = normalizedEmail;
        data.email_normalized = normalizedEmail;
      }
    }

    if (config.memoryKey && Array.isArray(memoryStore[config.memoryKey])) {
      const existingRec = memoryStore[config.memoryKey].find((rec) => String(rec.id) === String(id));
      const { data: _nestedData, ...cleanPayload } = payloadToSave || {};
      if (existingRec && ['attempts', 'sessions'].includes(table)) {
        const existingCanonical = SessionService.getCanonicalAttemptStatus(existingRec);
        const incomingCanonical = SessionService.getCanonicalAttemptStatus(cleanPayload);
        if (existingCanonical === 'completed' && incomingCanonical === 'in_progress' && cleanPayload.forceRestart !== true) {
          delete cleanPayload.status;
          delete cleanPayload.state;
          delete cleanPayload.attempt_status;
          delete cleanPayload.submissionStatus;
          delete cleanPayload.canonical_status;
          cleanPayload.completedAt = existingRec.completedAt || existingRec.completed_at;
          cleanPayload.completed_at = existingRec.completed_at || existingRec.completedAt;
          cleanPayload.submitted_at = existingRec.submitted_at || existingRec.completed_at;
        }
      }
      if (['users', 'students', 'faculty'].includes(table)) {
        delete cleanPayload.password;
        delete cleanPayload.rawPassword;
        delete cleanPayload.tempPassword;
      }
      if (existingRec && ['assessments', 'tests', 'questions', 'classes', 'attempts', 'sessions', 'users', 'students', 'faculty'].includes(table)) {
        payloadToSave = {
          ...existingRec,
          ...cleanPayload,
          id,
          ...((existingRec.securitySettings || cleanPayload.securitySettings) && (table === 'assessments' || table === 'tests')
            ? {
                securitySettings: {
                  ...(existingRec.securitySettings || {}),
                  ...(cleanPayload.securitySettings || {}),
                },
              }
            : {}),
        };
      } else {
        payloadToSave = { ...cleanPayload, id };
      }
    }

    if (table === 'classes' && payloadToSave && typeof payloadToSave === 'object') {
      const isDeletedMemberId = (memberId) => {
        const trimmed = String(memberId || '').trim();
        if (!trimmed) return true;
        if (memoryStore.deletedUserIds?.has(trimmed) || memoryStore.deletedUserIds?.has(String(memberId))) return true;
        const userRec = (memoryStore.users || []).find((u) => String(u.id || '').trim() === trimmed);
        return Boolean(userRec && UserService.isDeletedStudent(userRec));
      };
      for (const field of ['studentIds', 'student_ids', 'staffIds', 'staff_ids', 'facultyIds', 'faculty_ids']) {
        if (Array.isArray(payloadToSave[field])) {
          payloadToSave[field] = payloadToSave[field].filter((memberId) => !isDeletedMemberId(memberId));
        }
      }
    }

    let supabaseStatus = null;
    let supabaseError = null;
    let supabaseWarning = null;

    if (isSupabaseConfigured && supabase) {
      const rowToUpsert = buildSupabaseRow(table, id, payloadToSave);
      const fallbackTable =
        table === 'assessments'
          ? 'tests'
          : (table === 'sessions' || table === 'attempts')
          ? 'sessions'
          : (table === 'proctoring_events' || table === 'proctoringEvents')
          ? 'monitoring_events'
          : null;

      try {
        await persistRecordToSupabase(config.supabaseTable, rowToUpsert, {
          onConflict: 'id',
          fallbackTable,
          allowEmailUpdateOnConflict: false,
        });
        if (table === 'assessments') {
          try {
            await persistRecordToSupabase('tests', rowToUpsert, { onConflict: 'id' });
          } catch {}
        }
        if (table === 'questions' && payloadToSave) {
          const rawCases = Array.isArray(payloadToSave.testcases)
            ? payloadToSave.testcases
            : Array.isArray(payloadToSave.testCases)
            ? payloadToSave.testCases
            : [
                ...(Array.isArray(payloadToSave.sampleTestCases) ? payloadToSave.sampleTestCases.map((tc, i) => ({ ...tc, id: tc.id || `tc-sample-${id}-${i}`, is_hidden: false })) : []),
                ...(Array.isArray(payloadToSave.hiddenTestCases) ? payloadToSave.hiddenTestCases.map((tc, i) => ({ ...tc, id: tc.id || `tc-hidden-${id}-${i}`, is_hidden: true })) : []),
              ];
          for (let idx = 0; idx < rawCases.length; idx++) {
            const tc = rawCases[idx];
            const tcId = tc.id || `tc-${id}-${idx}`;
            const markVal = tc.marks ?? tc.points;
            const tcRow = {
              id: tcId,
              question_id: id,
              input: String(tc.input ?? ''),
              expected_output: String(tc.expectedOutput ?? tc.expected_output ?? tc.output ?? ''),
              is_hidden: Boolean(tc.isPublic === false || tc.is_hidden),
              ...(markVal !== undefined && markVal !== null && markVal !== ''
                ? { marks: Number(markVal), weight: Number(markVal) }
                : { weight: 1.0 }),
              data: tc,
            };
            await persistRecordToSupabase('testcases', tcRow, { onConflict: 'id', fallbackTable: 'test_cases' });
          }
        }
        supabaseStatus = 200;
      } catch (persistErr) {
        logger.error(`[DB] Persistent Supabase save failed on "${config.supabaseTable}" (${id}): ${persistErr.message}`);
        return sendError(
          res,
          `Database save failed: ${persistErr.message}`,
          persistErr.statusCode || 500,
          persistErr.code || 'SUPABASE_UPSERT_FAILED'
        );
      }
    }

    const saved = saveInMemory(table, id, payloadToSave, config);
    savePersistentStore(true);

    const safeSaved = sanitizeSavedRecord(table, saved);
    broadcastDatabaseUpdate({ table, id: String(id), data: safeSaved, action: 'save' });
    const visibleSaved = isStudent && (table === 'attempts' || table === 'sessions')
      ? redactUnpublishedSessionForStudent(safeSaved)
      : safeSaved;
    return sendSuccess(res, {
      saved: visibleSaved,
      resolvedTable: config.supabaseTable,
      supabaseStatus,
      supabaseWarning,
    });
  } catch (error) {
    return next(error);
  }
});

router.delete('/:table/:id', authenticate, async (req, res, next) => {
  try {
    const { table, id } = req.params;
    const config = resolveTable(table);

    if (!config || !id) {
      return sendError(res, 'A supported table and record id are required.', 400, 'INVALID_DB_DELETE');
    }

    const role = String(req.user?.role || '').toUpperCase();
    const facultyAllowedTables = ['classes', 'questions', 'testcases', 'assessments', 'tests', 'students', 'users'];
    if (role !== 'ADMIN') {
      if (!facultyAllowedTables.includes(table) || role !== 'FACULTY') {
        return sendError(res, 'You do not have permission to delete this record.', 403, 'FORBIDDEN');
      }
    }

    if (table === 'users' || table === 'students') {
      try {
        const result = await UserService.deleteStudentAccount({
          studentId: String(id),
          actor: req.user,
          requireStudentRole: table === 'students',
          requestId: req.requestId,
        });
        return sendSuccess(res, result, 'Record deleted successfully.');
      } catch (delErr) {
        return sendError(res, delErr.message, delErr.statusCode || 500, delErr.errorCode || 'DELETE_FAILED');
      }
    }

    if (config.memoryKey) {
      const records = memoryStore[config.memoryKey];
      if (Array.isArray(records)) {
        memoryStore[config.memoryKey] = records.filter((record) => String(record.id) !== String(id));
      }
    }

    // Cascade cleanups
    if (table === 'users' || table === 'students' || table === 'faculty') {
      if (Array.isArray(memoryStore.classes)) {
        memoryStore.classes.forEach((cls) => {
          if (Array.isArray(cls.studentIds)) cls.studentIds = cls.studentIds.filter((cid) => cid !== id);
          if (Array.isArray(cls.staffIds)) cls.staffIds = cls.staffIds.filter((cid) => cid !== id);
          if (Array.isArray(cls.facultyIds)) cls.facultyIds = cls.facultyIds.filter((cid) => cid !== id);
        });
      }
    } else if (table === 'classes') {
      if (Array.isArray(memoryStore.users)) {
        memoryStore.users.forEach((u) => {
          if (Array.isArray(u.classIds)) u.classIds = u.classIds.filter((cid) => cid !== id);
        });
      }
    }

    let supabaseWarning = null;
    if (isSupabaseConfigured && supabase) {
      const { error } = await supabase.from(config.supabaseTable).delete().eq('id', id);
      if (error?.code === 'PGRST205') {
        supabaseWarning = `Supabase table "${config.supabaseTable}" is not provisioned; deleted from backend memory only.`;
      }
    }

    broadcastDatabaseUpdate({ table, id: String(id), action: 'delete' });
    return sendSuccess(res, { id, deleted: true, supabaseWarning }, 'Record deleted successfully.');
  } catch (error) {
    return next(error);
  }
});

export default router;
