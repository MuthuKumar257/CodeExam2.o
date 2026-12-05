import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test-deployment-persistence-secret';
}

import {
  memoryStore,
  unpackSupabaseRow,
  persistRecordToSupabase,
} from '../services/supabaseService.js';
import { TestService } from '../services/testService.js';
import { QuestionService } from '../services/questionService.js';
import testRoutes from '../routes/testRoutes.js';
import dbRoutes from '../routes/dbRoutes.js';
import historyRoutes from '../routes/historyRoutes.js';

function signUser(user) {
  return jwt.sign(user, process.env.JWT_SECRET, { expiresIn: '2h' });
}

test('Deployment Persistence — Assessments, Questions, Testcases, Assignments & Submissions Survive Restarts', async (t) => {
  const runId = Date.now().toString(36);
  const snapshot = {
    tests: [...memoryStore.tests],
    questions: [...memoryStore.questions],
    testcases: [...memoryStore.testcases],
    sessions: [...memoryStore.sessions],
    submissions: [...memoryStore.submissions],
    allocations: [...(memoryStore.allocations || [])],
    users: [...memoryStore.users],
  };

  const app = express();
  app.use(express.json());
  app.use('/api/tests', testRoutes);
  app.use('/api/db', dbRoutes);
  app.use('/api/history', historyRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    memoryStore.tests = snapshot.tests;
    memoryStore.questions = snapshot.questions;
    memoryStore.testcases = snapshot.testcases;
    memoryStore.sessions = snapshot.sessions;
    memoryStore.submissions = snapshot.submissions;
    memoryStore.allocations = snapshot.allocations;
    memoryStore.users = snapshot.users;
    await new Promise((resolve) => server.close(resolve));
  });

  const adminUser = { id: `adm-per-${runId}`, email: `adm.${runId}@drngpit.ac.in`, name: 'Admin', role: 'ADMIN' };
  const studentUser = { id: `stu-per-${runId}`, email: `stu.${runId}@drngpit.ac.in`, name: 'Kavya', register_number: `REG-PER-${runId}`, role: 'STUDENT' };
  memoryStore.users.push(adminUser, studentUser);
  const adminToken = signUser(adminUser);
  const studentToken = signUser(studentUser);

  await t.test('1. persistRecordToSupabase explicitly validates errors, strips unmigrated PGRST204 columns safely, and throws on hard DB failure', async () => {
    const persistedTables = new Map();
    const supportedCols = new Set(['id', 'title', 'status', 'data', 'updated_at']);
    const mockClient = {
      from(table) {
        return {
          async upsert(row) {
            for (const key of Object.keys(row)) {
              if (!supportedCols.has(key)) {
                return {
                  error: {
                    code: 'PGRST204',
                    message: `Could not find the '${key}' column of '${table}' in the schema cache`,
                  },
                };
              }
            }
            persistedTables.set(`${table}:${row.id}`, row);
            return { data: [row], error: null };
          },
        };
      },
    };

    const res = await persistRecordToSupabase(
      'assessments',
      {
        id: `asmt-pgrst-${runId}`,
        title: 'Backward Compatible Assessment',
        status: 'ACTIVE',
        results_published: true,
        randomize_questions: true,
        data: { id: `asmt-pgrst-${runId}`, title: 'Backward Compatible Assessment', resultsPublished: true },
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' },
      mockClient
    );

    assert.equal(res.table, 'assessments');
    const saved = persistedTables.get(`assessments:asmt-pgrst-${runId}`);
    assert.ok(saved);
    assert.equal(saved.results_published, undefined, 'Stripped unmigrated optional column');
    assert.equal(saved.data.resultsPublished, true, 'Full assessment JSONB preserved cleanly');

    // Hard DB errors must throw explicitly instead of silent success
    const brokenClient = {
      from() {
        return {
          async upsert() {
            return { error: { code: '53300', message: 'connection pool exhausted' } };
          },
        };
      },
    };
    await assert.rejects(
      () => persistRecordToSupabase('assessments', { id: 'fail-1', data: {} }, {}, brokenClient),
      /connection pool exhausted/
    );
  });

  await t.test('2. Full lifecycle across simulated deploy/restart preserves assessments, questions, hidden testcases, scheduling, assignments & submissions', async () => {
    // 1) Create Easy + Medium questions with public & hidden test cases
    const qEasy = await QuestionService.createQuestion({
      id: `q-per-easy-${runId}`,
      title: 'Two Sum Persistent',
      description: 'Find indices',
      difficulty: 'EASY',
      marks: 10,
      testcases: [
        { id: `tc-per-e-pub-${runId}`, input: '1 2', expected_output: '3', is_hidden: false },
        { id: `tc-per-e-hid-${runId}`, input: '5 7', expected_output: '12', is_hidden: true, marks: 10 },
      ],
    });
    const qMed = await QuestionService.createQuestion({
      id: `q-per-med-${runId}`,
      title: 'Subarray Persistent',
      description: 'Max sum',
      difficulty: 'MEDIUM',
      marks: 20,
      testcases: [
        { id: `tc-per-m-pub-${runId}`, input: '1', expected_output: '1', is_hidden: false },
        { id: `tc-per-m-hid1-${runId}`, input: '2', expected_output: '2', is_hidden: true, marks: 8 },
        { id: `tc-per-m-hid2-${runId}`, input: '3', expected_output: '3', is_hidden: true, marks: 12 },
      ],
    });

    const startTime = '2026-12-01T09:00:00.000Z';
    const endTime = '2026-12-30T18:00:00.000Z';

    // 2) Create assessment with difficulty distribution, negative marking, scheduling & student/class assignments
    const createdAsmt = await TestService.createTest(
      {
        id: `asmt-survive-${runId}`,
        title: 'Final Systems Persistence Assessment',
        description: 'Must survive server redeployments intact',
        durationMinutes: 90,
        startTime,
        endTime,
        randomizeQuestions: true,
        easyCount: 1,
        mediumCount: 1,
        hardCount: 0,
        questionPoolMode: 'CUSTOM',
        questionIds: [qEasy.id, qMed.id],
        questionPoolIds: [qEasy.id, qMed.id],
        negativeMarking: 1.5,
        assignedClassIds: ['cls-cse-a'],
        candidateIds: [studentUser.id],
        resultsPublished: true,
        status: 'ACTIVE',
      },
      adminUser.id,
      adminUser.name
    );

    // Prevent duplicate assessment creation on same ID
    const retriedAsmt = await TestService.createTest(
      {
        id: createdAsmt.id,
        title: 'Final Systems Persistence Assessment',
        durationMinutes: 90,
        startTime,
        endTime,
        randomizeQuestions: true,
        easyCount: 1,
        mediumCount: 1,
        hardCount: 0,
        questionPoolMode: 'CUSTOM',
        questionIds: [qEasy.id, qMed.id],
        questionPoolIds: [qEasy.id, qMed.id],
      },
      adminUser.id,
      adminUser.name
    );
    assert.equal(
      memoryStore.tests.filter((a) => a.id === createdAsmt.id).length,
      1,
      'Must never create duplicate assessments for the same ID'
    );
    assert.equal(retriedAsmt.assignedClassIds[0], 'cls-cse-a');
    assert.equal(retriedAsmt.candidateIds[0], studentUser.id);
    assert.equal(retriedAsmt.negativeMarking, 1.5);

    // 3) Partial update via /api/db/save must preserve questions, assignments & difficulty config
    const patchRes = await fetch(`${baseUrl}/api/db/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        table: 'assessments',
        id: createdAsmt.id,
        data: {
          title: 'Final Systems Persistence Assessment v2',
          resultsPublished: true,
        },
      }),
    });
    assert.equal(patchRes.status, 200);
    const savedPartial = (await patchRes.json()).data.saved;
    assert.equal(savedPartial.title, 'Final Systems Persistence Assessment v2');
    assert.deepEqual(savedPartial.questionPoolIds, [qEasy.id, qMed.id]);
    assert.deepEqual(savedPartial.candidateIds, [studentUser.id]);
    assert.deepEqual(savedPartial.assignedClassIds, ['cls-cse-a']);
    assert.equal(savedPartial.easyCount, 1);
    assert.equal(savedPartial.mediumCount, 1);

    // Record student submission, session & allocation
    const sessionId = `sess-per-${runId}`;
    memoryStore.sessions.push({
      id: sessionId,
      test_id: createdAsmt.id,
      assessmentId: createdAsmt.id,
      student_id: studentUser.id,
      candidateId: studentUser.id,
      student_name: studentUser.name,
      allocated_question_ids: [qEasy.id, qMed.id],
      status: 'SUBMITTED',
      state: 'SUBMITTED',
      score: 22,
      total_marks: 30,
      submitted_at: new Date().toISOString(),
    });
    memoryStore.allocations.push({
      id: `alloc-per-${runId}`,
      assessment_id: createdAsmt.id,
      student_id: studentUser.id,
      attempt_number: 1,
      allocated_question_ids: [qEasy.id, qMed.id],
      allocation_status: 'ALLOCATED',
    });
    memoryStore.submissions.push({
      id: `sub-per-${runId}`,
      submission_id: `sub-per-${runId}`,
      test_id: createdAsmt.id,
      assessmentId: createdAsmt.id,
      session_id: sessionId,
      question_id: qEasy.id,
      student_id: studentUser.id,
      candidateId: studentUser.id,
      score: 10,
      max_score: 10,
      passed_count: 2,
      total_testcases: 2,
      status: 'ACCEPTED',
    });

    // 4) Simulate full backend redeploy / process restart:
    // Serialize as stored Supabase rows (with top-level columns + JSONB `data`), wipe RAM completely, then unpack!
    const dbAsmtRow = {
      id: createdAsmt.id,
      title: savedPartial.title,
      duration_minutes: 90,
      start_time: startTime,
      end_time: endTime,
      status: 'ACTIVE',
      question_pool_ids: [], // empty relational array must NOT wipe richer data.questionPoolIds!
      results_published: true,
      data: savedPartial,
      is_deleted: false,
    };
    const dbQuestionRows = [qEasy, qMed].map((q) => ({ id: q.id, title: q.title, difficulty: q.difficulty, points: q.marks, data: q }));
    const dbCaseRows = memoryStore.testcases.filter((tc) => tc.question_id === qEasy.id || tc.question_id === qMed.id).map((tc) => ({ ...tc, data: tc }));
    const dbSessionRows = memoryStore.sessions.filter((s) => s.id === sessionId).map((s) => ({ ...s, data: s }));
    const dbSubRows = memoryStore.submissions.filter((s) => s.id === `sub-per-${runId}`).map((s) => ({ ...s, data: s }));
    const dbAllocRows = memoryStore.allocations.filter((a) => a.assessment_id === createdAsmt.id);

    // Wipe runtime memory completely (simulating fresh container boot)
    memoryStore.tests = [];
    memoryStore.questions = [];
    memoryStore.testcases = [];
    memoryStore.sessions = [];
    memoryStore.submissions = [];
    memoryStore.allocations = [];

    // Re-hydrate from persisted DB rows
    memoryStore.tests = [dbAsmtRow].map(unpackSupabaseRow);
    memoryStore.questions = dbQuestionRows.map(unpackSupabaseRow);
    memoryStore.testcases = dbCaseRows.map(unpackSupabaseRow);
    memoryStore.sessions = dbSessionRows.map(unpackSupabaseRow);
    memoryStore.submissions = dbSubRows.map(unpackSupabaseRow);
    memoryStore.allocations = dbAllocRows.map(unpackSupabaseRow);

    // 5) Admin verifies all assessment fields remain 100% intact after restart
    const adminGetRes = await fetch(`${baseUrl}/api/tests/${createdAsmt.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminGetRes.status, 200);
    const adminAsmt = (await adminGetRes.json()).data;
    assert.equal(adminAsmt.title, 'Final Systems Persistence Assessment v2');
    assert.equal(adminAsmt.description, 'Must survive server redeployments intact');
    assert.equal(adminAsmt.durationMinutes, 90);
    assert.equal(adminAsmt.startTime, startTime);
    assert.equal(adminAsmt.endTime, endTime);
    assert.equal(adminAsmt.negativeMarking, 1.5);
    assert.equal(adminAsmt.randomizeQuestions, true);
    assert.equal(adminAsmt.easyCount, 1);
    assert.equal(adminAsmt.mediumCount, 1);
    assert.equal(adminAsmt.hardCount, 0);
    assert.deepEqual(adminAsmt.questionPoolIds, [qEasy.id, qMed.id]);
    assert.deepEqual(adminAsmt.assignedClassIds, ['cls-cse-a']);
    assert.deepEqual(adminAsmt.candidateIds, [studentUser.id]);
    assert.equal(adminAsmt.questions.length, 2);
    assert.equal(adminAsmt.questions[1].testcases.length, 3);
    assert.equal(adminAsmt.questions[1].testcases.filter((tc) => tc.is_hidden).length, 2);

    // 6) Assigned student accesses assessment & sees previous submissions + results intact
    const stuTestRes = await fetch(`${baseUrl}/api/tests/${createdAsmt.id}`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(stuTestRes.status, 200);
    const stuAsmt = (await stuTestRes.json()).data;
    assert.equal(stuAsmt.id, createdAsmt.id);
    assert.equal(stuAsmt.questions.length, 2);

    const stuResultRes = await fetch(`${baseUrl}/api/tests/${createdAsmt.id}/my-result`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(stuResultRes.status, 200);
    const stuResult = (await stuResultRes.json()).data;
    assert.equal(stuResult.marksObtained, 22);
    assert.equal(stuResult.maxMarks, 30);

    const stuHistRes = await fetch(`${baseUrl}/api/history`, {
      headers: { Authorization: `Bearer ${studentToken}` },
    });
    assert.equal(stuHistRes.status, 200);
    const stuHist = (await stuHistRes.json()).data;
    assert.ok(stuHist.some((h) => h.id === sessionId && h.score === 22));
  });
});
