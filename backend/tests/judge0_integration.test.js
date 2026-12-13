import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import { app } from '../server.js';
import { memoryStore } from '../services/supabaseService.js';
import { clearJudge0LanguageCache, prepareSourceForJudge0 } from '../services/judge0Service.js';
import { clearExecutionRateLimits } from '../middleware/security.js';
import { SubmissionService } from '../services/submissionService.js';

const JWT_SECRET = process.env.JWT_SECRET;
const makeToken = (user) => jwt.sign(user, JWT_SECRET);

const student1 = {
  id: 'j0-stu-1',
  email: 'j0.stu1@drngpit.ac.in',
  name: 'Judge0 Student 1',
  role: 'STUDENT',
};

const student2 = {
  id: 'j0-stu-2',
  email: 'j0.stu2@drngpit.ac.in',
  name: 'Judge0 Student 2',
  role: 'STUDENT',
};

// Intentionally use NON-standard IDs from newer Judge0 catalog to verify dynamic /languages lookup!
const MOCK_JUDGE0_LANGUAGES = [
  { id: 103, name: 'C (GCC 14.1.0)' },
  { id: 75, name: 'C (Clang 7.0.1)' },
  { id: 105, name: 'C++ (GCC 14.1.0)' },
  { id: 91, name: 'Java (JDK 17.0.6)' },
  { id: 109, name: 'Python (3.13.2)' },
  { id: 70, name: 'Python (2.7.17)' },
  { id: 102, name: 'JavaScript (Node.js 22.08.0)' },
  { id: 101, name: 'TypeScript (5.6.2)' },
  { id: 107, name: 'Go (1.23.5)' },
  { id: 108, name: 'Rust (1.85.0)' },
  { id: 51, name: 'C# (Mono 6.6.0.161)' },
  { id: 111, name: 'Kotlin (2.1.10)' },
];

const EXPECTED_TOKEN = 'test-lightsail-judge0-secret-token';

function b64(str) {
  return Buffer.from(String(str ?? ''), 'utf8').toString('base64');
}

function unb64(str) {
  return Buffer.from(String(str ?? ''), 'base64').toString('utf8');
}

test('Judge0 End-to-End Integration (Lightsail Bridge, Dynamic Languages, Async Polling, Security & Reliability)', async (t) => {
  let rejectAllJudge0Auth = false;
  let forceJudge0Down = false;
  let forceStuckInQueue = false;
  const submittedRecords = [];
  const tokenStore = new Map();
  let tokenCounter = 1;

  // Mock Judge0 API server implementing /about, /languages, POST /submissions, GET /submissions/:token
  const judge0Server = http.createServer(async (req, res) => {
    const reqToken = req.headers['x-auth-token'];
    if (rejectAllJudge0Auth || reqToken !== EXPECTED_TOKEN) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized Judge0 token' }));
      return;
    }

    if (forceJudge0Down) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Judge0 worker offline' }));
      return;
    }

    const reqUrl = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && reqUrl.pathname === '/about') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '1.13.1-lightsail-mock' }));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/languages') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(MOCK_JUDGE0_LANGUAGES));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/submissions') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const useBase64 = reqUrl.searchParams.get('base64_encoded') === 'true';

      const decodedSource = useBase64 ? unb64(body.source_code) : String(body.source_code || '');
      const decodedStdin = useBase64 ? unb64(body.stdin) : String(body.stdin || '');
      const token = `j0-tok-${tokenCounter++}-${Date.now()}`;

      submittedRecords.push({
        token,
        language_id: body.language_id,
        source_code: decodedSource,
        stdin: decodedStdin,
        cpu_time_limit: body.cpu_time_limit,
        memory_limit: body.memory_limit,
      });

      let finalPayload;
      if (decodedSource.includes('TRIGGER_COMPILE_ERROR')) {
        finalPayload = {
          token,
          status: { id: 6, description: 'Compilation Error' },
          compile_output: b64('Main.java:1: error: expected ";"'),
          stderr: null,
          stdout: null,
          time: null,
          memory: 1024,
        };
      } else if (decodedSource.includes('TRIGGER_TLE')) {
        finalPayload = {
          token,
          status: { id: 5, description: 'Time Limit Exceeded' },
          stdout: b64('partial output\n'),
          stderr: b64('Killed after CPU limit'),
          time: '5.01',
          memory: 4096,
        };
      } else if (decodedSource.includes('TRIGGER_MLE')) {
        finalPayload = {
          token,
          status: { id: 7, description: 'Runtime Error (SIGKILL)' },
          stderr: b64('Memory limit exceeded while allocating buffer'),
          stdout: null,
          time: '0.12',
          memory: Number(body.memory_limit || 262144),
        };
      } else if (decodedSource.includes('TRIGGER_RUNTIME_ERROR')) {
        finalPayload = {
          token,
          status: { id: 11, description: 'Runtime Error (NZEC)' },
          stderr: b64('Segmentation fault (core dumped)'),
          stdout: null,
          time: '0.02',
          memory: 2048,
        };
      } else if (decodedSource.includes('TRIGGER_WRONG_HIDDEN') && decodedStdin === 'hidden-input') {
        finalPayload = {
          token,
          status: { id: 3, description: 'Accepted' },
          stdout: b64('wrong-hidden-answer\n'),
          stderr: null,
          time: '0.03',
          memory: 15360,
        };
      } else if (decodedSource.includes('TRIGGER_WRONG_OUTPUT')) {
        finalPayload = {
          token,
          status: { id: 3, description: 'Accepted' },
          stdout: b64('incorrect output\n'),
          stderr: null,
          time: '0.02',
          memory: 10240,
        };
      } else {
        // Echo transformed stdin cleanly by language verification marker
        const out = decodedStdin === 'hidden-input' ? 'hidden-expected\n' : `OK:${decodedStdin.trim()}\n`;
        finalPayload = {
          token,
          status: { id: 3, description: 'Accepted' },
          stdout: b64(out),
          stderr: null,
          time: '0.045',
          memory: 24576, // 24 MB
        };
      }

      tokenStore.set(token, { polls: 0, finalPayload });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token }));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname.startsWith('/submissions/')) {
      const token = decodeURIComponent(reqUrl.pathname.replace('/submissions/', ''));
      const entry = tokenStore.get(token);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Token not found' }));
        return;
      }

      entry.polls += 1;
      if (forceStuckInQueue || entry.polls === 1) {
        // Simulate real async In Queue / Processing polling transition
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          token,
          status: { id: entry.polls === 1 ? 1 : 2, description: entry.polls === 1 ? 'In Queue' : 'Processing' },
        }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(entry.finalPayload));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const apiServer = http.createServer(app);
  await new Promise((r) => judge0Server.listen(0, '127.0.0.1', r));
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));

  const judge0BaseUrl = `http://127.0.0.1:${judge0Server.address().port}`;
  const apiBaseUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const envSnapshot = {
    JUDGE0_URL: process.env.JUDGE0_URL,
    JUDGE0_TOKEN: process.env.JUDGE0_TOKEN,
    JUDGE0_TIMEOUT: process.env.JUDGE0_TIMEOUT,
    JUDGE0_POLL_INTERVAL: process.env.JUDGE0_POLL_INTERVAL,
    JUDGE0_MAX_POLL_ATTEMPTS: process.env.JUDGE0_MAX_POLL_ATTEMPTS,
    EXECUTION_RATE_LIMIT_MAX: process.env.EXECUTION_RATE_LIMIT_MAX,
  };

  process.env.JUDGE0_URL = judge0BaseUrl;
  process.env.JUDGE0_TOKEN = EXPECTED_TOKEN;
  process.env.JUDGE0_TIMEOUT = '10';
  process.env.JUDGE0_POLL_INTERVAL = '50';
  process.env.JUDGE0_MAX_POLL_ATTEMPTS = '8';
  clearJudge0LanguageCache();
  clearExecutionRateLimits();

  const priorUsers = memoryStore.users;
  const priorTests = memoryStore.tests;
  const priorQuestions = memoryStore.questions;
  const priorSessions = memoryStore.sessions;
  const priorSubmissions = memoryStore.submissions;

  const qId = 'q-judge0-1';
  const testId = 'test-judge0-1';
  const sess1Id = 'sess-j0-1';
  const sess2Id = 'sess-j0-2';

  memoryStore.users = [student1, student2];
  memoryStore.questions = [
    {
      id: qId,
      title: 'Multi-Language Echo Question',
      marks: 20,
      points: 20,
      testcases: [
        { id: 'tc-pub-1', question_id: qId, input: 'hello', expected_output: 'OK:hello', is_hidden: false },
        { id: 'tc-hid-1', question_id: qId, input: 'hidden-input', expected_output: 'hidden-expected', is_hidden: true, marks: 10 },
        { id: 'tc-hid-2', question_id: qId, input: 'world', expected_output: 'OK:world', is_hidden: true, marks: 10 },
      ],
    },
  ];
  memoryStore.tests = [
    {
      id: testId,
      title: 'Judge0 Assessment',
      status: 'ACTIVE',
      question_ids: [qId],
      resultsPublished: true,
      results_published: true,
      max_attempts: 1,
    },
  ];
  memoryStore.sessions = [
    {
      id: sess1Id,
      test_id: testId,
      student_id: student1.id,
      status: 'ACTIVE',
      attempt_status: 'IN_PROGRESS',
      allocated_question_ids: [qId],
      end_time: '2029-01-01T00:00:00.000Z',
    },
    {
      id: sess2Id,
      test_id: testId,
      student_id: student2.id,
      status: 'ACTIVE',
      attempt_status: 'IN_PROGRESS',
      allocated_question_ids: [qId],
      end_time: '2029-01-01T00:00:00.000Z',
    },
  ];
  memoryStore.submissions = [];

  t.after(async () => {
    for (const [k, v] of Object.entries(envSnapshot)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearJudge0LanguageCache();
    clearExecutionRateLimits();
    memoryStore.users = priorUsers;
    memoryStore.tests = priorTests;
    memoryStore.questions = priorQuestions;
    memoryStore.sessions = priorSessions;
    memoryStore.submissions = priorSubmissions;
    await new Promise((r) => judge0Server.close(r));
    await new Promise((r) => apiServer.close(r));
  });

  const tok1 = makeToken(student1);
  const tok2 = makeToken(student2);

  await t.test('1. Health endpoint verifies Judge0 connectivity, authenticates, resolves dynamic /languages IDs, and hides secrets', async () => {
    const res = await fetch(`${apiBaseUrl}/api/health/judge0`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.reachable, true);
    assert.equal(body.authenticated, true);
    assert.equal(body.version, '1.13.1-lightsail-mock');
    // Confirm dynamic IDs came from /languages (NOT static CE IDs!)
    assert.equal(body.supportedLanguages.c.judge0Id, 103);
    assert.equal(body.supportedLanguages.cpp.judge0Id, 105);
    assert.equal(body.supportedLanguages.java.judge0Id, 91);
    assert.equal(body.supportedLanguages.python.judge0Id, 109);
    assert.equal(body.supportedLanguages.javascript.judge0Id, 102);
    // Ensure Judge0 URL & secret token are NEVER exposed
    const serialized = JSON.stringify(body);
    assert.ok(!serialized.includes(EXPECTED_TOKEN));
    assert.ok(!serialized.includes(judge0BaseUrl));
  });

  await t.test('2. Java class adaptation normalizes package statements and custom class names to Main', () => {
    const transformed = prepareSourceForJudge0(
      { id: 'java' },
      'package org.demo;\npublic class Solution {\n  public static void main(String[] args) {\n    new Solution();\n  }\n}'
    );
    assert.ok(!transformed.includes('package org.demo'));
    assert.ok(transformed.includes('public class Main'));
    assert.ok(transformed.includes('new Main()'));
  });

  await t.test('3. Executes C, C++, Java, and Python via async token polling with custom stdin and memory metrics', async () => {
    const cases = [
      { language: 'c', code: 'int main() { return 0; }', expectedLangId: 103 },
      { language: 'cpp', code: 'int main() { return 0; }', expectedLangId: 105 },
      { language: 'java', code: 'class MyMain { public static void main(String[] a) {} }', expectedLangId: 91 },
      { language: 'python', code: 'print(input())', expectedLangId: 109 },
    ];

    for (const item of cases) {
      const beforeCount = submittedRecords.length;
      const res = await fetch(`${apiBaseUrl}/api/code/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
        body: JSON.stringify({
          language: item.language,
          sourceCode: item.code,
          input: '42',
          expectedOutput: 'OK:42',
          assessmentId: testId,
          sessionId: sess1Id,
          questionId: qId,
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data.status, 'Passed');
      assert.equal(body.data.stdout, 'OK:42\n');
      assert.equal(body.data.executionTimeMs, 45);
      assert.equal(body.data.memoryUsageMb, 24);
      assert.equal(submittedRecords.length, beforeCount + 1);
      assert.equal(submittedRecords[submittedRecords.length - 1].language_id, item.expectedLangId);
    }

    // Execute MUST NOT write question submissions
    assert.equal(memoryStore.submissions.length, 0);
  });

  await t.test('4. Incorrect output, compilation error, runtime error, TLE, and MLE are reported accurately without marking Accepted', async () => {
    const scenarios = [
      { language: 'c', code: 'TRIGGER_WRONG_OUTPUT', expectedOutput: 'OK:1', expectedStatus: 'Wrong Answer' },
      { language: 'java', code: 'TRIGGER_COMPILE_ERROR', expectedStatus: 'Compilation Error' },
      { language: 'cpp', code: 'TRIGGER_RUNTIME_ERROR', expectedStatus: 'Runtime Error' },
      { language: 'python', code: 'TRIGGER_TLE', expectedStatus: 'Time Limit Exceeded' },
      { language: 'cpp', code: 'TRIGGER_MLE', expectedStatus: 'Memory Limit Exceeded' },
    ];

    for (const s of scenarios) {
      const res = await fetch(`${apiBaseUrl}/api/code/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
        body: JSON.stringify({
          language: s.language,
          sourceCode: s.code,
          input: '1',
          expectedOutput: s.expectedOutput,
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.data.status, s.expectedStatus);
      assert.notEqual(body.data.status, 'Passed');
    }
  });

  await t.test('5. Submit evaluates all public + hidden testcases, calculates weighted marks, and never leaks hidden inputs/outputs', async () => {
    // Pass public case + 1 hidden case, fail 1 hidden case -> 10/20 marks
    const partialRes = await fetch(`${apiBaseUrl}/api/code/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
      body: JSON.stringify({
        testId,
        questionId: qId,
        sessionId: sess1Id,
        language: 'python',
        sourceCode: 'TRIGGER_WRONG_HIDDEN',
        submissionId: 'sub-j0-1',
      }),
    });
    assert.equal(partialRes.status, 201);
    const partialBody = await partialRes.json();
    assert.equal(partialBody.data.status, 'Wrong Answer');
    assert.equal(partialBody.data.resultStatus, 'PARTIAL');
    assert.equal(partialBody.data.score, 10);
    assert.equal(partialBody.data.maxScore, 20);
    assert.equal(partialBody.data.hiddenTestCasesPassed, 1);
    assert.equal(partialBody.data.hiddenTotalTestCases, 2);

    const serialized = JSON.stringify(partialBody);
    assert.ok(!serialized.includes('hidden-input'), 'Hidden input must never leak in API response');
    assert.ok(!serialized.includes('hidden-expected'), 'Hidden expected output must never leak in API response');

    // Now submit fully correct solution -> 20/20
    const fullRes = await fetch(`${apiBaseUrl}/api/code/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
      body: JSON.stringify({
        testId,
        questionId: qId,
        sessionId: sess1Id,
        language: 'python',
        sourceCode: 'ALL_OK',
        submissionId: 'sub-j0-1',
      }),
    });
    assert.equal(fullRes.status, 201);
    const fullBody = await fullRes.json();
    assert.equal(fullBody.data.status, 'Accepted');
    assert.equal(fullBody.data.score, 20);
    assert.equal(memoryStore.sessions.find((s) => s.id === sess1Id).score, 20);
  });

  await t.test('6. Judge0 downtime / polling timeout returns 503 WITHOUT corrupting existing student marks or leaking internal URLs', async () => {
    forceJudge0Down = true;
    try {
      const failRes = await fetch(`${apiBaseUrl}/api/code/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
        body: JSON.stringify({
          testId,
          questionId: qId,
          sessionId: sess1Id,
          language: 'python',
          sourceCode: 'ALL_OK',
          submissionId: 'sub-j0-1',
        }),
      });
      assert.equal(failRes.status, 503);
      const failText = await failRes.text();
      assert.ok(!failText.includes(judge0BaseUrl), 'Must never expose internal Judge0 URL');
      assert.ok(!failText.includes(EXPECTED_TOKEN), 'Must never expose Judge0 token');

      // Student 1 previous 20/20 mark and ACCEPTED submission MUST remain intact!
      const savedSub = memoryStore.submissions.find((s) => s.student_id === student1.id && s.question_id === qId);
      assert.equal(savedSub.score, 20);
      assert.equal(savedSub.status, 'ACCEPTED');
      assert.equal(memoryStore.sessions.find((s) => s.id === sess1Id).score, 20);
    } finally {
      forceJudge0Down = false;
    }

    // Also test polling timeout preserves marks cleanly
    forceStuckInQueue = true;
    process.env.JUDGE0_MAX_POLL_ATTEMPTS = '2';
    process.env.JUDGE0_POLL_INTERVAL = '50';
    try {
      const timeoutRes = await fetch(`${apiBaseUrl}/api/code/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
        body: JSON.stringify({
          testId,
          questionId: qId,
          sessionId: sess1Id,
          language: 'python',
          sourceCode: 'ALL_OK',
        }),
      });
      assert.equal(timeoutRes.status, 503);
      assert.equal(memoryStore.sessions.find((s) => s.id === sess1Id).score, 20);
    } finally {
      forceStuckInQueue = false;
      process.env.JUDGE0_MAX_POLL_ATTEMPTS = '8';
    }
  });

  await t.test('7. Concurrent student submissions evaluate independently without cross-contamination', async () => {
    const [r1, r2] = await Promise.all([
      fetch(`${apiBaseUrl}/api/code/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
        body: JSON.stringify({ testId, questionId: qId, sessionId: sess1Id, language: 'c', sourceCode: 'ALL_OK' }),
      }),
      fetch(`${apiBaseUrl}/api/code/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok2}` },
        body: JSON.stringify({ testId, questionId: qId, sessionId: sess2Id, language: 'cpp', sourceCode: 'TRIGGER_WRONG_HIDDEN' }),
      }),
    ]);

    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    const b1 = await r1.json();
    const b2 = await r2.json();
    assert.equal(b1.data.score, 20);
    assert.equal(b2.data.score, 10);
  });

  await t.test('8. Security checks: blocks cross-student session access, oversized payloads, invalid auth token, and enforces rate limiting', async () => {
    // Cross-student run blocked with 403
    const crossRun = await fetch(`${apiBaseUrl}/api/code/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok2}` },
      body: JSON.stringify({
        language: 'python',
        sourceCode: 'print(1)',
        sessionId: sess1Id,
        assessmentId: testId,
        questionId: qId,
      }),
    });
    assert.equal(crossRun.status, 403);

    // Oversized source code rejected with 413
    const hugeCode = 'a'.repeat(70000);
    const oversizedRes = await fetch(`${apiBaseUrl}/api/code/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok1}` },
      body: JSON.stringify({ language: 'python', sourceCode: hugeCode }),
    });
    assert.equal(oversizedRes.status, 413);

    // Invalid Judge0 token returns unavailable health without leaking secrets
    rejectAllJudge0Auth = true;
    clearJudge0LanguageCache();
    try {
      const authCheck = await fetch(`${apiBaseUrl}/api/health/judge0?refresh=true`);
      assert.equal(authCheck.status, 503);
      const authBody = await authCheck.json();
      assert.equal(authBody.authenticated, false);
    } finally {
      rejectAllJudge0Auth = false;
      clearJudge0LanguageCache();
    }

    // Execution rate limiting enforces 429 after limit exceeded
    process.env.EXECUTION_RATE_LIMIT_MAX = '2';
    clearExecutionRateLimits();
    try {
      const makeRun = () => fetch(`${apiBaseUrl}/api/code/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok2}` },
        body: JSON.stringify({ language: 'python', sourceCode: 'print(1)', input: '' }),
      });
      assert.equal((await makeRun()).status, 200);
      assert.equal((await makeRun()).status, 200);
      const rateLimited = await makeRun();
      assert.equal(rateLimited.status, 429);
    } finally {
      process.env.EXECUTION_RATE_LIMIT_MAX = '120';
      clearExecutionRateLimits();
    }
  });
});
