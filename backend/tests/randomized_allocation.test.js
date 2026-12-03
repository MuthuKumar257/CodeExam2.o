import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import jwt from 'jsonwebtoken';
import { app } from '../server.js';
import { memoryStore } from '../services/supabaseService.js';
import { QuestionService } from '../services/questionService.js';
import { TestService } from '../services/testService.js';
import { SessionService } from '../services/sessionService.js';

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

test('Automatic Randomized Question Allocation by Difficulty', async (t) => {
  const { server, baseUrl } = await startServer();
  const snapshot = {
    users: [...memoryStore.users],
    questions: [...memoryStore.questions],
    testcases: [...memoryStore.testcases],
    tests: [...memoryStore.tests],
    sessions: [...memoryStore.sessions],
    submissions: [...memoryStore.submissions],
    allocations: [...(memoryStore.allocations || [])],
  };

  t.after(async () => {
    memoryStore.users = snapshot.users;
    memoryStore.questions = snapshot.questions;
    memoryStore.testcases = snapshot.testcases;
    memoryStore.tests = snapshot.tests;
    memoryStore.sessions = snapshot.sessions;
    memoryStore.submissions = snapshot.submissions;
    memoryStore.allocations = snapshot.allocations;
    await new Promise((resolve) => server.close(resolve));
  });

  // Reset isolated store for clean bank testing
  memoryStore.questions = [];
  memoryStore.testcases = [];
  memoryStore.tests = [];
  memoryStore.sessions = [];
  memoryStore.submissions = [];
  memoryStore.allocations = [];

  memoryStore.users.push(
    {
      id: 'stu-rand-1',
      name: 'Alice Student',
      email: 'alice.rand@test.edu',
      register_number: 'REG202601',
      role: 'STUDENT',
    },
    {
      id: 'stu-rand-2',
      name: 'Bob Student',
      email: 'bob.rand@test.edu',
      register_number: 'REG202602',
      role: 'STUDENT',
    }
  );

  const adminToken = createToken({ id: 'usr-admin-rand', email: 'admin.rand@test.edu', role: 'ADMIN' });
  const facultyToken = createToken({ id: 'usr-fac-rand', email: 'fac.rand@test.edu', role: 'FACULTY' });
  const stu1Token = createToken({ id: 'stu-rand-1', email: 'alice.rand@test.edu', role: 'STUDENT', name: 'Alice Student' });
  const stu2Token = createToken({ id: 'stu-rand-2', email: 'bob.rand@test.edu', role: 'STUDENT', name: 'Bob Student' });

  // Seed Question Bank: 4 Easy (10 marks each), 4 Medium (20 marks each), 2 Hard (30 marks each)
  const easyIds = ['q-e1', 'q-e2', 'q-e3', 'q-e4'];
  const mediumIds = ['q-m1', 'q-m2', 'q-m3', 'q-m4'];
  const hardIds = ['q-h1', 'q-h2'];

  for (const id of easyIds) {
    await QuestionService.createQuestion({
      id,
      title: `Easy Question ${id}`,
      difficulty: 'Easy',
      marks: 10,
      testcases: [
        { id: `${id}-pub`, input: '1', expected_output: '1', is_hidden: false },
        { id: `${id}-h1`, input: '2', expected_output: '4', is_hidden: true, marks: 4 },
        { id: `${id}-h2`, input: '3', expected_output: '9', is_hidden: true, marks: 6 },
      ],
    });
  }
  for (const id of mediumIds) {
    await QuestionService.createQuestion({
      id,
      title: `Medium Question ${id}`,
      difficulty: 'medium',
      marks: 20,
      testcases: [
        { id: `${id}-pub`, input: '1', expected_output: '1', is_hidden: false },
        { id: `${id}-h1`, input: '5', expected_output: '25', is_hidden: true, marks: 20 },
      ],
    });
  }
  for (const id of hardIds) {
    await QuestionService.createQuestion({
      id,
      title: `Hard Question ${id}`,
      difficulty: 'HARD',
      marks: 30,
      testcases: [
        { id: `${id}-pub`, input: '1', expected_output: '1', is_hidden: false },
        { id: `${id}-h1`, input: '6', expected_output: '36', is_hidden: true, marks: 10 },
        { id: `${id}-h2`, input: '7', expected_output: '49', is_hidden: true, marks: 20 },
      ],
    });
  }

  await t.test('1. Question bank enforces & normalizes Easy / Medium / Hard difficulty classification', async () => {
    const qRes = await apiReq(baseUrl, '/api/questions?limit=50', { token: facultyToken });
    assert.equal(qRes.status, 200);
    assert.equal(qRes.json.data.length, 10);
    for (const q of qRes.json.data) {
      assert.ok(['EASY', 'MEDIUM', 'HARD'].includes(q.difficulty));
    }

    const badDiffRes = await apiReq(baseUrl, '/api/questions', {
      method: 'POST',
      token: facultyToken,
      body: { id: 'q-bad-diff', title: 'Invalid Diff', difficulty: 'IMPOSSIBLE', marks: 10 },
    });
    assert.equal(badDiffRes.status, 400);
    assert.equal(badDiffRes.json.error?.code, 'INVALID_DIFFICULTY');
  });

  await t.test('2. Validates sufficient questions exist in each difficulty category before publishing', async () => {
    const insufficientRes = await apiReq(baseUrl, '/api/tests', {
      method: 'POST',
      token: facultyToken,
      body: {
        id: 'test-insufficient',
        title: 'Insufficient Hard Pool',
        randomizeQuestions: true,
        easyCount: 2,
        mediumCount: 2,
        hardCount: 3, // Only 2 exist in bank!
        questionPoolMode: 'BANK',
        status: 'ACTIVE',
      },
    });
    assert.equal(insufficientRes.status, 400);
    assert.equal(insufficientRes.json.error?.code, 'INSUFFICIENT_HARD_QUESTIONS');

    const zeroTotalRes = await apiReq(baseUrl, '/api/tests/validate-allocation', {
      method: 'POST',
      token: adminToken,
      body: {
        randomizeQuestions: true,
        randomizeByDifficulty: true,
        easyCount: 0,
        mediumCount: 0,
        hardCount: 0,
        questionPoolMode: 'BANK',
      },
    });
    assert.equal(zeroTotalRes.status, 400);
  });

  let randTestId = 'test-rand-diff-1';
  let stu1AllocatedIds = [];
  let stu2AllocatedIds = [];

  await t.test('3. Allocates unique difficulty-matched shuffled sets per student & preserves original marks', async () => {
    const createRes = await apiReq(baseUrl, '/api/tests', {
      method: 'POST',
      token: facultyToken,
      body: {
        id: randTestId,
        title: 'Midterm Randomized Allocation',
        randomizeQuestions: true,
        easyCount: 2,
        mediumCount: 2,
        hardCount: 1,
        questionPoolMode: 'BANK',
        isEqualMarks: false,
        status: 'ACTIVE',
        start_time: new Date(Date.now() - 60000).toISOString(),
        end_time: new Date(Date.now() + 3600000).toISOString(),
      },
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.json.data.total_questions_count, 5);
    assert.equal(createRes.json.data.easy_count, 2);
    assert.equal(createRes.json.data.medium_count, 2);
    assert.equal(createRes.json.data.hard_count, 1);

    // Student 1 starts test
    const start1 = await apiReq(baseUrl, `/api/tests/${randTestId}/start`, {
      method: 'POST',
      token: stu1Token,
    });
    assert.equal(start1.status, 201);
    const sess1 = start1.json.data.session;
    stu1AllocatedIds = sess1.allocated_question_ids;
    assert.equal(stu1AllocatedIds.length, 5);
    assert.equal(new Set(stu1AllocatedIds).size, 5); // Zero duplicates
    assert.equal(sess1.allocated_easy_count, 2);
    assert.equal(sess1.allocated_medium_count, 2);
    assert.equal(sess1.allocated_hard_count, 1);
    assert.equal(sess1.allocation_status, 'ALLOCATED');
    // Original marks: 2*10 + 2*20 + 1*30 = 90
    assert.equal(sess1.total_marks, 90);
    // Ensure hidden test cases and hidden expected outputs are stripped from returned allocated questions
    for (const aq of start1.json.data.allocatedQuestions) {
      assert.equal((aq.hiddenTestCases || []).length, 0);
      const tcs = [...(aq.testCases || []), ...(aq.testcases || [])];
      assert.equal(tcs.some((tc) => String(tc.id || '').endsWith('-h1') || tc.is_hidden === true || tc.isPublic === false), false);
    }

    // Student 2 starts test -> should receive a UNIQUE disjoint set since enough questions exist!
    const start2 = await apiReq(baseUrl, `/api/tests/${randTestId}/start`, {
      method: 'POST',
      token: stu2Token,
    });
    assert.equal(start2.status, 201);
    const sess2 = start2.json.data.session;
    stu2AllocatedIds = sess2.allocated_question_ids;
    assert.equal(stu2AllocatedIds.length, 5);
    assert.equal(new Set(stu2AllocatedIds).size, 5);
    assert.equal(sess2.allocated_easy_count, 2);
    assert.equal(sess2.allocated_medium_count, 2);
    assert.equal(sess2.allocated_hard_count, 1);
    assert.equal(sess2.total_marks, 90);

    // Completely unique sets across Student 1 & Student 2!
    const overlap = stu1AllocatedIds.filter((id) => stu2AllocatedIds.includes(id));
    assert.equal(overlap.length, 0);

    // Evaluate code submission on allocated question preserves original hidden testcase marks
    const targetEasyId = stu1AllocatedIds.find((id) => easyIds.includes(id));
    const subRes = await apiReq(baseUrl, '/api/code/submit', {
      method: 'POST',
      token: stu1Token,
      body: {
        testId: randTestId,
        sessionId: sess1.id,
        questionId: targetEasyId,
        language: 'javascript',
        sourceCode: 'const x = Number(require("fs").readFileSync(0,"utf8").trim()); console.log(x*x);',
      },
    });
    assert.equal(subRes.status, 201);
    assert.equal(subRes.json.data.resultsPublished, false);
    assert.equal(subRes.json.data.score, undefined);
    const storedSubmission = memoryStore.submissions.find(
      (submission) => submission.session_id === sess1.id && submission.question_id === targetEasyId
    );
    assert.equal(storedSubmission.score, 10);
    assert.equal(storedSubmission.max_score, 10);
  });

  await t.test('4. Reuses same allocation on refresh/reconnect and prevents race conditions', async () => {
    const resume1 = await apiReq(baseUrl, `/api/tests/${randTestId}/start`, {
      method: 'POST',
      token: stu1Token,
    });
    assert.equal(resume1.status, 200);
    assert.equal(resume1.json.data.isRestored, true);
    assert.deepEqual(resume1.json.data.session.allocated_question_ids, stu1AllocatedIds);

    // Concurrent simultaneous starts for a 3rd student must yield identical single allocation
    const stu3Token = createToken({ id: 'stu-rand-3', email: 'carol.rand@test.edu', role: 'STUDENT', name: 'Carol Student' });
    const [c1, c2] = await Promise.all([
      SessionService.startOrRestoreSession(randTestId, 'stu-rand-3', 'Carol Student'),
      SessionService.startOrRestoreSession(randTestId, 'stu-rand-3', 'Carol Student'),
    ]);
    assert.deepEqual(c1.session.allocated_question_ids, c2.session.allocated_question_ids);
    const stu3Allocs = memoryStore.allocations.filter((a) => a.student_id === 'stu-rand-3' && a.assessment_id === randTestId);
    assert.equal(stu3Allocs.length, 1);

    // Verify GET /api/tests/:id/questions returns ONLY Carol's allocated questions
    const testQsRes = await apiReq(baseUrl, `/api/tests/${randTestId}/questions`, { token: stu3Token });
    assert.equal(testQsRes.status, 200);
    assert.deepEqual(testQsRes.json.data.map((q) => q.id), c1.session.allocated_question_ids);
  });

  await t.test('5. Enforces strict security isolation: bank not exposed, cross-student blocked, tampering blocked', async () => {
    // Complete question bank never exposed to student (Student 1 only sees her 5 allocated questions)
    const stu1Questions = await apiReq(baseUrl, '/api/questions?limit=50', { token: stu1Token });
    assert.equal(stu1Questions.status, 200);
    assert.equal(stu1Questions.json.data.length, 5);
    assert.deepEqual(
      new Set(stu1Questions.json.data.map((q) => q.id)),
      new Set(stu1AllocatedIds)
    );

    // /api/db/all also isolates questions & other students' sessions for Student 1
    const dbAllStu1 = await apiReq(baseUrl, '/api/db/all', { token: stu1Token });
    assert.equal(dbAllStu1.status, 200);
    assert.equal(dbAllStu1.json.data.questions.length, 5);
    assert.equal(dbAllStu1.json.data.sessions.every((s) => (s.student_id || s.candidateId) === 'stu-rand-1'), true);

    // Student 1 cannot fetch Student 2's exclusively allocated question via /api/questions/:id
    const stu2OnlyQId = stu2AllocatedIds[0];
    assert.equal(stu1AllocatedIds.includes(stu2OnlyQId), false);
    const crossAccess = await apiReq(baseUrl, `/api/questions/${stu2OnlyQId}`, { token: stu1Token });
    assert.equal(crossAccess.status, 403);

    // Student 1 cannot submit code for Student 2's question
    const sess1 = memoryStore.sessions.find((s) => s.student_id === 'stu-rand-1' && s.test_id === randTestId);
    const crossSubmit = await apiReq(baseUrl, '/api/code/submit', {
      method: 'POST',
      token: stu1Token,
      body: {
        testId: randTestId,
        sessionId: sess1.id,
        questionId: stu2OnlyQId,
        language: 'javascript',
        sourceCode: 'console.log(1);',
      },
    });
    assert.equal(crossSubmit.status, 403);

    // Student 1 cannot overwrite allocated_question_ids via /api/db/save
    const tamperRes = await apiReq(baseUrl, '/api/db/save', {
      method: 'POST',
      token: stu1Token,
      body: {
        table: 'sessions',
        id: sess1.id,
        data: {
          student_id: 'stu-rand-1',
          allocated_question_ids: ['q-e1'],
          questionOrder: ['q-e1'],
        },
      },
    });
    assert.equal(tamperRes.status, 200);
    const sessAfterTamper = memoryStore.sessions.find((s) => s.id === sess1.id);
    assert.deepEqual(sessAfterTamper.allocated_question_ids, stu1AllocatedIds);
  });

  await t.test('6. Manual question selection remains preserved as a separate option', async () => {
    const manualRes = await apiReq(baseUrl, '/api/tests', {
      method: 'POST',
      token: facultyToken,
      body: {
        id: 'test-manual-1',
        title: 'Fixed Manual Assessment',
        randomizeQuestions: false,
        question_ids: ['q-e1', 'q-m1'],
        questionPoolMode: 'CUSTOM',
        isEqualMarks: false,
        status: 'ACTIVE',
        start_time: new Date(Date.now() - 60000).toISOString(),
        end_time: new Date(Date.now() + 3600000).toISOString(),
      },
    });
    assert.equal(manualRes.status, 201);

    const s1 = await apiReq(baseUrl, '/api/tests/test-manual-1/start', { method: 'POST', token: stu1Token });
    const s2 = await apiReq(baseUrl, '/api/tests/test-manual-1/start', { method: 'POST', token: stu2Token });
    assert.deepEqual(s1.json.data.session.allocated_question_ids, ['q-e1', 'q-m1']);
    assert.deepEqual(s2.json.data.session.allocated_question_ids, ['q-e1', 'q-m1']);
    assert.equal(s1.json.data.session.total_marks, 30); // 10 + 20
  });

  await t.test('7. Admin monitoring endpoint exposes per-student allocations and blocks students', async () => {
    const stuForbidden = await apiReq(baseUrl, `/api/monitoring/allocations/${randTestId}`, { token: stu1Token });
    assert.equal(stuForbidden.status, 403);

    const monitorRes = await apiReq(baseUrl, `/api/monitoring/allocations/${randTestId}`, { token: adminToken });
    assert.equal(monitorRes.status, 200);
    const rows = monitorRes.json.data.allocations;
    const aliceRow = rows.find((r) => r.studentId === 'stu-rand-1');
    assert.ok(aliceRow);
    assert.equal(aliceRow.studentName, 'Alice Student');
    assert.equal(aliceRow.registerNumber, 'REG202601');
    assert.equal(aliceRow.easyCount, 2);
    assert.equal(aliceRow.mediumCount, 2);
    assert.equal(aliceRow.hardCount, 1);
    assert.equal(aliceRow.allocationStatus, 'ALLOCATED');
    assert.equal(aliceRow.allocatedQuestions.length, 5);
    assert.deepEqual(aliceRow.allocatedQuestionIds, stu1AllocatedIds);
  });
});
