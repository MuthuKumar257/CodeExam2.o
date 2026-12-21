import { SubmissionService } from '../services/submissionService.js';
import { QuestionService } from '../services/questionService.js';
import { executeCodeInSandbox } from '../services/codeRunnerService.js';
import { executeCodeBatchInSandbox } from '../services/codeRunnerService.js';
import { getLanguageConfig } from '../services/codeRunnerService.js';
import { SessionService } from '../services/sessionService.js';
import { evaluateOutput, isHiddenTestCase } from '../services/scoringService.js';
import {
  isAssessmentResultsPublished,
  redactUnpublishedSessionForStudent,
  redactUnpublishedSubmissionForStudent,
} from '../services/resultPrivacyService.js';
import { memoryStore } from '../services/supabaseService.js';
import { randomUUID } from 'crypto';
import { isStudentUser } from '../middleware/authMiddleware.js';
import { sendSuccess, sendPaginated, sendError } from '../utils/response.js';

const MAX_SOURCE_CODE_BYTES = Math.max(1024, Number(process.env.MAX_SOURCE_CODE_BYTES || 65536));
const MAX_STDIN_BYTES = Math.max(1024, Number(process.env.MAX_STDIN_BYTES || 100000));
const MAX_ADHOC_TESTCASES = 50;

function validateCodeExecutionPayload({ submittedCode, input, testCases, timeLimitMs, memoryLimitMb }) {
  if (typeof submittedCode !== 'string') {
    return { error: 'Source code must be a string.', status: 400, code: 'INVALID_SOURCE_CODE' };
  }
  if (Buffer.byteLength(submittedCode, 'utf8') > MAX_SOURCE_CODE_BYTES) {
    return {
      error: `Source code exceeds maximum allowed size (${Math.round(MAX_SOURCE_CODE_BYTES / 1024)} KB).`,
      status: 413,
      code: 'SOURCE_CODE_TOO_LARGE',
    };
  }
  if (input !== undefined && input !== null) {
    if (typeof input !== 'string') {
      return { error: 'Standard input must be a string.', status: 400, code: 'INVALID_INPUT' };
    }
    if (Buffer.byteLength(input, 'utf8') > MAX_STDIN_BYTES) {
      return { error: 'Standard input exceeds maximum allowed size.', status: 413, code: 'INPUT_TOO_LARGE' };
    }
  }
  if (Array.isArray(testCases) && testCases.length > MAX_ADHOC_TESTCASES) {
    return { error: `At most ${MAX_ADHOC_TESTCASES} test cases may be run at once.`, status: 400, code: 'TOO_MANY_TEST_CASES' };
  }
  const clampedTimeoutMs = Math.max(500, Math.min(Number(timeLimitMs) || 5000, 15000));
  const clampedMemoryMb = Math.max(32, Math.min(Number(memoryLimitMb) || 256, 512));
  return { clampedTimeoutMs, clampedMemoryMb };
}

async function verifyStudentExecutionContext({ user, testId, sessionId, questionId }) {
  if (!user || !isStudentUser(user)) return null;
  if (!sessionId && !testId) return null;

  let session = null;
  if (sessionId) {
    session = await SessionService.getSessionById(sessionId);
    if (!session) {
      return { error: 'Assessment session not found.', status: 404, code: 'SESSION_NOT_FOUND' };
    }
    const sessStudentId = String(session.student_id || session.candidateId || session.studentId || '');
    const sessStudentEmail = String(session.student_email || session.candidateEmail || '').toLowerCase();
    const userIds = [user.id, user.supabase_uid, user.auth_user_id].filter(Boolean).map(String);
    const userEmail = String(user.email || '').toLowerCase();
    const owns = (sessStudentId && userIds.includes(sessStudentId)) || (userEmail && sessStudentEmail === userEmail);
    if (!owns) {
      return { error: 'Access denied. Session belongs to another student.', status: 403, code: 'FORBIDDEN' };
    }
    const sessTestId = String(session.test_id || session.assessmentId || '');
    if (testId && sessTestId && sessTestId !== String(testId)) {
      return { error: 'Assessment attempt does not match this assessment.', status: 409, code: 'INVALID_ATTEMPT' };
    }
    const test = memoryStore.tests.find((t) => String(t.id) === String(sessTestId || testId)) || null;
    const canonical = SessionService.getCanonicalAttemptStatus(session, test);
    if (canonical === 'completed' || canonical === 'cancelled') {
      return { error: 'This assessment attempt is already finalized.', status: 409, code: 'ATTEMPT_ALREADY_FINALIZED' };
    }
    const sessionEndTime = session.end_time || session.endTime || session.test_end_time || session.testEndTime;
    if (canonical === 'expired' || (sessionEndTime && Date.now() >= new Date(sessionEndTime).getTime())) {
      return { error: 'Assessment attempt has expired.', status: 409, code: 'ATTEMPT_EXPIRED' };
    }
    if (questionId) {
      const allocatedList = session.allocated_question_ids || session.questionOrder;
      if (Array.isArray(allocatedList) && allocatedList.length > 0 && !allocatedList.map(String).includes(String(questionId))) {
        return { error: 'Access denied. This question was not allocated to your session.', status: 403, code: 'FORBIDDEN' };
      }
    }
  } else if (testId) {
    const test = memoryStore.tests.find((t) => String(t.id) === String(testId)) || null;
    if (test) {
      if (String(test.status || '').toUpperCase() === 'CANCELLED') {
        return { error: 'This assessment has been cancelled.', status: 409, code: 'ASSESSMENT_CANCELLED' };
      }
      const allowedCandidates = Array.isArray(test.candidateIds) ? test.candidateIds.map(String) : [];
      if (allowedCandidates.length > 0 && !allowedCandidates.includes(String(user.id))) {
        return { error: 'You are not assigned to this assessment.', status: 403, code: 'FORBIDDEN' };
      }
    }
  }
  return null;
}

function sanitizePublicExecutionMessage(msg) {
  if (!msg) return undefined;
  const str = String(msg);
  // Strip any accidental internal URL/host details from execution infrastructure errors
  if (/https?:\/\/[^\s]+/i.test(str) && !str.includes('error:')) {
    return 'Code execution sandbox is temporarily unavailable. Please try again shortly.';
  }
  return str;
}

function isPrivilegedViewer(user) {
  const role = String(user?.role || '').toUpperCase();
  return role === 'ADMIN' || role === 'FACULTY';
}

function hasPublishedAssessmentForQuestion(user, questionId) {
  const userIds = new Set(
    [user?.id, user?.supabase_uid, user?.auth_user_id].filter(Boolean).map(String)
  );
  const userEmail = String(user?.email || '').trim().toLowerCase();
  return (memoryStore.sessions || []).some((session) => {
    const ownerIds = [session.student_id, session.candidateId, session.studentId]
      .filter(Boolean)
      .map(String);
    const ownerEmails = [session.student_email, session.candidateEmail]
      .filter(Boolean)
      .map((email) => String(email).trim().toLowerCase());
    const ownsSession =
      ownerIds.some((ownerId) => userIds.has(ownerId) || (userEmail && ownerId.toLowerCase() === userEmail)) ||
      (userEmail && ownerEmails.includes(userEmail));
    if (!ownsSession) return false;

    const assessmentId = session.test_id || session.assessmentId || session.assessment_id;
    const assessment = memoryStore.tests.find((item) => String(item.id) === String(assessmentId));
    if (!assessment || !isAssessmentResultsPublished(assessment)) return false;

    const storedAllocation = session.allocated_question_ids || session.questionOrder;
    const assessmentQuestionIds =
      assessment.question_ids ||
      assessment.questionIds ||
      (Array.isArray(assessment.questions)
        ? assessment.questions.map((question) => (typeof question === 'string' ? question : question?.id))
        : []);
    const questionIds = Array.isArray(storedAllocation) && storedAllocation.length > 0
      ? storedAllocation
      : assessmentQuestionIds;
    return Array.isArray(questionIds) && questionIds.map(String).includes(String(questionId));
  });
}

function sanitizeTestCaseResultForViewer(result, privileged) {
  if (!result || typeof result !== 'object') return result;
  const hidden = isHiddenTestCase(result);
  if (privileged || !hidden) return result;

  const {
    marks: _m,
    points: _p,
    weight: _w,
    max_marks: _mm,
    maxMarks: _mM,
    marks_awarded: _ma,
    marksAwarded: _mA,
    individual_marks: _im,
    awarded_marks: _am,
    ...rest
  } = result;

  return {
    ...rest,
    input: '[Hidden]',
    ...(rest.expected_output !== undefined ? { expected_output: '[Hidden]' } : {}),
    ...(rest.expectedOutput !== undefined ? { expectedOutput: '[Concealed]' } : {}),
    ...(rest.actual_output !== undefined ? { actual_output: rest.passed ? '[Matched]' : '[Mismatch]' } : {}),
    ...(rest.actualOutput !== undefined ? { actualOutput: '[Concealed]' } : {}),
  };
}

function sanitizeSubmissionForViewer(submission, user) {
  if (!submission || typeof submission !== 'object') return submission;
  const privileged = isPrivilegedViewer(user);
  if (privileged) return submission;

  return {
    ...submission,
    ...(Array.isArray(submission.testcase_results)
      ? { testcase_results: submission.testcase_results.map((r) => sanitizeTestCaseResultForViewer(r, false)) }
      : {}),
    ...(Array.isArray(submission.results)
      ? { results: submission.results.map((r) => sanitizeTestCaseResultForViewer(r, false)) }
      : {}),
  };
}

export class SubmissionController {
  static async getSubmissions(req, res, next) {
    try {
      const { test_id, testId, student_id, studentId, page = 1, limit = 50 } = req.query;
      const targetTest = test_id || testId;
      const requestedStudent = student_id || studentId;
      const isStudent = isStudentUser(req.user);
      if (req.user && !isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }

      let targetStudent = requestedStudent;
      if (isStudent) {
        if (requestedStudent && requestedStudent !== req.user.id && requestedStudent !== req.user.email) {
          return sendError(res, 'Access denied. You can only view your own submissions.', 403, 'FORBIDDEN', req.requestId);
        }
        targetStudent = req.user.id;
      }

      const p = Math.max(1, Number(page));
      const l = Math.max(1, Number(limit));

      let list = memoryStore.submissions;
      if (targetTest) list = list.filter((s) => s.test_id === targetTest || s.assessmentId === targetTest);
      if (targetStudent) list = list.filter((s) => s.student_id === targetStudent || s.candidateId === targetStudent);

      const total = list.length;
      const paginated = list
        .slice((p - 1) * l, (p - 1) * l + l)
        .map((sub) => {
          const sanitized = sanitizeSubmissionForViewer(sub, req.user);
          return isStudent ? redactUnpublishedSubmissionForStudent(sanitized) : sanitized;
        });
      return sendPaginated(res, paginated, { page: p, limit: l, total, hasMore: p * l < total }, 'Submissions retrieved.');
    } catch (err) {
      return sendError(res, 'Unable to fetch data from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }
  static async runCode(req, res, next) {
    try {
      const {
        language,
        code,
        sourceCode,
        input,
        testCases,
        questionId,
        question_id,
        testId,
        test_id,
        assessmentId,
        sessionId,
        session_id,
        comparisonMode,
        timeLimitMs,
        memoryLimitMb,
      } = req.body;
      const submittedCode = code ?? sourceCode;
      if (!language || submittedCode === undefined || submittedCode === null) {
        return sendError(res, 'Language and code are required.', 400, 'MISSING_FIELDS');
      }
      const payloadCheck = validateCodeExecutionPayload({
        submittedCode,
        input,
        testCases,
        timeLimitMs,
        memoryLimitMb,
      });
      if (payloadCheck.error) {
        return sendError(res, payloadCheck.error, payloadCheck.status, payloadCheck.code, req.requestId);
      }

      const { language: normalizedLanguage, config: languageConfig } = getLanguageConfig(language);
      const targetQuestionId = questionId || question_id;
      const targetTestId = testId || test_id || assessmentId;
      const targetSessionId = sessionId || session_id;

      const accessError = await verifyStudentExecutionContext({
        user: req.user,
        testId: targetTestId,
        sessionId: targetSessionId,
        questionId: targetQuestionId,
      });
      if (accessError) {
        return sendError(res, accessError.error, accessError.status, accessError.code, req.requestId);
      }

      let resolvedCases = Array.isArray(testCases) ? testCases : null;
      let effectiveComparisonMode = comparisonMode;
      const hasExplicitCustomInput = input !== undefined && !Array.isArray(testCases);
      const maskUnpublishedAssessmentResults =
        isStudentUser(req.user) &&
        targetQuestionId &&
        !hasPublishedAssessmentForQuestion(req.user, targetQuestionId);

      if (targetQuestionId && !hasExplicitCustomInput) {
        const dbCases = await QuestionService.getAllTestcasesForEvaluation(targetQuestionId);
        if (dbCases.length > 0) {
          resolvedCases = dbCases;
        }
        if (!effectiveComparisonMode) {
          const q = await QuestionService.getQuestionById(targetQuestionId, 'FACULTY');
          effectiveComparisonMode = q?.comparisonMode || q?.comparison_mode || 'TRIM_WHITESPACE';
        }
      }

      if (Array.isArray(resolvedCases)) {
        if (resolvedCases.length === 0) {
          return sendError(res, 'At least one test case is required to evaluate code.', 400, 'MISSING_TEST_CASES', req.requestId);
        }
        const batch = await executeCodeBatchInSandbox(
          normalizedLanguage,
          submittedCode,
          resolvedCases,
          payloadCheck.clampedTimeoutMs,
          payloadCheck.clampedMemoryMb
        );
        const results = batch.results.map((result, index) => {
          const testCase = resolvedCases[index] || {};
          const expected = testCase.expectedOutput ?? testCase.expected_output ?? testCase.output ?? '';
          const isPublic = !isHiddenTestCase(testCase);
          return {
            id: testCase.id || `tc-${index}`,
            passed: result.success && evaluateOutput(result.stdout, expected, effectiveComparisonMode),
            input: isPublic ? testCase.input ?? '' : '[Concealed]',
            expectedOutput: isPublic ? expected : '[Concealed]',
            actualOutput: isPublic ? result.stdout ?? '' : '[Concealed]',
            isPublic,
            error: sanitizePublicExecutionMessage(result.stderr) || undefined,
            executionStatus: result.status,
            executionTime: result.executionTime ?? 0,
            memoryUsageMb: result.memoryUsageMb ?? 0,
          };
        });
        const visibleResults = maskUnpublishedAssessmentResults
          ? results.filter((result) => result.isPublic)
          : results;
        const passed = visibleResults.filter((result) => result.passed).length;
        const isToolchainUnavailable = batch.results.some((result) => result.status === 'compiler_unavailable');
        const hasCompilationError = batch.results.some((result) => result.status === 'compilation_error');
        const visibleExecutionResults = maskUnpublishedAssessmentResults
          ? visibleResults.map((result) =>
              batch.results[results.indexOf(result)] || {}
            )
          : batch.results;
        const hasTimeLimitExceeded = visibleExecutionResults.some((result) => result.status === 'time_limit_exceeded');
        const hasMemoryLimitExceeded = visibleExecutionResults.some((result) => result.status === 'memory_limit_exceeded');
        const hasRuntimeError = visibleExecutionResults.some((result) =>
          result.status === 'runtime_error' || result.status === 'output_limit_exceeded' || result.status === 'memory_limit_exceeded'
        );
        const firstRuntimeError = sanitizePublicExecutionMessage(
          visibleExecutionResults.find((result) =>
            result.status === 'runtime_error' ||
            result.status === 'output_limit_exceeded' ||
            result.status === 'memory_limit_exceeded' ||
            result.status === 'time_limit_exceeded'
          )?.stderr
        );
        const firstCompilationError = batch.results.find((result) =>
          result.status === 'compilation_error'
        )?.stderr;
        const passedCount = (hasCompilationError || isToolchainUnavailable) ? 0 : passed;
        const totalCount = visibleResults.length;
        const statusLabel = isToolchainUnavailable
          ? 'Compiler Unavailable'
          : hasCompilationError
            ? 'Compilation Error'
            : hasTimeLimitExceeded
              ? 'Time Limit Exceeded'
              : hasMemoryLimitExceeded
                ? 'Memory Limit Exceeded'
                : hasRuntimeError
                  ? 'Runtime Error'
                  : maskUnpublishedAssessmentResults && totalCount === 0
                    ? 'Executed'
                    : (passedCount === totalCount && totalCount > 0 ? 'Accepted' : 'Wrong Answer');
        const firstVisiblePublicOutput = visibleResults.find((r) => r.isPublic && r.actualOutput !== '[Concealed]')?.actualOutput ?? '';
        return sendSuccess(res, {
          status: statusLabel,
          stdout: firstVisiblePublicOutput,
          compilationStatus: isToolchainUnavailable
            ? 'unavailable'
            : hasCompilationError
              ? 'failed'
              : languageConfig.isCompiled
                ? 'completed'
                : 'not_required',
          compilationError: batch.compileError || firstCompilationError,
          executionStatus: isToolchainUnavailable
            ? 'unavailable'
            : hasTimeLimitExceeded
              ? 'time_limit_exceeded'
              : hasMemoryLimitExceeded
                ? 'memory_limit_exceeded'
                : hasCompilationError
                  ? 'not_started'
                  : hasRuntimeError
                    ? 'runtime_error'
                    : 'completed',
          runtimeError: firstRuntimeError,
          stderr: batch.compileError || firstCompilationError || firstRuntimeError || sanitizePublicExecutionMessage(batch.toolchainError),
          language: batch.language,
          testCasesPassed: passedCount,
          totalTestCases: totalCount,
          testCaseResults: visibleResults,
          executionTimeMs: batch.metrics.executionTime ?? 0,
          memoryUsageMb: batch.metrics.memoryUsageMb ?? 0,
          memoryKb: batch.metrics.memoryKb ?? 0,
          metrics: batch.metrics,
          toolchainError: sanitizePublicExecutionMessage(batch.toolchainError),
        });
      }

      const result = await executeCodeInSandbox(
        normalizedLanguage,
        submittedCode,
        input ?? '',
        payloadCheck.clampedTimeoutMs,
        payloadCheck.clampedMemoryMb
      );
      const expectedOutput = req.body.expectedOutput;
      const sanitizedError = sanitizePublicExecutionMessage(result.stderr);
      const status = !result.success
        ? result.status === 'compiler_unavailable'
          ? 'Compiler Unavailable'
          : result.status === 'compilation_error'
            ? 'Compilation Error'
            : result.status === 'time_limit_exceeded'
              ? 'Time Limit Exceeded'
              : result.status === 'memory_limit_exceeded'
                ? 'Memory Limit Exceeded'
                : 'Runtime Error'
        : expectedOutput !== undefined && !evaluateOutput(result.stdout, expectedOutput, comparisonMode)
          ? 'Wrong Answer'
          : 'Passed';
      return sendSuccess(res, {
        status,
        compilationStatus: result.status === 'compilation_error'
          ? 'failed'
          : result.status === 'compiler_unavailable'
            ? 'unavailable'
            : languageConfig.isCompiled
              ? 'completed'
              : 'not_required',
        compilationError: result.status === 'compilation_error' ? sanitizedError : undefined,
        executionStatus: result.status || (result.success ? 'completed' : 'runtime_error'),
        input: input ?? '',
        yourOutput: result.stdout ?? '',
        stdout: result.stdout ?? '',
        expectedOutput,
        executionTimeMs: result.executionTime ?? 0,
        memoryUsageMb: result.memoryUsageMb ?? 0,
        memoryKb: result.memoryKb ?? 0,
        error: sanitizedError || undefined,
        stderr: sanitizedError || undefined,
      });
    } catch (err) {
      next(err);
    }
  }

  static async getCompilerStatus(req, res, next) {
    try {
      const { auditToolchains } = await import('../services/compilerRegistry.js');
      const toolchains = await auditToolchains();
      return sendSuccess(res, { toolchains }, 'Toolchain status retrieved successfully.');
    } catch (err) {
      next(err);
    }
  }

  static async submitCode(req, res, next) {
    try {
      const { test_id, testId, question_id, questionId, session_id, sessionId, code, sourceCode, language, student_id, studentId, submission_id, submissionId } = req.body;

      const targetTestId = test_id || testId || req.body.assessmentId;
      const targetQuestionId = question_id || questionId;
      const targetSessionId = session_id || sessionId;
      const requestedStudentId = student_id || studentId;
      const isStudent = isStudentUser(req.user);
      if (req.user && !isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }

      let targetStudentId = requestedStudentId || req.user?.id;
      let studentName = req.user?.name || req.body.student_name || 'Student';

      if (isStudent) {
        if (requestedStudentId && requestedStudentId !== req.user.id && requestedStudentId !== req.user.email) {
          return sendError(res, 'Access denied. You cannot submit code for another student.', 403, 'FORBIDDEN', req.requestId);
        }
        targetStudentId = req.user.id;
        studentName = req.user.name || 'Student';
      }

      const submittedCode = code ?? sourceCode;
      if (!targetTestId || !targetQuestionId || submittedCode === undefined || submittedCode === null || !language) {
        return sendError(res, 'Missing required fields (testId, questionId, code).', 400, 'MISSING_FIELDS');
      }
      const payloadCheck = validateCodeExecutionPayload({
        submittedCode,
        timeLimitMs: req.body.timeLimitMs,
        memoryLimitMb: req.body.memoryLimitMb,
      });
      if (payloadCheck.error) {
        return sendError(res, payloadCheck.error, payloadCheck.status, payloadCheck.code, req.requestId);
      }
      const { language: normalizedLanguage } = getLanguageConfig(language);

      if (!targetStudentId) {
        return sendError(res, 'Student ID is required.', 400, 'MISSING_STUDENT_ID');
      }
      if (targetSessionId) {
        if (!SessionService.isValidSessionId(targetSessionId)) {
          return sendError(
            res,
            'Invalid assessment session identifier. Proctoring event IDs cannot be used as session IDs.',
            400,
            'INVALID_SESSION_ID',
            req.requestId
          );
        }
        const session = await SessionService.getSessionById(targetSessionId);
        if (!session && isStudent) {
          return sendError(res, 'Assessment session not found.', 404, 'SESSION_NOT_FOUND', req.requestId);
        }
        if (session) {
          const sessStudentId = session.student_id || session.candidateId || session.studentId;
          const sessTestId = session.test_id || session.assessmentId || session.testId;
          if (sessStudentId && sessStudentId !== targetStudentId) {
            return sendError(res, 'Assessment attempt belongs to another student.', 409, 'INVALID_ATTEMPT');
          }
          if (sessTestId && sessTestId !== targetTestId) {
            return sendError(res, 'Assessment attempt does not match this assessment.', 409, 'INVALID_ATTEMPT');
          }
          if (isStudent) {
            const allocatedList = session.allocated_question_ids || session.questionOrder;
            if (Array.isArray(allocatedList) && allocatedList.length > 0 && !allocatedList.map(String).includes(String(targetQuestionId))) {
              return sendError(res, 'Access denied. This question was not allocated to your session.', 403, 'FORBIDDEN', req.requestId);
            }
          }
          const test = memoryStore.tests.find((t) => String(t.id) === String(targetTestId)) || null;
          const canonical = SessionService.getCanonicalAttemptStatus(session, test);
          if (canonical === 'completed' || canonical === 'cancelled') {
            return sendError(res, 'This assessment attempt has already been submitted.', 409, 'ATTEMPT_ALREADY_FINALIZED');
          }
          const sessionEndTime = session.end_time || session.endTime || session.test_end_time || session.testEndTime;
          if (canonical === 'expired' || (sessionEndTime && Date.now() >= new Date(sessionEndTime).getTime())) {
            return sendError(res, 'Assessment attempt has expired.', 409, 'ATTEMPT_EXPIRED');
          }
        }
      }

      const submission = await SubmissionService.submitQuestionCode({
        studentId: targetStudentId,
        studentName,
        testId: targetTestId,
        questionId: targetQuestionId,
        sessionId: targetSessionId,
        code: submittedCode,
        language: normalizedLanguage,
        submissionId: submission_id || submissionId || randomUUID(),
        timeLimitMs: payloadCheck.clampedTimeoutMs,
        memoryLimitMb: payloadCheck.clampedMemoryMb,
      });

      const isToolchainUnavailable = submission.resultStatus === 'COMPILER_UNAVAILABLE' || submission.status === 'COMPILER_UNAVAILABLE';
      const isCompilationError = submission.resultStatus === 'COMPILATION_ERROR' || submission.status === 'COMPILATION_ERROR';
      const isTimeLimit = submission.resultStatus === 'TIME_LIMIT_EXCEEDED';
      const isMemoryLimit = submission.resultStatus === 'MEMORY_LIMIT_EXCEEDED';
      const isRuntimeError = submission.resultStatus === 'RUNTIME_ERROR';

      const statusLabel = isToolchainUnavailable
        ? 'Compiler Unavailable'
        : isCompilationError
          ? 'Compilation Error'
          : isTimeLimit
            ? 'Time Limit Exceeded'
            : isMemoryLimit
              ? 'Memory Limit Exceeded'
              : isRuntimeError
                ? 'Runtime Error'
                : (submission.passed_count === submission.total_testcases && submission.total_testcases > 0 ? 'Accepted' : 'Wrong Answer');

      const firstError = submission.testcase_results.find((r) => r.error)?.error || null;
      const privileged = isPrivilegedViewer(req.user);
      const sanitizedSubmission = sanitizeSubmissionForViewer(submission, req.user);
      const updatedSession = targetSessionId
        ? memoryStore.sessions.find((s) => s.id === targetSessionId) || null
        : null;
      const resultsPublished = isAssessmentResultsPublished(
        memoryStore.tests.find((test) => String(test.id) === String(targetTestId))
      );

      try {
        const { broadcastDatabaseUpdate } = await import('../websocket/testSocket.js');
        broadcastDatabaseUpdate({ table: 'submissions', id: submission.id, data: sanitizedSubmission, action: 'save' });
        if (updatedSession) {
          broadcastDatabaseUpdate({ table: 'sessions', id: updatedSession.id, data: updatedSession, action: 'save' });
        }
      } catch {}

      const execResult = {
        status: statusLabel,
        compilationStatus: submission.compilationStatus,
        compilationError: submission.compilationError || undefined,
        executionStatus: submission.executionStatus,
        runtimeError: firstError || undefined,
        score: submission.score,
        marks: submission.score,
        maxScore: submission.max_score,
        maxMarks: submission.max_score,
        testCasesPassed: submission.passed_count,
        totalTestCases: submission.total_testcases,
        hiddenTestCasesPassed: submission.hidden_passed_count,
        hiddenTotalTestCases: submission.hidden_total_count,
        executionTimeMs: submission.executionTime ?? 0,
        memoryUsageMb: submission.memoryUsageMb ?? 0,
        memoryKb: submission.memoryKb ?? 0,
        stderr: submission.compilationError || firstError || undefined,
        testCaseResults: submission.testcase_results.map((result) => {
          const isHidden = isHiddenTestCase(result);
          const base = {
            id: result.testcase_id,
            passed: result.passed,
            input: isHidden ? '[Hidden]' : result.input,
            expectedOutput: isHidden ? '[Hidden]' : result.expected_output,
            actualOutput: isHidden ? (result.passed ? '[Matched]' : '[Mismatch]') : result.actual_output,
            isPublic: !isHidden,
            error: result.error,
            executionStatus: result.execution_status,
            executionTime: result.execution_time,
          };
          if (privileged || !isHidden) {
            return {
              ...base,
              ...(result.marks_awarded !== undefined ? { marksAwarded: result.marks_awarded } : {}),
              ...(result.max_marks !== undefined ? { maxMarks: result.max_marks } : {}),
            };
          }
          return base;
        }),
      };
      if (isStudent && !resultsPublished) {
        return sendSuccess(res, {
          submissionId: submission.submission_id,
          status: 'Submitted',
          resultStatus: 'PENDING_PUBLICATION',
          resultsPublished: false,
          submission: redactUnpublishedSubmissionForStudent(sanitizedSubmission),
          session: updatedSession ? redactUnpublishedSessionForStudent(updatedSession) : null,
          execResult: {
            status: 'Submitted',
            resultsPublished: false,
            message: 'Results will be available after publication.',
          },
        }, 'Submission recorded. Results are pending publication.', 201);
      }

      return sendSuccess(res, {
        submissionId: submission.submission_id,
        status: statusLabel,
        resultStatus: submission.resultStatus,
        resultsPublished,
        passedTestCases: submission.passed_count,
        totalTestCases: submission.total_testcases,
        hiddenTestCasesPassed: submission.hidden_passed_count,
        hiddenTotalTestCases: submission.hidden_total_count,
        score: submission.score,
        marks: submission.score,
        maxScore: submission.max_score,
        maxMarks: submission.max_score,
        executionTime: submission.executionTime ?? 0,
        executionTimeMs: submission.executionTime ?? 0,
        memoryUsageMb: submission.memoryUsageMb ?? 0,
        memoryKb: submission.memoryKb ?? 0,
        results: sanitizedSubmission.testcase_results,
        submission: sanitizedSubmission,
        session: updatedSession,
        execResult,
      }, 'Submission processed successfully.', 201);
    } catch (err) {
      next(err);
    }
  }

  static async getSubmissionById(req, res, next) {
    try {
      const sub = await SubmissionService.getSubmissionById(req.params.id);
      if (!sub) {
        return sendError(res, 'Submission not found.', 404, 'NOT_FOUND');
      }
      const isStudent = isStudentUser(req.user);
      if (req.user && !isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      if (isStudent) {
        const ownerId = sub.student_id || sub.candidateId;
        const ownerEmail = sub.student_email || sub.candidateEmail;
        if (ownerId !== req.user.id && ownerEmail !== req.user.email) {
          return sendError(res, 'Access denied. You can only view your own submission.', 403, 'FORBIDDEN', req.requestId);
        }
      }
      const sanitized = sanitizeSubmissionForViewer(sub, req.user);
      return sendSuccess(res, isStudent ? redactUnpublishedSubmissionForStudent(sanitized) : sanitized);
    } catch (err) {
      next(err);
    }
  }

  static async getTestSubmissions(req, res, next) {
    try {
      let list = await SubmissionService.getTestSubmissions(req.params.testId);
      const isStudent = isStudentUser(req.user);
      if (req.user && !isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      if (isStudent) {
        list = list.filter((s) => s.student_id === req.user.id || s.candidateId === req.user.id);
      }
      return sendSuccess(
        res,
        list.map((sub) => {
          const sanitized = sanitizeSubmissionForViewer(sub, req.user);
          return isStudent ? redactUnpublishedSubmissionForStudent(sanitized) : sanitized;
        })
      );
    } catch (err) {
      next(err);
    }
  }

  static async getStudentSubmissions(req, res, next) {
    try {
      const isStudent = isStudentUser(req.user);
      if (req.user && !isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      if (isStudent && req.params.studentId !== req.user.id && req.params.studentId !== req.user.email) {
        return sendError(res, 'Access denied. You can only view your own submissions.', 403, 'FORBIDDEN', req.requestId);
      }
      const list = await SubmissionService.getStudentSubmissions(req.params.studentId, req.query.testId);
      return sendSuccess(
        res,
        list.map((sub) => {
          const sanitized = sanitizeSubmissionForViewer(sub, req.user);
          return isStudent ? redactUnpublishedSubmissionForStudent(sanitized) : sanitized;
        })
      );
    } catch (err) {
      next(err);
    }
  }
}
