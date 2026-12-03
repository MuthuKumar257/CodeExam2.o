import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import jwt from 'jsonwebtoken';
import { app } from '../server.js';
import { memoryStore } from '../services/supabaseService.js';
import { QuestionService } from '../services/questionService.js';
import { SubmissionService } from '../services/submissionService.js';
import { SessionService } from '../services/sessionService.js';
import { TestService } from '../services/testService.js';
import { RankingService } from '../services/rankingService.js';
import {
  validateQuestionTestCaseMarks,
  calculateTestCaseBasedScore,
} from '../services/scoringService.js';

const JWT_SECRET = process.env.JWT_SECRET;

function createToken(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '1h' });
}

async function startServer() {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function apiReq(baseUrl, path, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

test('Dynamic Question Mark Calculation Based on Hidden Test Cases', async (t) => {
  const { server, baseUrl } = await startServer();
  const snapshot = {
    questions: [...memoryStore.questions],
    testcases: [...memoryStore.testcases],
    tests: [...memoryStore.tests],
    sessions: [...memoryStore.sessions],
    submissions: [...memoryStore.submissions],
    allocations: [...(memoryStore.allocations || [])],
  };

  t.after(async () => {
    memoryStore.questions = snapshot.questions;
    memoryStore.testcases = snapshot.testcases;
    memoryStore.tests = snapshot.tests;
    memoryStore.sessions = snapshot.sessions;
    memoryStore.submissions = snapshot.submissions;
    memoryStore.allocations = snapshot.allocations;
    await new Promise((resolve) => server.close(resolve));
  });

  const adminToken = createToken({ id: 'usr-admin-marks', email: 'admin.marks@test.edu', role: 'ADMIN' });
  const facultyToken = createToken({ id: 'usr-faculty-marks', email: 'faculty.marks@test.edu', role: 'FACULTY' });
  const studentToken = createToken({ id: 'usr-student-marks', email: 'student.marks@test.edu', role: 'STUDENT' });

  await t.test('1. Prompt Example: Question max 20, TC1=2, TC2=3, TC3=5, TC4=4, TC5=6; TC1, TC3, TC5 pass => 13/20', async () => {
    const q = await QuestionService.createQuestion({
      id: 'q-example-20',
      title: 'Weighted Sum Example',
      marks: 20,
      testcases: [
        { id: 'tc-pub-1', input: '1', expected_output: '1', is_hidden: false },
        { id: 'tc-h1', input: '1', expected_output: '1', is_hidden: true, marks: 2 },
        { id: 'tc-h2', input: '2', expected_output: '4', is_hidden: true, marks: 3 },
        { id: 'tc-h3', input: '3', expected_output: '3', is_hidden: true, marks: 5 },
        { id: 'tc-h4', input: '4', expected_output: '16', is_hidden: true, marks: 4 },
        { id: 'tc-h5', input: '5', expected_output: '5', is_hidden: true, marks: 6 },
      ],
    });
    assert.equal(q.marks, 20);

    const testRec = await TestService.createTest({
      id: 'test-example-20',
      title: 'Weighted Marks Assessment',
      question_ids: [q.id],
      is_equal_marks: false,
      resultsPublished: true,
      start_time: new Date(Date.now() - 60000).toISOString(),
      end_time: new Date(Date.now() + 3600000).toISOString(),
    });
    assert.equal(testRec.total_marks, 20);

    const { session } = await SessionService.startOrRestoreSession(testRec.id, 'usr-student-marks', 'Mark Student');

    // Echoes input: passes public (1->1), TC1 (1->1), TC3 (3->3), TC5 (5->5); fails TC2 (2!=4) and TC4 (4!=16)
    const echoCode = `
      const fs = require('fs');
      const v = fs.readFileSync(0, 'utf8').trim();
      console.log(v);
    `;

    const subRes = await apiReq(baseUrl, '/api/code/submit', {
      method: 'POST',
      token: studentToken,
      body: {
        testId: testRec.id,
        questionId: q.id,
        sessionId: session.id,
        language: 'javascript',
        code: echoCode,
      },
    });

    assert.equal(subRes.status, 201);
    assert.equal(subRes.json?.data?.score, 13);
    assert.equal(subRes.json?.data?.maxScore, 20);
    assert.equal(subRes.json?.data?.hiddenTestCasesPassed, 3);
    assert.equal(subRes.json?.data?.hiddenTotalTestCases, 5);
    assert.equal(subRes.json?.data?.session?.score, 13);
    assert.equal(subRes.json?.data?.session?.total_marks, 20);

    // Verify backend stored individual marks, awarded marks, execution status, and passed count
    const storedSub = memoryStore.submissions.find((s) => s.id === subRes.json.data.submissionId);
    assert.ok(storedSub);
    assert.equal(storedSub.score, 13);
    assert.equal(storedSub.awarded_marks, 13);
    assert.equal(storedSub.hidden_passed_count, 3);
    assert.equal(storedSub.testcase_results[0].max_marks, 0); // Public TC has 0 marks
    assert.equal(storedSub.testcase_results[1].marks_awarded, 2); // TC1
    assert.equal(storedSub.testcase_results[2].marks_awarded, 0); // TC2 failed
    assert.equal(storedSub.testcase_results[3].marks_awarded, 5); // TC3
    assert.equal(storedSub.testcase_results[4].marks_awarded, 0); // TC4 failed
    assert.equal(storedSub.testcase_results[5].marks_awarded, 6); // TC5
    assert.equal(storedSub.testcase_results[1].execution_status, 'passed');

    // Submit session and verify leaderboard / ranking updates
    await SessionService.submitSession(session.id);
    const rankings = await RankingService.getRankings(testRec.id);
    assert.equal(rankings.length, 1);
    assert.equal(rankings[0].total_score, 13);
    assert.equal(rankings[0].total_max_marks, 20);
    assert.equal(rankings[0].percentage, 65);
  });

  await t.test('2. Auto-distributes question total marks equally across hidden test cases when unconfigured', async () => {
    const q = await QuestionService.createQuestion({
      id: 'q-equal-dist-10',
      title: 'Equal Distribution Decimal',
      marks: 10,
      testcases: [
        { id: 'tc-ed-pub', input: '1', expected_output: '1', is_hidden: false },
        { id: 'tc-ed-1', input: '1', expected_output: '1', is_hidden: true },
        { id: 'tc-ed-2', input: '2', expected_output: '2', is_hidden: true },
        { id: 'tc-ed-3', input: '3', expected_output: '9', is_hidden: true },
      ],
    });

    // Only public + 1st & 2nd hidden pass => 2 * (10/3) = 6.67
    const sub = await SubmissionService.submitQuestionCode({
      studentId: 'stu-equal-dist',
      testId: 'test-equal-dist',
      questionId: q.id,
      language: 'javascript',
      code: `const v = require('fs').readFileSync(0, 'utf8').trim(); console.log(v);`,
    });

    assert.equal(sub.score, 6.67);
    assert.equal(sub.max_score, 10);
    assert.equal(sub.hidden_passed_count, 2);

    // Passing ONLY public test case awards 0 marks
    const pubOnlySub = await SubmissionService.submitQuestionCode({
      studentId: 'stu-pub-only',
      testId: 'test-equal-dist',
      questionId: q.id,
      language: 'javascript',
      code: `const v = require('fs').readFileSync(0, 'utf8').trim(); console.log(v === '1' ? 'WRONG' : '0');`,
    });
    assert.equal(pubOnlySub.score, 0);
  });

  await t.test('3. Decimal marks and clamping never exceed question maximum marks', () => {
    const testcases = [
      { id: 'pub', is_hidden: false },
      { id: 'h1', is_hidden: true, marks: 2.5 },
      { id: 'h2', is_hidden: true, marks: 3.75 },
      { id: 'h3', is_hidden: true, marks: 3.75 },
    ];
    const res1 = calculateTestCaseBasedScore({
      testcases,
      testcaseResults: [{ passed: true }, { passed: true }, { passed: true }, { passed: false }],
      totalQuestionMarks: 10,
    });
    assert.equal(res1.score, 6.25);
    assert.equal(res1.maxScore, 10);

    // Even if passed weights exceed max due to floating-point rounding (e.g. 3 * 3.335), clamped to max
    const resClamped = calculateTestCaseBasedScore({
      testcases: [
        { id: 'h1', is_hidden: true },
        { id: 'h2', is_hidden: true },
        { id: 'h3', is_hidden: true },
      ],
      testcaseResults: [{ passed: true }, { passed: true }, { passed: true }],
      totalQuestionMarks: 10,
    });
    assert.equal(resClamped.score, 10);
    assert.ok(resClamped.score <= resClamped.maxScore);
  });

  await t.test('4. Validates that sum of assigned hidden test case marks equals question max marks', async () => {
    assert.throws(
      () =>
        validateQuestionTestCaseMarks({
          questionMaxMarks: 20,
          testcases: [
            { is_hidden: false },
            { is_hidden: true, marks: 5 },
            { is_hidden: true, marks: 10 }, // sum = 15 != 20
          ],
        }),
      (err) => err.errorCode === 'TESTCASE_MARKS_SUM_MISMATCH' && err.statusCode === 400
    );

    // API rejects mismatched marks on POST /api/questions
    const badApiRes = await apiReq(baseUrl, '/api/questions', {
      method: 'POST',
      token: adminToken,
      body: {
        title: 'Invalid Marks Sum',
        marks: 20,
        testcases: [
          { input: '1', expected_output: '1', is_hidden: false },
          { input: '2', expected_output: '2', is_hidden: true, marks: 5 },
          { input: '3', expected_output: '3', is_hidden: true, marks: 10 },
        ],
      },
    });
    assert.equal(badApiRes.status, 400);
    assert.equal(badApiRes.json?.error?.code, 'TESTCASE_MARKS_SUM_MISMATCH');

    // /api/db/save also rejects mismatched marks
    const badDbRes = await apiReq(baseUrl, '/api/db/save', {
      method: 'POST',
      token: facultyToken,
      body: {
        table: 'questions',
        id: 'q-bad-db-marks',
        data: {
          title: 'Bad DB Question',
          points: 20,
          testCases: [
            { id: 'p1', input: '1', expectedOutput: '1', isPublic: true },
            { id: 'h1', input: '2', expectedOutput: '2', isPublic: false, marks: 12 },
          ],
        },
      },
    });
    assert.equal(badDbRes.status, 400);
    assert.equal(badDbRes.json?.error?.code, 'TESTCASE_MARKS_SUM_MISMATCH');
  });

  await t.test('5. Never trusts frontend-submitted scores in /api/tests/:id/submit or /api/db/save', async () => {
    const testId = 'test-anti-tamper';
    memoryStore.tests.push({
      id: testId,
      title: 'Anti-Tamper Test',
      question_ids: ['q-example-20'],
      is_equal_marks: false,
      total_marks: 20,
      status: 'ACTIVE',
      start_time: new Date(Date.now() - 60000).toISOString(),
      end_time: new Date(Date.now() + 3600000).toISOString(),
    });
    const { session } = await SessionService.startOrRestoreSession(testId, 'stu-tamper', 'Tamper Student');
    const tamperStudentToken = createToken({ id: 'stu-tamper', role: 'STUDENT' });

    // Attempt to inject fake score=20 via /api/db/save
    await apiReq(baseUrl, '/api/db/save', {
      method: 'POST',
      token: studentToken,
      body: {
        table: 'sessions',
        id: session.id,
        data: { ...session, score: 20, final_score: 20 },
      },
    });
    const storedAfterDbSave = memoryStore.sessions.find((s) => s.id === session.id);
    assert.equal(storedAfterDbSave.score, 0);

    // Attempt to inject fake score=20 via /api/tests/:id/submit with 0 evaluated submissions
    const submitRes = await apiReq(baseUrl, `/api/tests/${testId}/submit`, {
      method: 'POST',
      token: tamperStudentToken,
      body: { sessionId: session.id, score: 20 },
    });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.json?.data?.score, null);
    assert.equal(submitRes.json?.data?.resultsPublished, false);
    assert.equal(memoryStore.sessions.find((s) => s.id === session.id)?.score, 0);
  });

  await t.test('6. Never exposes hidden test case inputs, expected outputs, or marks to students', async () => {
    const qId = 'q-secret-check';
    await QuestionService.createQuestion({
      id: qId,
      title: 'Secret Protection Test',
      difficulty: 'EASY',
      marks: 20,
      testcases: [
        { id: 'pub-sec', input: 'public-in', expected_output: 'public-out', is_hidden: false },
        { id: 'hid-sec-1', input: 'SECRET_INPUT_42', expected_output: 'SECRET_OUTPUT_99', is_hidden: true, marks: 8 },
        { id: 'hid-sec-2', input: 'SECRET_INPUT_77', expected_output: 'SECRET_OUTPUT_88', is_hidden: true, marks: 12 },
      ],
    });
    const secretTest = await TestService.createTest({
      id: 'test-secret-check',
      title: 'Secret Protection Assessment',
      question_ids: [qId],
      is_equal_marks: false,
      status: 'ACTIVE',
      start_time: new Date(Date.now() - 60000).toISOString(),
      end_time: new Date(Date.now() + 3600000).toISOString(),
    });

    // Before starting a session, unallocated question bank question cannot be read directly
    const preStartRes = await apiReq(baseUrl, `/api/questions/${qId}`, { token: studentToken });
    assert.equal(preStartRes.status, 403);

    // Student starts assessment -> gets qId allocated to their session
    await SessionService.startOrRestoreSession(secretTest.id, 'usr-student-marks', 'Mark Student');

    // Student GET /api/questions/:id for allocated question
    const stuQRes = await apiReq(baseUrl, `/api/questions/${qId}`, { token: studentToken });
    assert.equal(stuQRes.status, 200);
    const stuQStr = JSON.stringify(stuQRes.json);
    assert.equal(stuQStr.includes('SECRET_INPUT_42'), false);
    assert.equal(stuQStr.includes('SECRET_OUTPUT_99'), false);
    assert.equal(stuQStr.includes('hid-sec-1'), false);

    // Student GET /api/questions
    const stuListRes = await apiReq(baseUrl, '/api/questions?limit=50', { token: studentToken });
    assert.equal(stuListRes.status, 200);
    const stuListStr = JSON.stringify(stuListRes.json);
    assert.equal(stuListStr.includes('SECRET_INPUT_42'), false);
    assert.equal(stuListStr.includes('SECRET_OUTPUT_99'), false);

    // Student POST /api/code/run with questionId
    const runRes = await apiReq(baseUrl, '/api/code/run', {
      method: 'POST',
      token: studentToken,
      body: {
        questionId: qId,
        language: 'javascript',
        sourceCode: 'console.log("public-out");',
      },
    });
    assert.equal(runRes.status, 200);
    const runStr = JSON.stringify(runRes.json);
    assert.equal(runStr.includes('SECRET_INPUT_42'), false);
    assert.equal(runStr.includes('SECRET_OUTPUT_99'), false);
    assert.equal(runStr.includes('marksAwarded'), false);
    assert.equal(runStr.includes('maxMarks'), false);
    assert.equal(runRes.json?.data?.totalTestCases, 1);
    assert.ok(runRes.json?.data?.testCaseResults.every((result) => result.isPublic));

    // Student POST /api/code/submit
    const stuSubmitRes = await apiReq(baseUrl, '/api/code/submit', {
      method: 'POST',
      token: studentToken,
      body: {
        testId: 'test-example-20',
        questionId: qId,
        language: 'javascript',
        sourceCode: 'console.log("SECRET_OUTPUT_99");',
      },
    });
    assert.equal(stuSubmitRes.status, 201);
    const hiddenExecResult = stuSubmitRes.json.data.execResult.testCaseResults.find((r) => !r.isPublic);
    assert.ok(hiddenExecResult);
    assert.equal(hiddenExecResult.input, '[Hidden]');
    assert.equal(hiddenExecResult.expectedOutput, '[Hidden]');
    assert.equal(hiddenExecResult.marksAwarded, undefined);
    assert.equal(hiddenExecResult.maxMarks, undefined);

    const hiddenSubResult = stuSubmitRes.json.data.results.find((r) => r.is_hidden);
    assert.ok(hiddenSubResult);
    assert.equal(hiddenSubResult.input, '[Hidden]');
    assert.equal(hiddenSubResult.expected_output, '[Hidden]');
    assert.equal(hiddenSubResult.marks_awarded, undefined);
    assert.equal(hiddenSubResult.max_marks, undefined);

    // Faculty GET /api/submissions/:id CAN still audit hidden test case marks
    const facSubRes = await apiReq(baseUrl, `/api/submissions/${stuSubmitRes.json.data.submissionId}`, {
      token: facultyToken,
    });
    assert.equal(facSubRes.status, 200);
    const facHiddenRes = facSubRes.json.data.testcase_results.find((r) => r.is_hidden);
    assert.equal(facHiddenRes.max_marks, 8);
    assert.equal(facHiddenRes.marks_awarded, 8);
  });
});
