/**
 * Testcase scoring calculation service
 */
export function roundMarks(value) {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

export function isHiddenTestCase(tc) {
  if (!tc || typeof tc !== 'object') return false;
  return Boolean(tc.is_hidden === true || tc.isPublic === false || tc.is_public === false);
}

export function hasConfiguredMark(tc) {
  if (!tc || typeof tc !== 'object') return false;
  const hasMarks = tc.marks !== undefined && tc.marks !== null && tc.marks !== '';
  const hasPoints = tc.points !== undefined && tc.points !== null && tc.points !== '';
  return hasMarks || hasPoints;
}

export function validateQuestionTestCaseMarks({ questionMaxMarks, testcases = [] } = {}) {
  const maxMarks = Number(questionMaxMarks);
  if (!Number.isFinite(maxMarks) || maxMarks <= 0) {
    const err = new Error('Question maximum marks must be a positive number.');
    err.statusCode = 400;
    err.errorCode = 'INVALID_QUESTION_MARKS';
    throw err;
  }

  const cases = Array.isArray(testcases) ? testcases : [];
  const hiddenCases = cases.filter(isHiddenTestCase);
  if (hiddenCases.length === 0) {
    return { valid: true, hasCustomMarks: false, maxMarks: roundMarks(maxMarks) };
  }

  const anyCustom = hiddenCases.some(hasConfiguredMark);
  if (!anyCustom) {
    return { valid: true, hasCustomMarks: false, maxMarks: roundMarks(maxMarks) };
  }

  let sum = 0;
  for (let i = 0; i < hiddenCases.length; i++) {
    const tc = hiddenCases[i];
    if (!hasConfiguredMark(tc)) {
      const err = new Error(`Hidden test case #${i + 1} is missing an assigned mark.`);
      err.statusCode = 400;
      err.errorCode = 'INVALID_TESTCASE_MARKS';
      throw err;
    }
    const val = Number(tc.marks ?? tc.points);
    if (!Number.isFinite(val) || val < 0) {
      const err = new Error(`Hidden test case #${i + 1} must have a non-negative numeric mark.`);
      err.statusCode = 400;
      err.errorCode = 'INVALID_TESTCASE_MARKS';
      throw err;
    }
    sum += val;
  }

  const roundedSum = roundMarks(sum);
  const roundedMax = roundMarks(maxMarks);
  if (Math.abs(roundedSum - roundedMax) > 0.01) {
    const err = new Error(
      `Sum of hidden test case marks (${roundedSum}) must equal the question maximum marks (${roundedMax}).`
    );
    err.statusCode = 400;
    err.errorCode = 'TESTCASE_MARKS_SUM_MISMATCH';
    throw err;
  }

  return { valid: true, hasCustomMarks: true, maxMarks: roundedMax, sum: roundedSum };
}

export function resolveHiddenTestCaseWeights({ testcases = [], totalQuestionMarks = 20 } = {}) {
  const cases = Array.isArray(testcases) ? testcases : [];
  const maxMarks = Math.max(0, Number(totalQuestionMarks) || 0);
  const hiddenCases = cases.filter(isHiddenTestCase);
  const hasHidden = hiddenCases.length > 0;

  if (!hasHidden) {
    const hasCustom = cases.some(hasConfiguredMark);
    const configuredSum = cases.reduce((acc, tc) => acc + Math.max(0, Number(tc.marks ?? tc.points ?? 0)), 0);
    const scale = hasCustom && configuredSum > 0 && maxMarks > 0 && Math.abs(configuredSum - maxMarks) > 0.01
      ? maxMarks / configuredSum
      : 1;
    const weights = cases.map((tc) =>
      hasCustom
        ? Math.max(0, Number(tc.marks ?? tc.points ?? 0)) * scale
        : (cases.length > 0 ? maxMarks / cases.length : 0)
    );
    const effectiveMaxMarks = hasCustom
      ? (maxMarks > 0 ? maxMarks : configuredSum)
      : maxMarks;
    return {
      weights,
      effectiveMaxMarks: roundMarks(effectiveMaxMarks),
      hasHidden: false,
      hasCustomMarks: hasCustom,
    };
  }

  const hasCustom = hiddenCases.some(hasConfiguredMark);
  if (hasCustom) {
    const configuredSum = hiddenCases.reduce((acc, tc) => acc + Math.max(0, Number(tc.marks ?? tc.points ?? 0)), 0);
    const scale = configuredSum > 0 && maxMarks > 0 && Math.abs(configuredSum - maxMarks) > 0.01
      ? maxMarks / configuredSum
      : 1;
    const weights = cases.map((tc) =>
      isHiddenTestCase(tc) ? Math.max(0, Number(tc.marks ?? tc.points ?? 0)) * scale : 0
    );
    const effectiveMaxMarks = maxMarks > 0 ? maxMarks : configuredSum;
    return {
      weights,
      effectiveMaxMarks: roundMarks(effectiveMaxMarks),
      hasHidden: true,
      hasCustomMarks: true,
    };
  }

  const equalWeight = hiddenCases.length > 0 ? maxMarks / hiddenCases.length : 0;
  const weights = cases.map((tc) => (isHiddenTestCase(tc) ? equalWeight : 0));
  return {
    weights,
    effectiveMaxMarks: roundMarks(maxMarks),
    hasHidden: true,
    hasCustomMarks: false,
  };
}

export function getAuthoritativeQuestionMaxMarks(question, testcases = [], test = null) {
  if (test) {
    const isEqualMarks = Boolean(test.is_equal_marks ?? test.isEqualMarks ?? false);
    const marksPerQ = Number(test.marks_per_question ?? test.marksPerQuestion);
    if (isEqualMarks && Number.isFinite(marksPerQ) && marksPerQ > 0) {
      return roundMarks(marksPerQ);
    }
  }

  const explicitQMax = Number(question?.marks ?? question?.points);
  if (Number.isFinite(explicitQMax) && explicitQMax > 0) {
    return roundMarks(explicitQMax);
  }

  const cases = Array.isArray(testcases) && testcases.length > 0
    ? testcases
    : (question?.testcases || question?.testCases || []);
  const hiddenCases = Array.isArray(cases) ? cases.filter(isHiddenTestCase) : [];
  const targetCases = hiddenCases.length > 0 ? hiddenCases : cases;
  if (Array.isArray(targetCases) && targetCases.some(hasConfiguredMark)) {
    const sum = targetCases.reduce((acc, tc) => acc + Math.max(0, Number(tc.marks ?? tc.points ?? 0)), 0);
    if (sum > 0) return roundMarks(sum);
  }

  return 20;
}

export function getAuthoritativeAssessmentMaxMarks(test, questions = [], testcases = [], allocatedQuestionIds = null) {
  if (!test) return 100;
  const allocatedList = Array.isArray(allocatedQuestionIds) && allocatedQuestionIds.length > 0
    ? allocatedQuestionIds
    : null;
  const testQuestionIds = allocatedList
    || (Array.isArray(test.question_ids) && test.question_ids.length > 0
      ? test.question_ids
      : Array.isArray(test.questionIds) && test.questionIds.length > 0
      ? test.questionIds
      : Array.isArray(test.questions)
      ? test.questions.map((q) => (typeof q === 'string' ? q : q?.id)).filter(Boolean)
      : []);
  const isEqualMarks = Boolean(test.is_equal_marks ?? test.isEqualMarks ?? false);
  if (isEqualMarks) {
    const marksPerQ = Number(test.marks_per_question ?? test.marksPerQuestion);
    const questionCount = testQuestionIds.length || Number(test.total_questions_count ?? test.totalQuestionsCount ?? test.questions_per_candidate ?? test.questionsPerCandidate ?? 0);
    if (Number.isFinite(marksPerQ) && marksPerQ > 0 && questionCount > 0) {
      return roundMarks(questionCount * marksPerQ);
    }
  }

  if (testQuestionIds.length > 0) {
    let sum = 0;
    for (const qId of testQuestionIds) {
      const qObj = questions.find((x) => x.id === qId)
        || (Array.isArray(test.questions) ? test.questions.find((x) => typeof x === 'object' && x?.id === qId) : null);
      const qTcs = testcases.filter((tc) => tc.question_id === qId);
      sum += getAuthoritativeQuestionMaxMarks(qObj, qTcs, test);
    }
    if (sum > 0) return roundMarks(sum);
  }

  const fallback = Number(test.total_marks ?? test.totalMarks ?? test.maximum_marks ?? test.maximumMarks ?? 100);
  return Number.isFinite(fallback) && fallback > 0 ? roundMarks(fallback) : 100;
}

export function calculateQuestionScore(arg1, arg2, arg3) {
  let passedTestCases = 0;
  let totalTestCases = 0;
  let maxMarks = 0;

  if (typeof arg1 === 'object' && arg1 !== null) {
    passedTestCases = Number(arg1.passedTestCases ?? arg1.passedCount ?? arg1.passed ?? 0);
    totalTestCases = Number(arg1.totalTestCases ?? arg1.totalCount ?? arg1.total ?? 0);
    maxMarks = Number(arg1.maxMarks ?? arg1.questionMarks ?? arg1.maxScore ?? arg1.marks ?? 0);
  } else {
    passedTestCases = Number(arg1 ?? 0);
    totalTestCases = Number(arg2 ?? 0);
    maxMarks = Number(arg3 ?? 0);
  }

  if (
    !Number.isFinite(passedTestCases) ||
    !Number.isFinite(totalTestCases) ||
    !Number.isFinite(maxMarks) ||
    totalTestCases <= 0 ||
    passedTestCases <= 0 ||
    maxMarks <= 0
  ) {
    return 0;
  }

  const effectivePassed = Math.min(passedTestCases, totalTestCases);
  if (effectivePassed === totalTestCases) {
    return Math.round((maxMarks + Number.EPSILON) * 100) / 100;
  }

  const rawScore = (effectivePassed / totalTestCases) * maxMarks;
  const rounded = Math.round((rawScore + Number.EPSILON) * 100) / 100;
  // Ensure partial score never equals or exceeds maxMarks when passed < total
  return Math.min(rounded, maxMarks > 0.01 ? maxMarks - 0.01 : 0);
}

export function calculateTestcaseScore(passedCount, totalCount, questionMarks) {
  return calculateQuestionScore({
    passedTestCases: passedCount,
    totalTestCases: totalCount,
    maxMarks: questionMarks,
  });
}

export function normalizeOutputLines(output) {
  if (output === null || output === undefined) return '';
  return String(output)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n+$/g, '');
}

export function evaluateOutput(actual, expected, comparisonMode = 'TRIM_WHITESPACE') {
  const actualText = actual === null || actual === undefined ? '' : String(actual);
  const expectedText = expected === null || expected === undefined ? '' : String(expected);

  if (comparisonMode === 'EXACT') {
    return actualText === expectedText;
  }
  if (comparisonMode === 'TOKEN_BASED') {
    const actualTokens = actualText.trim().split(/\s+/).filter(Boolean);
    const expectedTokens = expectedText.trim().split(/\s+/).filter(Boolean);
    return actualTokens.length === expectedTokens.length &&
      actualTokens.every((token, index) => token === expectedTokens[index]);
  }

  const normActual = normalizeOutputLines(actual);
  const normExpected = normalizeOutputLines(expected);
  return normActual === normExpected;
}

/**
 * Calculate test-case-based question score.
 * Question Score = Sum of marks for all passed hidden test cases (or distributed equally if unconfigured).
 * Public test cases never award marks when hidden test cases are present.
 */
export function calculateTestCaseBasedScore({ testcases = [], testcaseResults = [], totalQuestionMarks = 20 } = {}) {
  const cases = testcases.length > 0 ? testcases : testcaseResults;
  if (!Array.isArray(cases) || cases.length === 0) {
    return {
      score: 0,
      maxScore: roundMarks(Number(totalQuestionMarks) || 20),
      testcaseScores: [],
      passedCount: 0,
      hiddenPassedCount: 0,
      hiddenTotalCount: 0,
      totalCount: 0,
    };
  }

  const totalCount = cases.length;
  const { weights, effectiveMaxMarks, hasHidden } = resolveHiddenTestCaseWeights({
    testcases: cases,
    totalQuestionMarks,
  });

  let earnedScore = 0;
  let passedCount = 0;
  let hiddenPassedCount = 0;
  let hiddenTotalCount = 0;
  const testcaseScores = [];

  for (let i = 0; i < totalCount; i++) {
    const tc = cases[i];
    const res = testcaseResults[i] || tc;
    const isPassed = Boolean(res.passed);
    const isHidden = isHiddenTestCase(tc);
    const tcWeight = weights[i] || 0;

    if (isHidden) {
      hiddenTotalCount++;
    }

    const awarded = isPassed ? tcWeight : 0;
    if (isPassed) {
      passedCount++;
      if (isHidden) hiddenPassedCount++;
      earnedScore += awarded;
    }

    testcaseScores.push({
      testcase_id: tc.id || tc.testcase_id,
      index: i + 1,
      is_hidden: isHidden,
      passed: isPassed,
      marks_awarded: roundMarks(awarded),
      max_marks: roundMarks(tcWeight),
    });
  }

  const roundedScore = roundMarks(earnedScore);
  const clampedScore = Math.max(0, Math.min(roundedScore, effectiveMaxMarks));

  return {
    score: clampedScore,
    maxScore: effectiveMaxMarks,
    testcaseScores,
    passedCount,
    hiddenPassedCount: hasHidden ? hiddenPassedCount : passedCount,
    hiddenTotalCount: hasHidden ? hiddenTotalCount : totalCount,
    totalCount,
  };
}
