import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import jwt from 'jsonwebtoken';
import { app } from '../server.js';
import { memoryStore } from '../services/supabaseService.js';
import { QuestionService } from '../services/questionService.js';

const JWT_SECRET = process.env.JWT_SECRET;

function createToken(payload) {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '1h' });
}

async function startTestServer() {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

async function apiRequest(baseUrl, path, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await response.json().catch(() => null);
  return { status: response.status, json };
}

test('Bulk Question Deletion Authorization & Integrity Suite', async (t) => {
  const { server, baseUrl } = await startTestServer();
  const originalQuestions = [...memoryStore.questions];
  const originalTestcases = [...memoryStore.testcases];
  const originalDeletedIds = memoryStore.deletedQuestionIds
    ? new Set(memoryStore.deletedQuestionIds)
    : new Set();

  t.after(async () => {
    memoryStore.questions = originalQuestions;
    memoryStore.testcases = originalTestcases;
    memoryStore.deletedQuestionIds = originalDeletedIds;
    await new Promise((resolve) => server.close(resolve));
  });

  const adminToken = createToken({ id: 'usr-admin-test', email: 'admin@test.edu', role: 'ADMIN' });
  const facultyToken = createToken({ id: 'usr-faculty-test', email: 'faculty@test.edu', role: 'FACULTY' });
  const studentToken = createToken({ id: 'usr-student-test', email: 'student@test.edu', role: 'STUDENT' });
  const candidateToken = createToken({ id: 'usr-candidate-test', email: 'cand@test.edu', role: 'CANDIDATE' });

  const seedQuestions = () => {
    memoryStore.deletedQuestionIds = new Set();
    memoryStore.questions = [
      { id: 'q-bulk-1', title: 'Two Sum', difficulty: 'EASY', marks: 20 },
      { id: 'q-bulk-2', title: 'Binary Search', difficulty: 'EASY', marks: 20 },
      { id: 'q-bulk-3', title: 'Merge Intervals', difficulty: 'MEDIUM', marks: 30 },
      { id: 'q-bulk-4', title: 'LRU Cache', difficulty: 'MEDIUM', marks: 40 },
      { id: 'q-bulk-5', title: 'Word Ladder', difficulty: 'HARD', marks: 50 },
    ];
    memoryStore.testcases = [
      { id: 'tc-b1', question_id: 'q-bulk-1', input: '1', expected_output: '1', is_hidden: false },
      { id: 'tc-b2', question_id: 'q-bulk-2', input: '2', expected_output: '2', is_hidden: false },
      { id: 'tc-b3', question_id: 'q-bulk-3', input: '3', expected_output: '3', is_hidden: true },
      { id: 'tc-b4', question_id: 'q-bulk-4', input: '4', expected_output: '4', is_hidden: true },
      { id: 'tc-b5', question_id: 'q-bulk-5', input: '5', expected_output: '5', is_hidden: true },
    ];
  };

  await t.test('rejects unauthenticated requests with 401 and leaves questions intact', async () => {
    seedQuestions();
    const res1 = await apiRequest(baseUrl, '/api/questions/bulk-delete', {
      method: 'POST',
      body: { questionIds: ['q-bulk-1', 'q-bulk-2'] },
    });
    assert.equal(res1.status, 401);

    const res2 = await apiRequest(baseUrl, '/api/questions/bulk', {
      method: 'DELETE',
      body: { questionIds: ['q-bulk-1'] },
    });
    assert.equal(res2.status, 401);
    assert.equal(memoryStore.questions.length, 5);
  });

  await t.test('prevents STUDENT and CANDIDATE users from performing bulk or db-save deletion', async () => {
    seedQuestions();
    const stuRes = await apiRequest(baseUrl, '/api/questions/bulk-delete', {
      method: 'POST',
      token: studentToken,
      body: { questionIds: ['q-bulk-1', 'q-bulk-2'] },
    });
    assert.equal(stuRes.status, 403);
    assert.equal(stuRes.json?.error?.code, 'FORBIDDEN');

    const candRes = await apiRequest(baseUrl, '/api/questions/bulk', {
      method: 'DELETE',
      token: candidateToken,
      body: { questionIds: ['q-bulk-1'] },
    });
    assert.equal(candRes.status, 403);

    const dbSaveDeleteRes = await apiRequest(baseUrl, '/api/db/save', {
      method: 'POST',
      token: studentToken,
      body: { table: 'questions', id: 'q-bulk-1', data: { deleted: true } },
    });
    assert.equal(dbSaveDeleteRes.status, 403);

    assert.equal(memoryStore.questions.length, 5);
    assert.equal(memoryStore.testcases.length, 5);
  });

  await t.test('rejects empty selection and invalid question IDs with 400', async () => {
    seedQuestions();
    const emptyRes = await apiRequest(baseUrl, '/api/questions/bulk-delete', {
      method: 'POST',
      token: facultyToken,
      body: { questionIds: [] },
    });
    assert.equal(emptyRes.status, 400);
    assert.equal(emptyRes.json?.error?.code, 'EMPTY_SELECTION');

    const missingRes = await apiRequest(baseUrl, '/api/questions/bulk-delete', {
      method: 'POST',
      token: facultyToken,
      body: {},
    });
    assert.equal(missingRes.status, 400);

    const invalidIdRes = await apiRequest(baseUrl, '/api/questions/bulk-delete', {
      method: 'POST',
      token: facultyToken,
      body: { questionIds: ['valid-id', 'invalid id with spaces!'] },
    });
    assert.equal(invalidIdRes.status, 400);
    assert.equal(memoryStore.questions.length, 5);
  });

  await t.test('FACULTY deletes only explicitly selected question IDs and deduplicates duplicates', async () => {
    seedQuestions();
    const res = await apiRequest(baseUrl, '/api/questions/bulk-delete', {
      method: 'POST',
      token: facultyToken,
      body: { questionIds: ['q-bulk-1', 'q-bulk-3', 'q-bulk-1'] },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json?.success, true);
    assert.deepEqual(res.json?.data?.deletedIds, ['q-bulk-1', 'q-bulk-3']);
    assert.equal(res.json?.data?.deletedCount, 2);
    assert.equal(res.json?.data?.requestedCount, 2);
    assert.deepEqual(res.json?.data?.failed, []);

    const remainingIds = memoryStore.questions.map((q) => q.id);
    assert.deepEqual(remainingIds, ['q-bulk-2', 'q-bulk-4', 'q-bulk-5']);

    const remainingTcQuestionIds = memoryStore.testcases.map((tc) => tc.question_id);
    assert.deepEqual(remainingTcQuestionIds, ['q-bulk-2', 'q-bulk-4', 'q-bulk-5']);
  });

  await t.test('ADMIN deletes via DELETE /api/questions/bulk and reports non-existent IDs safely', async () => {
    seedQuestions();
    const res = await apiRequest(baseUrl, '/api/questions/bulk', {
      method: 'DELETE',
      token: adminToken,
      body: { questionIds: ['q-bulk-2', 'q-does-not-exist'] },
    });

    assert.equal(res.status, 200);
    assert.equal(res.json?.success, true);
    assert.deepEqual(res.json?.data?.deletedIds, ['q-bulk-2']);
    assert.deepEqual(res.json?.data?.notFoundIds, ['q-does-not-exist']);
    assert.equal(res.json?.data?.deletedCount, 1);

    const remainingIds = memoryStore.questions.map((q) => q.id);
    assert.deepEqual(remainingIds, ['q-bulk-1', 'q-bulk-3', 'q-bulk-4', 'q-bulk-5']);
  });

  await t.test('QuestionService.deleteQuestion deletes single question accurately and returns false if missing', async () => {
    seedQuestions();
    const deleted = await QuestionService.deleteQuestion('q-bulk-4');
    assert.equal(deleted, true);
    assert.equal(memoryStore.questions.some((q) => q.id === 'q-bulk-4'), false);
    assert.equal(memoryStore.questions.length, 4);

    const missing = await QuestionService.deleteQuestion('q-never-existed');
    assert.equal(missing, false);
  });
});
