import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { app } from '../server.js';
import { memoryStore } from '../services/supabaseService.js';
import { SessionService } from '../services/sessionService.js';

const JWT_SECRET = process.env.JWT_SECRET;
const makeToken = (user) => jwt.sign(user, JWT_SECRET);

const studentA = {
  id: 'stu-lifecycle-a',
  email: 'stu.a@drngpit.ac.in',
  name: 'Student A',
  role: 'STUDENT',
  registerNumber: '710722104001',
};

const studentB = {
  id: 'stu-lifecycle-b',
  email: 'stu.b@drngpit.ac.in',
  name: 'Student B',
  role: 'STUDENT',
  registerNumber: '710722104002',
};

const testQuestions = [
  {
    id: 'q-life-1',
    title: 'Sum of Two Numbers',
    points: 20,
    marks: 20,
    difficulty: 'EASY',
    testCases: [
      { id: 'tc-1', input: '2 3', expectedOutput: '5', isHidden: false, marks: 10 },
      { id: 'tc-2', input: '10 20', expectedOutput: '30', isHidden: true, marks: 10 },
    ],
  },
];

function createAssessment(id, overrides = {}) {
  return {
    id,
    title: `Lifecycle Assessment ${id}`,
    status: 'ACTIVE',
    duration_minutes: 60,
    durationMinutes: 60,
    total_marks: 20,
    totalPoints: 20,
    max_attempts: 1,
    maxAttempts: 1,
    allowRetake: false,
    start_time: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    end_time: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    question_ids: ['q-life-1'],
    questions: testQuestions,
    results_published: false,
    resultsPublished: false,
    ...overrides,
  };
}

test('Assessment Attempt Lifecycle & Status Synchronization', async (t) => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const priorUsers = memoryStore.users;
  const priorTests = memoryStore.tests;
  const priorQuestions = memoryStore.questions;
  const priorSessions = memoryStore.sessions;
  const priorSubmissions = memoryStore.submissions;

  memoryStore.users = [studentA, studentB];
  memoryStore.questions = [...testQuestions];
  memoryStore.tests = [
    createAssessment('asm-single-1', { max_attempts: 1, maxAttempts: 1, allowRetake: false }),
    createAssessment('asm-multi-2', { max_attempts: 2, maxAttempts: 2, allowRetake: true }),
    createAssessment('asm-cancelled-1', { status: 'CANCELLED' }),
    createAssessment('asm-expired-1', {
      status: 'CLOSED',
      start_time: new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString(),
      end_time: new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString(),
    }),
  ];
  memoryStore.sessions = [];
  memoryStore.submissions = [];

  t.after(async () => {
    memoryStore.users = priorUsers;
    memoryStore.tests = priorTests;
    memoryStore.questions = priorQuestions;
    memoryStore.sessions = priorSessions;
    memoryStore.submissions = priorSubmissions;
    await new Promise((resolve) => server.close(resolve));
  });

  const tokenA = makeToken(studentA);
  const authHeaders = (tok = tokenA) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${tok}`,
  });

  await t.test('1. Initial status is not_started before starting', async () => {
    const res = await fetch(`${baseUrl}/api/tests/asm-single-1/attempt`, {
      headers: authHeaders(),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data.canonical_status || 'not_started', 'not_started');

    const status = SessionService.getCanonicalAttemptStatus(null, memoryStore.tests[0]);
    assert.equal(status, 'not_started');
  });

  let firstAttemptId = null;

  await t.test('2. Concurrent start requests create exactly one IN_PROGRESS attempt (deduplicated)', async () => {
    const [res1, res2] = await Promise.all([
      fetch(`${baseUrl}/api/assessments/asm-single-1/start`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({}),
      }),
      fetch(`${baseUrl}/api/assessments/asm-single-1/start`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({}),
      }),
    ]);

    assert.ok([200, 201].includes(res1.status), `Expected 200 or 201, got ${res1.status}`);
    assert.ok([200, 201].includes(res2.status), `Expected 200 or 201, got ${res2.status}`);
    const body1 = await res1.json();
    const body2 = await res2.json();

    assert.equal(body1.data.session.id, body2.data.session.id);
    assert.equal(body1.data.session.attemptNumber, 1);
    assert.equal(body1.data.session.attempt_status, 'IN_PROGRESS');
    assert.equal(body1.data.session.canonical_status, 'in_progress');
    firstAttemptId = body1.data.session.id;

    const studentASessions = memoryStore.sessions.filter(
      (s) => s.test_id === 'asm-single-1' && s.student_id === studentA.id
    );
    assert.equal(studentASessions.length, 1);
  });

  await t.test('3. Submitting marks completed atomically, is idempotent, and permanently blocks restart on single-attempt', async () => {
    const submitRes = await fetch(`${baseUrl}/api/assessments/asm-single-1/submit`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ sessionId: firstAttemptId, reason: 'CANDIDATE_SUBMIT' }),
    });
    assert.equal(submitRes.status, 200);
    const submitBody = await submitRes.json();
    const submitted = submitBody.data?.session || submitBody.data;

    assert.equal(submitted.id, firstAttemptId);
    assert.equal(submitted.status, 'SUBMITTED');
    assert.equal(submitted.state, 'SUBMITTED');
    assert.equal(submitted.attempt_status, 'SUBMITTED');
    assert.equal(submitted.canonical_status, 'completed');
    assert.ok(submitted.submitted_at);
    assert.ok(submitted.completed_at);

    // Duplicate submit does not create new attempt or overwrite timestamp
    const dupSubmitRes = await fetch(`${baseUrl}/api/assessments/asm-single-1/submit`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ sessionId: firstAttemptId, reason: 'CANDIDATE_SUBMIT' }),
    });
    assert.equal(dupSubmitRes.status, 200);
    const dupBody = await dupSubmitRes.json();
    const dupSession = dupBody.data?.session || dupBody.data;
    assert.equal(dupSession.id, firstAttemptId);
    assert.equal(dupSession.submitted_at, submitted.submitted_at);

    // Attempting to start again after completion is blocked with 409 MAX_ATTEMPTS_REACHED
    const restartRes = await fetch(`${baseUrl}/api/assessments/asm-single-1/start`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    assert.equal(restartRes.status, 409);
    const restartErr = await restartRes.json();
    assert.equal(restartErr.error?.code || restartErr.code, 'MAX_ATTEMPTS_REACHED');

    // GET /api/tests/:id/attempt returns completed status, NEVER NOT_STARTED
    const attemptRes = await fetch(`${baseUrl}/api/tests/asm-single-1/attempt`, {
      headers: authHeaders(),
    });
    assert.equal(attemptRes.status, 200);
    const attemptBody = await attemptRes.json();
    assert.equal(attemptBody.data.canonical_status, 'completed');
    assert.equal(attemptBody.data.state, 'SUBMITTED');

    // Normalized listing via /api/attempts returns canonical completed status
    const listRes = await fetch(`${baseUrl}/api/attempts?studentId=${studentA.id}`, {
      headers: authHeaders(),
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    const rows = listBody.data.filter((r) => (r.assessmentId || r.test_id) === 'asm-single-1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].canonical_status, 'completed');
    assert.equal(rows[0].state, 'SUBMITTED');
  });

  await t.test('4. Stale /api/db/save cannot revert a SUBMITTED attempt back to ACTIVE', async () => {
    const staleRes = await fetch(`${baseUrl}/api/db/save`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        table: 'attempts',
        id: firstAttemptId,
        data: {
          id: firstAttemptId,
          assessmentId: 'asm-single-1',
          candidateId: studentA.id,
          state: 'ACTIVE',
          status: 'ACTIVE',
          attempt_status: 'IN_PROGRESS',
          timeLeftSec: 3000,
        },
      }),
    });
    assert.equal(staleRes.status, 200);

    const stored = memoryStore.sessions.find((s) => s.id === firstAttemptId);
    assert.equal(stored.status, 'SUBMITTED');
    assert.equal(stored.state, 'SUBMITTED');
    assert.equal(stored.attempt_status, 'SUBMITTED');
    assert.equal(stored.canonical_status, 'completed');
  });

  await t.test('5. Multi-attempt assessment allows retake as Attempt #2 without overwriting Attempt #1, then blocks Attempt #3', async () => {
    const start1 = await fetch(`${baseUrl}/api/assessments/asm-multi-2/start`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    assert.ok([200, 201].includes(start1.status));
    const att1 = (await start1.json()).data.session;
    assert.equal(att1.attemptNumber, 1);

    const sub1 = await fetch(`${baseUrl}/api/assessments/asm-multi-2/submit`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ sessionId: att1.id }),
    });
    assert.equal(sub1.status, 200);

    const start2 = await fetch(`${baseUrl}/api/assessments/asm-multi-2/start`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    assert.ok([200, 201].includes(start2.status));
    const att2 = (await start2.json()).data.session;
    assert.notEqual(att2.id, att1.id);
    assert.equal(att2.attemptNumber, 2);

    const sub2 = await fetch(`${baseUrl}/api/assessments/asm-multi-2/submit`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ sessionId: att2.id }),
    });
    assert.equal(sub2.status, 200);

    const start3 = await fetch(`${baseUrl}/api/assessments/asm-multi-2/start`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    assert.equal(start3.status, 409);

    const preserved = memoryStore.sessions
      .filter((s) => s.test_id === 'asm-multi-2' && s.student_id === studentA.id)
      .sort((a, b) => Number(a.attempt_number || 0) - Number(b.attempt_number || 0));
    assert.equal(preserved.length, 2);
    assert.equal(preserved[0].attempt_number, 1);
    assert.equal(preserved[1].attempt_number, 2);
  });

  await t.test('6. Cancelled and Expired assessments enforce terminal status and block starting', async () => {
    const cancelRes = await fetch(`${baseUrl}/api/assessments/asm-cancelled-1/start`, {
      method: 'POST',
      headers: authHeaders(makeToken(studentB)),
      body: JSON.stringify({}),
    });
    assert.equal(cancelRes.status, 409);

    assert.equal(SessionService.getCanonicalAttemptStatus(null, memoryStore.tests[2]), 'cancelled');
    assert.equal(SessionService.getCanonicalAttemptStatus(null, memoryStore.tests[3]), 'expired');
  });
});
