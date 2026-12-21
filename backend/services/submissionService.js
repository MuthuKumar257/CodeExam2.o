import { memoryStore, supabase, isSupabaseConfigured, persistRecordToSupabase, savePersistentStore } from './supabaseService.js';
import { SessionService } from './sessionService.js';
import { QuestionService } from './questionService.js';
import { executeCodeInSandbox } from './codeRunnerService.js';
import { executeCodeBatchInSandbox, getLanguageConfig } from './codeRunnerService.js';
import {
  calculateTestCaseBasedScore,
  resolveHiddenTestCaseWeights,
  getAuthoritativeQuestionMaxMarks,
  getAuthoritativeAssessmentMaxMarks,
  roundMarks,
  isHiddenTestCase,
  evaluateOutput,
} from './scoringService.js';
import { logger } from '../utils/logger.js';
import { createHash, randomUUID } from 'crypto';

let supabaseSubmissionsAvailable = Boolean(isSupabaseConfigured && supabase);

export class SubmissionService {
  static inFlight = new Map();

  static async submitQuestionCode({
    studentId,
    studentName = 'Student',
    testId,
    questionId,
    sessionId,
    code,
    language = 'javascript',
    submissionId = randomUUID(),
    timeLimitMs = 5000,
    memoryLimitMb = 256,
  }) {
    const { language: normalizedLanguage } = getLanguageConfig(language);
    const requestFingerprint = createHash('sha256')
      .update(JSON.stringify([studentId, testId, questionId, sessionId, normalizedLanguage, code]))
      .digest('hex');
    const requestKey = `${submissionId}:${requestFingerprint}`;
    const pending = this.inFlight.get(requestKey);
    if (pending) return pending;

    const execution = this.processSubmission({
      studentId,
      studentName,
      testId,
      questionId,
      sessionId,
      code,
      language: normalizedLanguage,
      submissionId,
      timeLimitMs,
      memoryLimitMb,
    });
    this.inFlight.set(requestKey, execution);
    try {
      return await execution;
    } finally {
      this.inFlight.delete(requestKey);
    }
  }

  static async processSubmission({
    studentId,
    studentName,
    testId,
    questionId,
    sessionId,
    code,
    language,
    submissionId,
    timeLimitMs = 5000,
    memoryLimitMb = 256,
  }) {
    const requestStarted = Date.now();
    if (sessionId && !SessionService.isValidSessionId(sessionId)) {
      const err = new Error('Invalid assessment session ID.');
      err.statusCode = 400;
      err.errorCode = 'INVALID_SESSION_ID';
      throw err;
    }
    const question = await QuestionService.getQuestionById(questionId, 'FACULTY');
    if (!question) {
      const err = new Error('Question not found.');
      err.statusCode = 404;
      err.errorCode = 'QUESTION_NOT_FOUND';
      throw err;
    }
    const { config: languageConfig } = getLanguageConfig(language);

    const testcases = await QuestionService.getAllTestcasesForEvaluation(questionId);
    if (testcases.length === 0) {
      const err = new Error('No test cases are configured for this question.');
      err.statusCode = 400;
      err.errorCode = 'MISSING_TEST_CASES';
      throw err;
    }
    const totalCount = testcases.length;
    const comparisonMode = question.comparisonMode || question.comparison_mode || 'TRIM_WHITESPACE';

    const test = testId ? memoryStore.tests.find((t) => t.id === testId) : null;
    const isEqualMarks = test ? Boolean(test.is_equal_marks ?? test.isEqualMarks ?? false) : false;
    const questionMarks = getAuthoritativeQuestionMaxMarks(question, testcases, test);
    const { weights: testcaseWeights, effectiveMaxMarks } = resolveHiddenTestCaseWeights({
      testcases,
      totalQuestionMarks: questionMarks,
    });

    const testcaseResults = [];
    let passedCount = 0;
    const executionStarted = Date.now();
    const batch = await executeCodeBatchInSandbox(language, code, testcases, timeLimitMs, memoryLimitMb);
    const hasCompilationError = batch.results.some((result) => result.status === 'compilation_error');
    const isToolchainUnavailable = batch.results.some((result) => result.status === 'compiler_unavailable');

    if (isToolchainUnavailable) {
      const sandboxErr = new Error(
        'Code execution sandbox is temporarily unavailable. Your previous answers and marks have been preserved.'
      );
      sandboxErr.statusCode = 503;
      sandboxErr.errorCode = 'EXECUTION_SERVICE_UNAVAILABLE';
      throw sandboxErr;
    }

    const hasTimeLimitExceeded = batch.results.some((result) => result.status === 'time_limit_exceeded');
    const hasMemoryLimitExceeded = batch.results.some((result) => result.status === 'memory_limit_exceeded');
    const hasRuntimeError = batch.results.some((result) =>
      result.status === 'runtime_error' ||
      result.status === 'output_limit_exceeded' ||
      result.status === 'memory_limit_exceeded'
    );

    for (let i = 0; i < testcases.length; i++) {
      const tc = testcases[i];
      const runResult = batch.results[i] || {};
      const isHidden = isHiddenTestCase(tc);
      const isPassed = !hasCompilationError &&
        !isToolchainUnavailable &&
        runResult.success &&
        evaluateOutput(runResult.stdout, tc.expected_output, comparisonMode);

      if (isPassed) {
        passedCount++;
      }

      const tcWeight = testcaseWeights[i] || 0;
      const marksAwarded = isPassed && !hasRuntimeError && !hasCompilationError && !hasTimeLimitExceeded && !isToolchainUnavailable
        ? tcWeight
        : 0;

      testcaseResults.push({
        testcase_id: tc.id,
        index: i + 1,
        is_hidden: isHidden,
        passed: isPassed,
        execution_status: runResult.status || 'runtime_error',
        input: isHidden ? '[Hidden]' : tc.input,
        expected_output: isHidden ? '[Hidden]' : tc.expected_output,
        actual_output: isHidden ? (isPassed ? '[Matched]' : '[Mismatch]') : runResult.stdout,
        error: runResult.stderr || null,
        execution_time: runResult.executionTime || 0,
        memory_kb: runResult.memoryKb || 0,
        memory_usage_mb: runResult.memoryUsageMb || 0,
        marks_awarded: roundMarks(marksAwarded),
        max_marks: roundMarks(tcWeight),
      });
    }

    if (hasCompilationError || isToolchainUnavailable) {
      passedCount = 0;
    }

    let score = 0;
    let maxScore = effectiveMaxMarks;
    let hiddenPassedCount = 0;
    let hiddenTotalCount = testcases.filter(isHiddenTestCase).length;

    if (!hasCompilationError && !isToolchainUnavailable && !hasRuntimeError && !hasTimeLimitExceeded) {
      const tcBased = calculateTestCaseBasedScore({
        testcases,
        testcaseResults,
        totalQuestionMarks: questionMarks,
      });
      score = tcBased.score;
      maxScore = tcBased.maxScore;
      hiddenPassedCount = tcBased.hiddenPassedCount;
      hiddenTotalCount = tcBased.hiddenTotalCount;
    }

    const calculatedStatus = isToolchainUnavailable
      ? 'COMPILER_UNAVAILABLE'
      : hasCompilationError
        ? 'COMPILATION_ERROR'
        : hasTimeLimitExceeded
          ? 'TIME_LIMIT_EXCEEDED'
          : hasMemoryLimitExceeded
            ? 'MEMORY_LIMIT_EXCEEDED'
            : hasRuntimeError
              ? 'RUNTIME_ERROR'
              : (passedCount === totalCount && totalCount > 0 ? 'ACCEPTED' : (passedCount > 0 ? 'PARTIAL' : 'WRONG_ANSWER'));
    const compilationStatus = isToolchainUnavailable
      ? 'unavailable'
      : hasCompilationError
        ? 'failed'
        : languageConfig.isCompiled
          ? 'completed'
          : 'not_required';
    const executionStatus = hasTimeLimitExceeded
      ? 'time_limit_exceeded'
      : hasMemoryLimitExceeded
        ? 'memory_limit_exceeded'
        : hasRuntimeError
          ? 'runtime_error'
          : 'completed';

    const newSubmission = {
      id: submissionId,
      submission_id: submissionId,
      student_id: studentId,
      student_name: studentName,
      test_id: testId,
      question_id: questionId,
      question_title: question.title,
      session_id: sessionId,
      code,
      language,
      testcase_results: testcaseResults,
      passed_count: passedCount,
      total_testcases: totalCount,
      hidden_passed_count: hiddenPassedCount,
      hidden_total_count: hiddenTotalCount,
      score,
      awarded_marks: score,
      max_score: maxScore,
      is_equal_marks: isEqualMarks,
      status: calculatedStatus,
      resultStatus: calculatedStatus,
      compilationStatus,
      compilationError: hasCompilationError
        ? batch.results.find((result) => result.status === 'compilation_error')?.stderr
        : undefined,
      executionStatus,
      executionTime: batch.metrics.executionTime,
      memoryUsageMb: batch.metrics.memoryUsageMb ?? 0,
      memoryKb: batch.metrics.memoryKb ?? 0,
      submitted_at: new Date().toISOString(),
      execution_metrics: {
        requestTime: executionStarted - requestStarted,
        queueTime: 0,
        compileTime: batch.metrics.compileTime,
        executionTime: batch.metrics.executionTime,
        memoryUsageMb: batch.metrics.memoryUsageMb ?? 0,
        memoryKb: batch.metrics.memoryKb ?? 0,
        executionEngine: batch.metrics.executionEngine || 'sandbox',
        databaseTime: 0,
        totalTime: Date.now() - requestStarted,
      },
    };

    // Rule: Keep latest submission for scoring.
    // Replace prior submission for (student_id, test_id, question_id) in memoryStore.submissions
    const existingIndex = memoryStore.submissions.findIndex(
      (s) => s.student_id === studentId && s.test_id === testId && s.question_id === questionId
    );

    if (existingIndex !== -1) {
      memoryStore.submissions[existingIndex] = newSubmission;
    } else {
      memoryStore.submissions.push(newSubmission);
    }

    // Atomically recalculate session score:
    // Session score = SUM of scores for the latest submission of each allocated question in this test
    if (sessionId) {
      const session = memoryStore.sessions.find((s) => s.id === sessionId);
      if (session) {
        const allocatedList =
          Array.isArray(session.allocated_question_ids) && session.allocated_question_ids.length > 0
            ? session.allocated_question_ids
            : Array.isArray(session.questionOrder) && session.questionOrder.length > 0
            ? session.questionOrder
            : null;
        const allocatedSet = allocatedList ? new Set(allocatedList.map(String)) : null;

        const studentTestSubmissions = memoryStore.submissions.filter(
          (s) => s.student_id === studentId && s.test_id === testId
        );
        const questionScoreMap = new Map();
        for (const sub of studentTestSubmissions) {
          if (allocatedSet && !allocatedSet.has(String(sub.question_id))) continue;
          questionScoreMap.set(sub.question_id, Number(sub.score || 0));
        }

        let totalSessionScore = 0;
        for (const sScore of questionScoreMap.values()) {
          totalSessionScore += sScore;
        }

        // Determine authoritative maximum marks from allocated questions
        const assessmentTotalMarks = test
          ? getAuthoritativeAssessmentMaxMarks(test, memoryStore.questions, memoryStore.testcases, allocatedList)
          : roundMarks(session.total_marks || 100);

        session.score = Math.min(roundMarks(totalSessionScore), assessmentTotalMarks);
        session.total_marks = assessmentTotalMarks;
        session.percentage = session.total_marks > 0
          ? roundMarks((session.score / session.total_marks) * 100)
          : 0;
        session.updated_at = new Date().toISOString();
        logger.info(`Updated session ${sessionId} total score to: ${session.score}/${session.total_marks} (${session.percentage}%)`);

        if (isSupabaseConfigured && supabase) {
          try {
            await persistRecordToSupabase(
              'attempts',
              SessionService.buildSessionPersistenceRow(session, 'attempts'),
              { onConflict: 'id', fallbackTable: 'sessions' }
            );
            await persistRecordToSupabase(
              'sessions',
              SessionService.buildSessionPersistenceRow(session, 'sessions'),
              { onConflict: 'id' }
            ).catch(() => {});
          } catch (sessionErr) {
            logger.warn('Failed to update session score in Supabase:', sessionErr.message);
          }
        }
      }
    }

    if (isSupabaseConfigured && supabase) {
      const databaseStarted = Date.now();
      try {
        // Guarantee parent attempt row exists before upserting submission with attempt_id FK
        if (newSubmission.session_id) {
          const parentSession = memoryStore.sessions.find((s) => String(s.id) === String(newSubmission.session_id));
          if (parentSession) {
            await persistRecordToSupabase(
              'attempts',
              SessionService.buildSessionPersistenceRow(parentSession, 'attempts'),
              { onConflict: 'id', fallbackTable: 'sessions' }
            ).catch((parentErr) => {
              logger.warn(`[Submission ${submissionId}] Parent attempt pre-sync notice:`, parentErr.message);
            });
          }
        }

        const sbSubmissionRow = {
          id: newSubmission.id,
          attempt_id: newSubmission.session_id || null,
          session_id: newSubmission.session_id || null,
          test_id: newSubmission.test_id,
          assessment_id: newSubmission.test_id,
          student_id: newSubmission.student_id,
          question_id: newSubmission.question_id,
          language: newSubmission.language,
          source_code: newSubmission.code,
          status: newSubmission.status,
          score: newSubmission.score,
          max_score: newSubmission.max_score,
          test_cases_passed: newSubmission.passed_count,
          total_test_cases: newSubmission.total_testcases,
          hidden_passed_count: newSubmission.hidden_passed_count,
          hidden_total_count: newSubmission.hidden_total_count,
          execution_time_ms: newSubmission.execution_metrics?.executionTime || 0,
          memory_usage_mb: newSubmission.memoryUsageMb ?? 0,
          test_case_results: newSubmission.testcase_results || [],
          data: newSubmission,
          submitted_at: newSubmission.submitted_at,
        };
        await persistRecordToSupabase('submissions', sbSubmissionRow, { onConflict: 'id' });
        if (newSubmission.session_id) {
          try {
            await persistRecordToSupabase(
              'question_results',
              {
                id: `qr-${newSubmission.session_id}-${newSubmission.question_id}`,
                attempt_id: newSubmission.session_id,
                session_id: newSubmission.session_id,
                question_id: newSubmission.question_id,
                latest_submission_id: newSubmission.id,
                passed_testcases: newSubmission.passed_count,
                total_testcases: newSubmission.total_testcases,
                score: newSubmission.score,
                max_score: newSubmission.max_score,
                status: newSubmission.status,
                updated_at: newSubmission.submitted_at,
              },
              { onConflict: 'id' }
            );
          } catch (qrErr) {
            if (qrErr?.code !== 'PGRST205') {
              logger.warn(`[Submission ${submissionId}] question_results upsert warning:`, qrErr.message);
            }
          }
        }
        newSubmission.execution_metrics.databaseTime = Date.now() - databaseStarted;
      } catch (err) {
        logger.error(`[Submission ${submissionId}] Supabase persistence failed:`, err.message);
        if (err.code === 'PGRST205' || /relation .* does not exist|schema cache/i.test(err.message || '')) {
          supabaseSubmissionsAvailable = false;
        }
        if (process.env.NODE_ENV === 'production') throw err;
      }
    }
    savePersistentStore();
    newSubmission.execution_metrics.totalTime = Date.now() - requestStarted;

    const completedSubmission = {
      ...newSubmission,
      status: 'COMPLETED',
      resultStatus: newSubmission.status,
      passedTestCases: passedCount,
      totalTestCases: totalCount,
      marks: score,
      executionTime: batch.metrics.executionTime,
      results: testcaseResults,
    };
    logger.info(
      `[Submission ${submissionId}] queue=${completedSubmission.execution_metrics.queueTime}ms ` +
      `compile=${completedSubmission.execution_metrics.compileTime}ms ` +
      `execution=${completedSubmission.execution_metrics.executionTime}ms ` +
      `database=${completedSubmission.execution_metrics.databaseTime}ms ` +
      `total=${completedSubmission.execution_metrics.totalTime}ms`
    );
    return completedSubmission;
  }

  static async getSubmissionById(id) {
    let sub = memoryStore.submissions.find((s) => s.id === id || s.submission_id === id);
    if (!sub && isSupabaseConfigured && supabase) {
      try {
        const { data, error } = await supabase.from('submissions').select('*').or(`id.eq.${id},submission_id.eq.${id}`).maybeSingle();
        if (!error && data) {
          sub = data.data && typeof data.data === 'object' ? { ...data.data, ...data } : data;
          if (!memoryStore.submissions.some((x) => x.id === sub.id)) {
            memoryStore.submissions.push(sub);
          }
        }
      } catch (err) {
        logger.warn('Supabase getSubmissionById error:', err.message);
      }
    }
    return sub || null;
  }

  static async getTestSubmissions(testId) {
    return memoryStore.submissions.filter((s) => s.test_id === testId || s.assessmentId === testId);
  }

  static async getStudentSubmissions(studentId, testId = null) {
    let list = memoryStore.submissions.filter(
      (s) => s.student_id === studentId || s.candidateId === studentId
    );
    if (isSupabaseConfigured && supabase) {
      try {
        let query = supabase
          .from('submissions')
          .select('*')
          .or(`student_id.eq.${studentId},candidate_id.eq.${studentId}`);
        if (testId) {
          query = query.or(`test_id.eq.${testId},assessment_id.eq.${testId}`);
        }
        const { data, error } = await query;
        if (!error && Array.isArray(data)) {
          for (const s of data) {
            const unpacked = s.data && typeof s.data === 'object' ? { ...s.data, ...s } : s;
            if (!list.some((x) => x.id === unpacked.id)) {
              list.push(unpacked);
              if (!memoryStore.submissions.some((x) => x.id === unpacked.id)) {
                memoryStore.submissions.push(unpacked);
              }
            }
          }
        }
      } catch (err) {
        logger.warn('Supabase getStudentSubmissions error:', err.message);
      }
    }
    if (testId) {
      list = list.filter((s) => s.test_id === testId || s.assessmentId === testId);
    }
    return list;
  }
}
