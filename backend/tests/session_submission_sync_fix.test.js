import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { app } from '../server.js';
import {
  memoryStore,
  persistRecordToSupabase,
} from '../services/supabaseService.js';
import { SessionService } from '../services/sessionService.js';
import { auditCorruptedRecords, isNonSessionRecord } from '../scripts/audit-corrupted-sessions.js';

const JWT_SECRET = process.env.JWT_SECRET;
const makeToken = (user) => jwt.sign(user, JWT_SECRET);

async function apiReq(baseUrl, path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

test('Critical Assessment Submission, Session Identity, Proctoring & Sync Fix', async (t) => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const priorUsers = memoryStore.users;
  const priorTests = memoryStore.tests;
  const priorQuestions = memoryStore.questions;
  const priorSessions = memoryStore.sessions;
  const priorSubmissions = memoryStore.submissions;
  const priorProctorEvents = memoryStore.proctoring_events;
  const priorResults = memoryStore.results;

  const student1 = {
    id: 'stu-sync-1',
    email: 'stu1.sync@drngpit.ac.in',
    name: 'Sync Student 1',
    role: 'STUDENT',
    registerNumber: '710722104101',
  };
  const student2 = {
    id: 'stu-sync-2',
    email: 'stu2.sync@drngpit.ac.in',
    name: 'Sync Student 2',
    role: 'STUDENT',
    registerNumber: '710722104102',
  };
  const facultyUser = {
    id: 'fac-sync-1',
    email: 'faculty.sync@drngpit.ac.in',
    name: 'Sync Faculty',
    role: 'FACULTY',
  };

  const question1 = {
    id: 'q-sync-1',
    title: 'Double Input',
    points: 20,
    marks: 20,
    difficulty: 'EASY',
    testCases: [
      { id: 'tc-pub-1', input: '3', expectedOutput: '6', isPublic: true, isHidden: false, is_hidden: false, marks: 10 },
      { id: 'tc-hid-1', input: '21', expectedOutput: '42', isPublic: false, isHidden: true, is_hidden: true, marks: 10 },
    ],
  };

  const test1 = {
    id: 'asm-sync-1',
    title: 'Synchronization Assessment',
    status: 'ACTIVE',
    duration_minutes: 60,
    durationMinutes: 60,
    total_marks: 20,
    totalPoints: 20,
    max_attempts: 1,
    maxAttempts: 1,
    allowRetake: false,
    results_published: false,
    resultsPublished: false,
    start_time: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    end_time: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    question_ids: ['q-sync-1'],
    questions: [question1],
    allowedLanguages: ['javascript', 'python'],
  };

  memoryStore.users = [student1, student2, facultyUser];
  memoryStore.questions = [question1];
  memoryStore.tests = [test1];
  memoryStore.sessions = [];
  memoryStore.submissions = [];
  memoryStore.proctoring_events = [];
  memoryStore.results = [];

  const stu1Token = makeToken(student1);
  const stu2Token = makeToken(student2);
  const facToken = makeToken(facultyUser);

  t.after(async () => {
    memoryStore.users = priorUsers;
    memoryStore.tests = priorTests;
    memoryStore.questions = priorQuestions;
    memoryStore.sessions = priorSessions;
    memoryStore.submissions = priorSubmissions;
    memoryStore.proctoring_events = priorProctorEvents;
    memoryStore.results = priorResults;
    await new Promise((resolve) => server.close(resolve));
  });

  let activeSessionId;

  await t.test('1. Rejects proctoring/result/log IDs everywhere assessment session IDs are expected', async () => {
    assert.equal(SessionService.isValidSessionId('sess-1797785637210-954'), true);
    assert.equal(SessionService.isValidSessionId('evt-sess-1797785637210-954-TAB_SWITCH-1797785719395'), false);
    assert.equal(SessionService.isValidSessionId('res-res-sess-1797785637210-954'), false);
    assert.equal(isNonSessionRecord({ id: 'evt-sess-1-TAB_SWITCH-1' }).invalid, true);
    assert.equal(isNonSessionRecord({ id: 'sess-1797785637210-954', test_id: 'asm-sync-1', student_id: 'stu-sync-1' }).invalid, false);

    const startRes = await apiReq(baseUrl, '/api/assessments/asm-sync-1/start', {
      method: 'POST',
      token: stu1Token,
    });
    assert.equal(startRes.status, 201);
    activeSessionId = startRes.json.data.session.id;
    assert.ok(activeSessionId.startsWith('sess-'));

    const corruptEvtId = `evt-${activeSessionId}-WARNING_ACKNOWLEDGED-${Date.now()}`;
    const corruptResId = `res-${activeSessionId}`;

    const dbSaveCorruptEvt = await apiReq(baseUrl, '/api/db/save', {
      method: 'POST',
      token: stu1Token,
      body: {
        table: 'attempts',
        id: corruptEvtId,
        data: { assessmentId: 'asm-sync-1', studentId: student1.id, isProctoringEvent: true },
      },
    });
    assert.equal(dbSaveCorruptEvt.status, 400);
    assert.equal(dbSaveCorruptEvt.json.error.code, 'INVALID_SESSION_ID');

    const dbSaveCorruptRes = await apiReq(baseUrl, '/api/db/save', {
      method: 'POST',
      token: stu1Token,
      body: {
        table: 'sessions',
        id: corruptResId,
        data: { assessmentId: 'asm-sync-1', studentId: student1.id },
      },
    });
    assert.equal(dbSaveCorruptRes.status, 400);

    const hbCorrupt = await apiReq(baseUrl, `/api/sessions/${corruptEvtId}/heartbeat`, {
      method: 'POST',
      token: stu1Token,
    });
    assert.equal(hbCorrupt.status, 400);

    const submitCorrupt = await apiReq(baseUrl, '/api/code/submit', {
      method: 'POST',
      token: stu1Token,
      body: {
        assessmentId: 'asm-sync-1',
        sessionId: corruptEvtId,
        questionId: 'q-sync-1',
        language: 'javascript',
        sourceCode: 'console.log(6);',
      },
    });
    assert.equal(submitCorrupt.status, 400);

    const auditSummary = auditCorruptedRecords({
      attempts: [{ id: corruptEvtId }, { id: activeSessionId, test_id: 'asm-sync-1', student_id: student1.id }],
      sessions: [{ id: corruptResId }],
    });
    assert.equal(auditSummary.summary.corruptedAttemptRows, 1);
    assert.equal(auditSummary.summary.corruptedSessionRows, 1);
  });

  await t.test('2. Proctoring endpoints persist events separately, preserve session ID, and enforce ownership', async () => {
    const proctorRes = await apiReq(baseUrl, '/api/proctoring/events', {
      method: 'POST',
      token: stu1Token,
      body: {
        sessionId: activeSessionId,
        assessmentId: 'asm-sync-1',
        type: 'TAB_SWITCH',
        metadata: { warningMessage: 'Switched tab' },
      },
    });
    assert.equal(proctorRes.status, 201);
    assert.equal(proctorRes.json.data.sessionId, activeSessionId);
    assert.equal(memoryStore.sessions.length, 1);
    assert.equal(memoryStore.sessions[0].id, activeSessionId);
    assert.equal(memoryStore.proctoring_events.length, 1);

    // Other student cannot log proctoring event on student1's session
    const crossProctor = await apiReq(baseUrl, '/api/proctoring/events', {
      method: 'POST',
      token: stu2Token,
      body: {
        sessionId: activeSessionId,
        assessmentId: 'asm-sync-1',
        type: 'TAB_SWITCH',
      },
    });
    assert.equal(crossProctor.status, 403);

    // Faculty reviews proctoring event cleanly
    const eventId = proctorRes.json.data.id;
    const reviewRes = await apiReq(baseUrl, `/api/proctoring/events/${eventId}/review`, {
      method: 'PUT',
      token: facToken,
      body: { reviewStatus: 'REVIEWED', notes: 'Verified false alarm' },
    });
    assert.equal(reviewRes.status, 200);
    assert.equal(reviewRes.json.data.reviewStatus, 'REVIEWED');
  });

  await t.test('3. Coding submission succeeds end-to-end, blocks direct results write, and is resilient to PGRST204', async () => {
    // Frontend direct write to results table is blocked with 403
    const illegalResultWrite = await apiReq(baseUrl, '/api/db/save', {
      method: 'POST',
      token: stu1Token,
      body: {
        table: 'results',
        id: `res-${activeSessionId}`,
        data: { assessmentId: 'asm-sync-1', studentId: student1.id, score: 20 },
      },
    });
    assert.equal(illegalResultWrite.status, 403);

    // Student submits correct JavaScript code -> 201, evaluated on backend, hidden testcases redacted while unpublished
    const submitOk = await apiReq(baseUrl, '/api/code/submit', {
      method: 'POST',
      token: stu1Token,
      body: {
        assessmentId: 'asm-sync-1',
        sessionId: activeSessionId,
        questionId: 'q-sync-1',
        language: 'javascript',
        sourceCode: "const fs = require('fs'); const n = Number(fs.readFileSync(0, 'utf8').trim()); console.log(n * 2);",
        submissionId: `sub-${activeSessionId}-q-sync-1`,
      },
    });
    assert.equal(submitOk.status, 201);
    assert.equal(submitOk.json.data.execResult.status, 'Submitted');
    assert.equal(submitOk.json.data.execResult.score, undefined);
    // Internal memoryStore holds full marks (20/20)
    assert.equal(memoryStore.submissions[0].score, 20);
    assert.equal(memoryStore.submissions[0].passed_count, 2);

    // Compilation/syntax error code awards 0 marks and preserves diagnostics
    const submitBad = await apiReq(baseUrl, '/api/code/submit', {
      method: 'POST',
      token: stu1Token,
      body: {
        assessmentId: 'asm-sync-1',
        sessionId: activeSessionId,
        questionId: 'q-sync-1',
        language: 'javascript',
        sourceCode: 'const broken = ;',
        submissionId: `sub-${activeSessionId}-q-sync-1-bad`,
      },
    });
    assert.equal(submitBad.status, 201);
    assert.equal(submitBad.json.data.submission.score, null);
    const storedBad = memoryStore.submissions.find((s) => s.id === `sub-${activeSessionId}-q-sync-1-bad`);
    assert.equal(storedBad.score, 0);

    // Re-submit good solution with a newer timestamp so the final valid submission holds 20/20
    const submitRecover = await apiReq(baseUrl, '/api/code/submit', {
      method: 'POST',
      token: stu1Token,
      body: {
        assessmentId: 'asm-sync-1',
        sessionId: activeSessionId,
        questionId: 'q-sync-1',
        language: 'javascript',
        sourceCode: "const fs = require('fs'); const n = Number(fs.readFileSync(0, 'utf8').trim()); console.log(n * 2);",
        submissionId: `sub-${activeSessionId}-q-sync-1-ok`,
      },
    });
    assert.equal(submitRecover.status, 201);
    const storedRecovered = memoryStore.submissions.find((s) => s.id === `sub-${activeSessionId}-q-sync-1-ok`);
    assert.equal(storedRecovered.score, 20);

    // Simulated PGRST204 missing-column retry in persistRecordToSupabase
    let calls = 0;
    const droppedCols = [];
    const fakeSupabase = {
      from() {
        return {
          async upsert(payload) {
            calls += 1;
            const keys = Object.keys(payload);
            if (keys.includes('hidden_passed_count')) {
              droppedCols.push('hidden_passed_count');
              return {
                data: null,
                error: { code: 'PGRST204', message: "Could not find the 'hidden_passed_count' column of 'submissions' in the schema cache" },
              };
            }
            return { data: [payload], error: null };
          },
        };
      },
    };
    const pgrstResult = await persistRecordToSupabase(
      'submissions',
      {
        id: 'sub-pgrst-test',
        score: 20,
        hidden_passed_count: 1,
      },
      {},
      fakeSupabase
    );
    assert.equal(calls, 2);
    assert.deepEqual(droppedCols, ['hidden_passed_count']);
    assert.equal(pgrstResult.table, 'submissions');
    assert.equal(pgrstResult.data[0].hidden_passed_count, undefined);

    // Stripping >10 PGRST204 columns (including candidate_register_no) succeeds without hitting strip limit
    const manyMissingCols = [
      'col1', 'col2', 'col3', 'col4', 'col5', 'col6',
      'col7', 'col8', 'col9', 'col10', 'col11', 'candidate_register_no',
    ];
    let multiCalls = 0;
    const multiFakeSupabase = {
      from() {
        return {
          async upsert(payload) {
            multiCalls += 1;
            const nextMissing = manyMissingCols.find((c) => Object.prototype.hasOwnProperty.call(payload, c));
            if (nextMissing) {
              return {
                data: null,
                error: { code: 'PGRST204', message: `Could not find the '${nextMissing}' column of 'attempts' in the schema cache` },
              };
            }
            return { data: [payload], error: null };
          },
        };
      },
    };
    const multiRow = { id: 'att-pgrst-12', ...Object.fromEntries(manyMissingCols.map((c) => [c, 'val'])) };
    const multiRes = await persistRecordToSupabase('attempts', multiRow, {}, multiFakeSupabase);
    assert.equal(multiCalls, 13);
    assert.equal(multiRes.data[0].candidate_register_no, undefined);

    // Legacy table='sessions' saves succeed via attempts table config
    const legacySessionsSave = await apiReq(baseUrl, '/api/db/save', {
      method: 'POST',
      token: stu1Token,
      body: {
        table: 'sessions',
        id: activeSessionId,
        data: { assessmentId: 'asm-sync-1', studentId: student1.id, candidateRegisterNo: '710722104101' },
      },
    });
    assert.equal(legacySessionsSave.status, 200);
  });

  await t.test('4. Temporary vs explicit session end & idempotent finalization remove live status and block late submits', async () => {
    // Temporary disconnect keeps session ACTIVE
    const tempDisconnect = await apiReq(baseUrl, `/api/sessions/${activeSessionId}/end`, {
      method: 'POST',
      token: stu1Token,
      body: { explicit: false, reason: 'TAB_HIDDEN' },
    });
    assert.equal(tempDisconnect.status, 200);
    const afterTemp = await SessionService.getSessionById(activeSessionId);
    assert.equal(afterTemp.state, 'ACTIVE');
    assert.equal(afterTemp.connection_status, 'disconnected');

    // Finalize assessment idempotently via backend endpoint
    const finish1 = await apiReq(baseUrl, '/api/assessments/asm-sync-1/submit', {
      method: 'POST',
      token: stu1Token,
      body: { sessionId: activeSessionId, exitReason: 'Manual Submit' },
    });
    assert.equal(finish1.status, 200);
    const finish2 = await apiReq(baseUrl, '/api/assessments/asm-sync-1/submit', {
      method: 'POST',
      token: stu1Token,
      body: { sessionId: activeSessionId, exitReason: 'Duplicate Retry' },
    });
    assert.equal(finish2.status, 200);

    const finalized = await SessionService.getSessionById(activeSessionId);
    assert.equal(finalized.state, 'SUBMITTED');
    assert.equal(finalized.isLive, false);
    assert.equal(finalized.isActive, false);

    // Finalized session is removed from active live monitoring
    const activeMon = await apiReq(baseUrl, '/api/monitoring/active', { token: facToken });
    assert.equal(activeMon.status, 200);
    const activeIds = (activeMon.json.data || []).map((s) => s.id);
    assert.equal(activeIds.includes(activeSessionId), false);

    // Late /api/code/submit after finalization is rejected
    const lateSubmit = await apiReq(baseUrl, '/api/code/submit', {
      method: 'POST',
      token: stu1Token,
      body: {
        assessmentId: 'asm-sync-1',
        sessionId: activeSessionId,
        questionId: 'q-sync-1',
        language: 'javascript',
        sourceCode: 'console.log(0);',
      },
    });
    assert.equal(lateSubmit.status, 409);

    // Student cannot view score until published, and once published sees authoritative score (20)
    const hiddenResult = await apiReq(baseUrl, '/api/tests/asm-sync-1/my-result', { token: stu1Token });
    assert.equal(hiddenResult.status, 200);
    assert.equal(hiddenResult.json.data.resultsPublished, false);

    await apiReq(baseUrl, '/api/tests/asm-sync-1/publish-results', {
      method: 'PATCH',
      token: facToken,
      body: { resultsPublished: true },
    });
    const publishedResult = await apiReq(baseUrl, '/api/tests/asm-sync-1/my-result', { token: stu1Token });
    assert.equal(publishedResult.status, 200);
    assert.equal(publishedResult.json.data.resultsPublished, true);
    assert.equal(publishedResult.json.data.marksObtained, 20);
  });
});
