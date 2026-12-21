import { memoryStore } from './supabaseService.js';
import {
  roundMarks,
  isHiddenTestCase,
  getAuthoritativeQuestionMaxMarks,
  getAuthoritativeAssessmentMaxMarks,
} from './scoringService.js';

const ELIGIBLE_COMPLETED_STATUSES = new Set(['SUBMITTED', 'EXPIRED', 'COMPLETED', 'AUTO_SUBMITTED']);
const DISQUALIFIED_STATUSES = new Set([
  'TERMINATED',
  'TERMINATED_MALPRACTICE',
  'DISQUALIFIED',
  'INVALID',
  'CANCELLED',
]);
const INCOMPLETE_STATUSES = new Set([
  'ACTIVE',
  'IN_PROGRESS',
  'ENVIRONMENT_CHECK',
  'PENDING',
  'STARTED',
  'NOT_STARTED',
  'RUNNING',
  'CREATED',
]);

/**
 * Determines whether an assessment's results have been explicitly published/enabled
 * for student viewing by an administrator or faculty member.
 * Defaults strictly to `false` until published.
 */
export function isAssessmentResultsPublished(assessment) {
  if (!assessment || typeof assessment !== 'object') return false;
  if (assessment.resultsPublished !== undefined) return Boolean(assessment.resultsPublished);
  if (assessment.results_published !== undefined) return Boolean(assessment.results_published);
  if (assessment.showResultsToStudents !== undefined) return Boolean(assessment.showResultsToStudents);
  if (assessment.securitySettings?.showResultsToStudents !== undefined) {
    return Boolean(assessment.securitySettings.showResultsToStudents);
  }
  return false;
}

/**
 * Identifies whether a session represents an eligible finalized assessment attempt
 * (completed and not incomplete, invalid, or disqualified for malpractice).
 */
export function isEligibleCompletedSession(session) {
  if (!session || typeof session !== 'object') return false;

  const status = String(session.status || '').toUpperCase();
  const state = String(session.state || '').toUpperCase();
  const attemptStatus = String(session.attempt_status || session.submissionStatus || '').toUpperCase();
  const exitReason = String(session.exit_reason || session.exitReason || session.terminationReason || '').toLowerCase();

  if (session.isDisqualified === true || session.disqualified === true) {
    return false;
  }
  if (
    DISQUALIFIED_STATUSES.has(status) ||
    DISQUALIFIED_STATUSES.has(state) ||
    DISQUALIFIED_STATUSES.has(attemptStatus)
  ) {
    return false;
  }
  if (
    INCOMPLETE_STATUSES.has(status) ||
    INCOMPLETE_STATUSES.has(state) ||
    INCOMPLETE_STATUSES.has(attemptStatus)
  ) {
    return false;
  }
  if (
    exitReason.includes('malpractice') ||
    exitReason.includes('disqualif') ||
    exitReason.includes('tab switch') ||
    exitReason.includes('alt+tab')
  ) {
    return false;
  }

  return (
    ELIGIBLE_COMPLETED_STATUSES.has(status) ||
    ELIGIBLE_COMPLETED_STATUSES.has(state) ||
    ELIGIBLE_COMPLETED_STATUSES.has(attemptStatus)
  );
}

function resolveAssessment(assessmentId) {
  if (!assessmentId) return null;
  return (
    memoryStore.tests.find(
      (t) => String(t.id) === String(assessmentId) && !t.is_deleted && t.status !== 'DELETED'
    ) || null
  );
}

function redactQuestionStatuses(questionStatuses) {
  if (!questionStatuses || typeof questionStatuses !== 'object' || Array.isArray(questionStatuses)) {
    return questionStatuses;
  }
  return Object.fromEntries(
    Object.entries(questionStatuses).map(([questionId, status]) => [
      questionId,
      status && typeof status === 'object'
        ? {
            ...status,
            score: null,
            marks: null,
            awarded_marks: null,
            marksAwarded: null,
            scoreAwarded: null,
            maxScore: null,
            max_score: null,
            marksObtained: null,
            passedCount: null,
            testCasesPassed: null,
            test_cases_passed: null,
            totalTestCases: null,
            total_test_cases: null,
            passed: null,
            accepted: null,
            isAccepted: null,
            status: 'PENDING_PUBLICATION',
            resultStatus: 'PENDING_PUBLICATION',
            executionStatus: 'PENDING_PUBLICATION',
            testCaseResults: undefined,
            test_case_results: undefined,
            results: undefined,
          }
        : status,
    ])
  );
}

function redactNestedResultFields(record, isSession) {
  if (!record.data || typeof record.data !== 'object' || Array.isArray(record.data)) {
    return record.data;
  }
  const data = {
    ...record.data,
    score: null,
    final_score: null,
    finalScore: null,
    marks: null,
    awarded_marks: null,
    marksAwarded: null,
    scoreAwarded: null,
    percentage: null,
    total_score: null,
    totalScore: null,
    total_marks: null,
    total_points: null,
    maxMarks: null,
    maxScore: null,
    max_score: null,
    passed_count: null,
    passedCount: null,
    test_cases_passed: null,
    testCasesPassed: null,
    total_testcases: null,
    total_test_cases: null,
    totalTestCases: null,
    hidden_passed_count: null,
    hidden_total_count: null,
    passed: null,
    accepted: null,
    isAccepted: null,
    resultStatus: 'PENDING_PUBLICATION',
    result_status: 'PENDING_PUBLICATION',
    executionStatus: 'PENDING_PUBLICATION',
    compilationStatus: null,
    results: undefined,
    result: undefined,
    evaluation: undefined,
    evaluationResults: undefined,
    evaluation_results: undefined,
    testcase_results: undefined,
    test_case_results: undefined,
    testCaseResults: undefined,
    question_results: undefined,
    questionResults: undefined,
  };
  if (isSession && data.questionStatuses) {
    data.questionStatuses = redactQuestionStatuses(data.questionStatuses);
  }
  if ('status' in data) data.status = 'PENDING_PUBLICATION';
  return data;
}

function getSessionOwnerKey(session) {
  const owner = (
    session.student_id ||
    session.candidateId ||
    session.studentId ||
    session.student_email ||
    session.candidateEmail
  );
  return owner ? String(owner).trim().toLowerCase() : '';
}

function getSessionTimestamp(session) {
  return new Date(
    session.submitted_at || session.completed_at || session.completedAt || session.updated_at || session.started_at || 0
  ).getTime();
}

export function matchesStudentIdentity(record, user) {
  if (!record || !user) return false;
  const userIds = new Set(
    [user.id, user.supabase_uid, user.auth_user_id].filter(Boolean).map((v) => String(v))
  );
  const userEmail = String(user.email || '').trim().toLowerCase();
  const userReg = String(user.register_number || user.registerNumber || user.registerNo || '').trim().toLowerCase();

  const rawRecId = record.student_id || record.candidateId || record.studentId;
  const recId = rawRecId !== undefined && rawRecId !== null ? String(rawRecId).trim() : '';
  const recEmail = String(record.student_email || record.candidateEmail || '').trim().toLowerCase();
  const recReg = String(record.candidateRegisterNo || record.register_number || record.registerNumber || '').trim().toLowerCase();

  if (recId) {
    if (userIds.has(recId)) return true;
    // If the record is explicitly tied to a different concrete user ID (e.g. a deleted
    // account whose email was later re-registered under a new ID), never bleed history
    // onto the new account via email or register number matching.
    const recIdLower = recId.toLowerCase();
    const recIdIsEmailOrReg = (userEmail && recIdLower === userEmail) || (userReg && recIdLower === userReg);
    if (!recIdIsEmailOrReg) return false;
  }

  if (userEmail && recEmail && recEmail === userEmail) return true;
  if (userReg && recReg && recReg === userReg) return true;
  return false;
}

/**
 * Computes ONLY the three aggregate statistics (lowest, average, highest)
 * across eligible completed student results for a published assessment.
 * Returns zero student identifiers, registration numbers, score lists, or rankings.
 */
export function getAssessmentAggregateStatistics(assessmentId) {
  const assessment = resolveAssessment(assessmentId);
  if (!assessment) return null;

  const resultsPublished = isAssessmentResultsPublished(assessment);
  if (!resultsPublished) {
    return null;
  }

  const eligibleSessions = (memoryStore.sessions || []).filter(
    (s) =>
      String(s.test_id || s.assessment_id || s.assessmentId || '') === String(assessment.id) &&
      isEligibleCompletedSession(s)
  );

  // Deduplicate by student identity, keeping the latest eligible final attempt per student
  const latestPerStudent = new Map();
  for (const session of eligibleSessions) {
    const key = getSessionOwnerKey(session);
    if (!key) continue;
    const prev = latestPerStudent.get(key);
    if (!prev || getSessionTimestamp(session) >= getSessionTimestamp(prev)) {
      latestPerStudent.set(key, session);
    }
  }

  const scores = Array.from(latestPerStudent.values())
    .map((session) => {
      const score = Number(session.final_score ?? session.score ?? session.marks);
      if (!Number.isFinite(score)) return null;
      const maxMarks = Number(
        session.total_marks ??
          session.total_points ??
          assessment.maximum_marks ??
          assessment.total_marks
      );
      return roundMarks(
        Math.min(Number.isFinite(maxMarks) && maxMarks >= 0 ? maxMarks : Number.MAX_SAFE_INTEGER, Math.max(0, score))
      );
    })
    .filter((score) => score !== null);

  if (scores.length === 0) {
    return {
      lowestScore: null,
      averageScore: null,
      highestScore: null,
    };
  }

  const lowestScore = roundMarks(Math.min(...scores));
  const highestScore = roundMarks(Math.max(...scores));
  const averageScore = roundMarks(scores.reduce((sum, val) => sum + val, 0) / scores.length);

  return {
    lowestScore,
    averageScore,
    highestScore,
  };
}

function sanitizePermittedTestCases(testcaseResults = []) {
  if (!Array.isArray(testcaseResults)) return [];
  return testcaseResults.map((tc) => {
    const hidden = isHiddenTestCase(tc);
    if (hidden) {
      return {
        testcaseId: tc.testcase_id || tc.id,
        passed: Boolean(tc.passed),
        isHidden: true,
        input: '[Hidden]',
        expectedOutput: '[Hidden]',
        actualOutput: tc.passed ? '[Matched]' : '[Mismatch]',
        executionStatus: tc.execution_status || tc.executionStatus || (tc.passed ? 'passed' : 'failed'),
      };
    }
    return {
      testcaseId: tc.testcase_id || tc.id,
      passed: Boolean(tc.passed),
      isHidden: false,
      input: tc.input ?? '',
      expectedOutput: tc.expected_output ?? tc.expectedOutput ?? '',
      actualOutput: tc.actual_output ?? tc.actualOutput ?? '',
      executionStatus: tc.execution_status || tc.executionStatus || (tc.passed ? 'passed' : 'failed'),
    };
  });
}

/**
 * Returns ONLY the authenticated student's own assessment result (never peers' results).
 * If the assessment's results have not been published yet, hides all scores and statistics.
 */
export function getStudentAssessmentResult({ assessmentId, studentUser }) {
  const assessment = resolveAssessment(assessmentId);
  if (!assessment) return null;

  const published = isAssessmentResultsPublished(assessment);
  if (!published) {
    return {
      assessmentId: assessment.id,
      title: assessment.title || 'Assessment',
      resultsPublished: false,
      message: 'Results not yet published',
    };
  }

  const allStudentSessions = (memoryStore.sessions || []).filter(
    (s) =>
      String(s.test_id || s.assessment_id || s.assessmentId || '') === String(assessment.id) &&
      matchesStudentIdentity(s, studentUser)
  );

  const eligibleCompleted = allStudentSessions
    .filter(isEligibleCompletedSession)
    .sort((a, b) => getSessionTimestamp(b) - getSessionTimestamp(a));

  const statistics = getAssessmentAggregateStatistics(assessment.id);

  if (eligibleCompleted.length === 0) {
    const hasDisqualified = allStudentSessions.some((s) => !isEligibleCompletedSession(s));
    return {
      assessmentId: assessment.id,
      title: assessment.title || 'Assessment',
      resultsPublished: true,
      attempted: allStudentSessions.length > 0,
      eligible: false,
      message: hasDisqualified
        ? 'Attempt is incomplete or disqualified and is not eligible for scoring.'
        : 'No completed attempt found for this assessment.',
      statistics,
    };
  }

  const latestSession = eligibleCompleted[0];
  const studentAllocations = (memoryStore.allocations || []).filter(
    (record) =>
      String(record.assessment_id || record.test_id || record.assessmentId || '') === String(assessment.id) &&
      matchesStudentIdentity(record, studentUser)
  );
  const allocation =
    studentAllocations.find((record) => String(record.session_id || '') === String(latestSession.id)) ||
    studentAllocations.sort((a, b) => Number(b.attempt_number || 0) - Number(a.attempt_number || 0))[0];
  const allocatedIds =
    latestSession.allocated_question_ids ||
    latestSession.questionOrder ||
    allocation?.allocatedQuestionIds ||
    (Array.isArray(assessment.question_ids) ? assessment.question_ids : null);

  const maxMarks = roundMarks(
    Number(
      latestSession.total_marks ??
        latestSession.total_points ??
        assessment.maximum_marks ??
        assessment.total_marks ??
        getAuthoritativeAssessmentMaxMarks(assessment, memoryStore.questions, memoryStore.testcases, allocatedIds)
    )
  );

  const studentSubs = (memoryStore.submissions || [])
    .filter(
      (sub) =>
        String(sub.test_id || sub.assessment_id || sub.assessmentId || '') === String(assessment.id) &&
        matchesStudentIdentity(sub, studentUser) &&
        (
          (sub.session_id && String(sub.session_id) === String(latestSession.id)) ||
          (sub.attempt_id && String(sub.attempt_id) === String(latestSession.attempt_id || latestSession.id)) ||
          (!sub.session_id && !sub.attempt_id && allStudentSessions.length === 1)
        )
    )
    .sort((a, b) => new Date(b.submitted_at || b.created_at || 0).getTime() - new Date(a.submitted_at || a.created_at || 0).getTime());

  const latestSubByQuestion = new Map();
  for (const sub of studentSubs) {
    const qId = String(sub.question_id || sub.questionId || '');
    if (qId && !latestSubByQuestion.has(qId)) {
      latestSubByQuestion.set(qId, sub);
    }
  }

  const questionIdList = Array.isArray(allocatedIds) && allocatedIds.length > 0
    ? allocatedIds
    : [...latestSubByQuestion.keys()];

  const questionResults = questionIdList.map((qId) => {
    const question = memoryStore.questions?.find((q) => String(q.id) === String(qId));
    const sub = latestSubByQuestion.get(String(qId)) || null;
    const qMax = roundMarks(
      Number(
        sub?.max_score ??
          (question
            ? getAuthoritativeQuestionMaxMarks(
                question,
                (memoryStore.testcases || []).filter((testcase) => String(testcase.question_id) === String(qId)),
                assessment
              )
            : 0)
      )
    );
    const marksObtained = roundMarks(Math.min(qMax || Number.MAX_SAFE_INTEGER, Number(sub?.score ?? sub?.awarded_marks ?? 0)));

    return {
      questionId: String(qId),
      title: question?.title || 'Question',
      difficulty: String(question?.difficulty || 'MEDIUM').toUpperCase(),
      marksObtained,
      maxMarks: qMax,
      status: sub?.status || 'UNATTEMPTED',
      passedCount: sub ? Number(sub.passed_count ?? sub.test_cases_passed ?? sub.testCasesPassed ?? 0) : 0,
      totalTestCases: sub ? Number(sub.total_testcases ?? sub.total_test_cases ?? sub.totalTestCases ?? 0) : 0,
      testCaseResults: sub
        ? sanitizePermittedTestCases(sub.testcase_results || sub.test_case_results || sub.results)
        : [],
    };
  });

  const sumQuestions = roundMarks(questionResults.reduce((sum, qr) => sum + Number(qr.marksObtained || 0), 0));
  const marksObtained = roundMarks(
    Math.min(
      maxMarks || Number.MAX_SAFE_INTEGER,
      latestSession.final_score !== undefined && latestSession.final_score !== null
        ? Number(latestSession.final_score)
        : latestSession.score !== undefined && latestSession.score !== null
        ? Number(latestSession.score)
        : sumQuestions
    )
  );
  const percentage = maxMarks > 0 ? roundMarks((marksObtained / maxMarks) * 100) : 0;

  return {
    assessmentId: assessment.id,
    title: assessment.title || 'Assessment',
    sessionId: latestSession.id,
    resultsPublished: true,
    attempted: true,
    eligible: true,
    marksObtained,
    maxMarks,
    percentage,
    submittedAt: latestSession.submitted_at || latestSession.completedAt || latestSession.updated_at || null,
    questionResults,
    statistics,
  };
}

/**
 * Redacts score/result metrics on completed sessions for non-privileged student viewers
 * whenever the assessment's results have not yet been published.
 */
export function redactUnpublishedSessionForStudent(session, assessment = null) {
  if (!session || typeof session !== 'object') return session;
  const resolvedAsm = assessment || resolveAssessment(session.test_id || session.assessment_id || session.assessmentId);
  const published = isAssessmentResultsPublished(resolvedAsm);
  if (published) {
    return { ...session, resultsPublished: true };
  }

  const questionStatuses = redactQuestionStatuses(session.questionStatuses);
  return {
    ...session,
    score: null,
    final_score: null,
    finalScore: null,
    marks: null,
    awarded_marks: null,
    percentage: null,
    total_score: null,
    totalScore: null,
    total_marks: null,
    total_points: null,
    passed_count: null,
    test_cases_passed: null,
    total_testcases: null,
    total_test_cases: null,
    hidden_passed_count: null,
    hidden_total_count: null,
    maxMarks: null,
    maxScore: null,
    max_score: null,
    passed: null,
    accepted: null,
    isAccepted: null,
    resultStatus: 'PENDING_PUBLICATION',
    executionStatus: 'PENDING_PUBLICATION',
    results: undefined,
    test_case_results: undefined,
    testcase_results: undefined,
    testCaseResults: undefined,
    questionStatuses,
    data: redactNestedResultFields(session, true),
    question_results: undefined,
    questionResults: undefined,
    resultsPublished: false,
  };
}

/**
 * Redacts score and testcase results on submissions for non-privileged student viewers
 * whenever the assessment's results have not yet been published.
 */
export function redactUnpublishedSubmissionForStudent(submission, assessment = null) {
  if (!submission || typeof submission !== 'object') return submission;
  const resolvedAsm = assessment || resolveAssessment(submission.test_id || submission.assessment_id || submission.assessmentId);
  if (isAssessmentResultsPublished(resolvedAsm)) {
    return { ...submission, resultsPublished: true };
  }

  return {
    ...submission,
    score: null,
    marks: null,
    awarded_marks: null,
    marksAwarded: null,
    max_score: null,
    maxScore: null,
    maxMarks: null,
    passed_count: null,
    test_cases_passed: null,
    testCasesPassed: null,
    total_testcases: null,
    total_test_cases: null,
    totalTestCases: null,
    hidden_passed_count: null,
    hidden_total_count: null,
    hiddenTestCasesPassed: null,
    hiddenTotalTestCases: null,
    passed: null,
    accepted: null,
    isAccepted: null,
    executionStatus: 'PENDING_PUBLICATION',
    compilationStatus: null,
    testcase_results: undefined,
    test_case_results: undefined,
    testCaseResults: undefined,
    results: undefined,
    resultStatus: 'PENDING_PUBLICATION',
    result_status: 'PENDING_PUBLICATION',
    status: 'PENDING_PUBLICATION',
    data: redactNestedResultFields(submission, false),
    resultsPublished: false,
  };
}
