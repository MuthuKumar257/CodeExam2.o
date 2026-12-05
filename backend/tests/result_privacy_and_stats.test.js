import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test-result-privacy-secret';
}

import { memoryStore } from '../services/supabaseService.js';
import { TestService } from '../services/testService.js';
import { QuestionService } from '../services/questionService.js';
import testRoutes from '../routes/testRoutes.js';
import rankingRoutes from '../routes/rankingRoutes.js';
import reportRoutes from '../routes/reportRoutes.js';
import historyRoutes from '../routes/historyRoutes.js';
import sessionRoutes from '../routes/sessionRoutes.js';
import submissionRoutes from '../routes/submissionRoutes.js';
import dbRoutes from '../routes/dbRoutes.js';
import userRoutes from '../routes/userRoutes.js';

function signUser(user) {
  return jwt.sign(user, process.env.JWT_SECRET, { expiresIn: '2h' });
}

test('Privacy-Controlled Assessment Results, Aggregate Statistics & Ranking Removal', async (t) => {
  const runId = Date.now().toString(36);
  const snapshot = {
    tests: [...memoryStore.tests],
    questions: [...memoryStore.questions],
    testcases: [...memoryStore.testcases],
    sessions: [...memoryStore.sessions],
    submissions: [...memoryStore.submissions],
    users: [...memoryStore.users],
    allocations: [...(memoryStore.allocations || [])],
  };

  const app = express();
  app.use(express.json());
  app.use('/api/tests', testRoutes);
  app.use('/api/rankings', rankingRoutes);
  app.use('/api/reports', reportRoutes);
  app.use('/api/history', historyRoutes);
  app.use('/api/attempts', sessionRoutes);
  app.use('/api/submissions', submissionRoutes);
  app.use('/api/db', dbRoutes);
  app.use('/api/users', userRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    memoryStore.tests = snapshot.tests;
    memoryStore.questions = snapshot.questions;
    memoryStore.testcases = snapshot.testcases;
    memoryStore.sessions = snapshot.sessions;
    memoryStore.submissions = snapshot.submissions;
    memoryStore.users = snapshot.users;
    memoryStore.allocations = snapshot.allocations;
    await new Promise((resolve) => server.close(resolve));
  });

  const adminUser = { id: `adm-priv-${runId}`, email: `adm.${runId}@drngpit.ac.in`, name: 'Admin', role: 'ADMIN' };
  const facultyUser = { id: `fac-priv-${runId}`, email: `fac.${runId}@drngpit.ac.in`, name: 'Faculty', role: 'FACULTY' };
  const studentA = { id: `stu-a-${runId}`, email: `stua.${runId}@drngpit.ac.in`, name: 'Student Alpha', register_number: `REG-A-${runId}`, role: 'STUDENT' };
  const studentB = { id: `stu-b-${runId}`, email: `stub.${runId}@drngpit.ac.in`, name: 'Student Beta', register_number: `REG-B-${runId}`, role: 'STUDENT' };
  const studentC = { id: `stu-c-${runId}`, email: `stuc.${runId}@drngpit.ac.in`, name: 'Student Gamma', register_number: `REG-C-${runId}`, role: 'STUDENT' };
  const studentActive = { id: `stu-act-${runId}`, email: `stuact.${runId}@drngpit.ac.in`, name: 'InProgress Student', role: 'STUDENT' };
  const studentMalpractice = { id: `stu-mal-${runId}`, email: `stumal.${runId}@drngpit.ac.in`, name: 'Disqualified Student', role: 'STUDENT' };

  memoryStore.users.push(adminUser, facultyUser, studentA, studentB, studentC, studentActive, studentMalpractice);

  const adminToken = signUser(adminUser);
  const facultyToken = signUser(facultyUser);
  const tokenA = signUser(studentA);
  const tokenB = signUser(studentB);

  const q1 = await QuestionService.createQuestion({
    id: `q-priv-1-${runId}`,
    title: 'Array Prefix Sum',
    difficulty: 'EASY',
    marks: 20,
    testcases: [
      { id: `tc-pub-${runId}`, input: '1 2', expected_output: '3', is_hidden: false },
      { id: `tc-hid-${runId}`, input: 'SECRET_INPUT', expected_output: 'SECRET_OUTPUT', is_hidden: true, marks: 20 },
    ],
  });

  const assessment = await TestService.createTest({
    id: `asmt-priv-${runId}`,
    title: 'Data Structures Privacy Exam',
    question_ids: [q1.id],
    is_equal_marks: false,
    start_time: new Date(Date.now() - 60000).toISOString(),
    end_time: new Date(Date.now() + 3600000).toISOString(),
  });

  assert.equal(assessment.resultsPublished, false, 'New assessments must default resultsPublished to false');

  // Seed completed sessions: 12, 16, 20; plus 1 ACTIVE (incomplete) and 1 TERMINATED_MALPRACTICE (disqualified)
  memoryStore.sessions.push(
    {
      id: `sess-a-${runId}`,
      test_id: assessment.id,
      assessmentId: assessment.id,
      student_id: studentA.id,
      candidateId: studentA.id,
      student_name: studentA.name,
      status: 'SUBMITTED',
      state: 'SUBMITTED',
      score: 16,
      total_marks: 20,
      submitted_at: new Date().toISOString(),
    },
    {
      id: `sess-b-${runId}`,
      test_id: assessment.id,
      assessmentId: assessment.id,
      student_id: studentB.id,
      candidateId: studentB.id,
      student_name: studentB.name,
      status: 'SUBMITTED',
      state: 'SUBMITTED',
      score: 20,
      total_marks: 20,
      submitted_at: new Date().toISOString(),
    },
    {
      id: `sess-c-${runId}`,
      test_id: assessment.id,
      assessmentId: assessment.id,
      student_id: studentC.id,
      candidateId: studentC.id,
      student_name: studentC.name,
      status: 'EXPIRED',
      state: 'SUBMITTED',
      score: 12,
      total_marks: 20,
      submitted_at: new Date().toISOString(),
    },
    {
      id: `sess-active-${runId}`,
      test_id: assessment.id,
      assessmentId: assessment.id,
      student_id: studentActive.id,
      candidateId: studentActive.id,
      status: 'ACTIVE',
      state: 'ACTIVE',
      score: 0,
      total_marks: 20,
    },
    {
      id: `sess-mal-${runId}`,
      test_id: assessment.id,
      assessmentId: assessment.id,
      student_id: studentMalpractice.id,
      candidateId: studentMalpractice.id,
      status: 'TERMINATED_MALPRACTICE',
      state: 'TERMINATED_MALPRACTICE',
      score: 0,
      total_marks: 20,
      exitReason: 'Tab switch limit exceeded',
    }
  );

  memoryStore.submissions.push({
    id: `sub-a-${runId}`,
    submission_id: `sub-a-${runId}`,
    test_id: assessment.id,
    assessmentId: assessment.id,
    session_id: `sess-a-${runId}`,
    question_id: q1.id,
    student_id: studentA.id,
    candidateId: studentA.id,
    score: 16,
    max_score: 20,
    passed_count: 1,
    total_testcases: 2,
    status: 'PARTIAL',
    testcase_results: [
      { testcase_id: `tc-pub-${runId}`, passed: true, is_hidden: false, input: '1 2', expected_output: '3', actual_output: '3' },
      { testcase_id: `tc-hid-${runId}`, passed: false, is_hidden: true, input: 'SECRET_INPUT', expected_output: 'SECRET_OUTPUT', actual_output: 'WRONG', marks_awarded: 0, max_marks: 20 },
    ],
    submitted_at: new Date().toISOString(),
  });

  await t.test('1. Students are blocked from all ranking/leaderboard and class-report routes', async () => {
    for (const pathCheck of [
      '/api/rankings',
      `/api/rankings/test/${assessment.id}`,
      `/api/rankings/${assessment.id}`,
      `/api/rankings/student/${studentA.id}`,
      `/api/reports/tests/${assessment.id}`,
    ]) {
      const stuRes = await fetch(`${baseUrl}${pathCheck}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(stuRes.status, 403, `Student must receive 403 on ${pathCheck}`);
    }

    const adminRankRes = await fetch(`${baseUrl}/api/rankings/${assessment.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(adminRankRes.status, 200);
  });

  await t.test('2. Before publication, my-result hides marks, statistics returns 403, and history/submissions/db redact scores', async () => {
    const myRes = await fetch(`${baseUrl}/api/tests/${assessment.id}/my-result`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(myRes.status, 200);
    const myJson = await myRes.json();
    assert.equal(myJson.data.resultsPublished, false);
    assert.equal(myJson.data.message, 'Results not yet published');
    assert.equal(myJson.data.marksObtained, undefined);
    assert.equal(myJson.data.percentage, undefined);
    assert.equal(myJson.data.statistics, undefined);

    const statsRes = await fetch(`${baseUrl}/api/tests/${assessment.id}/statistics`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(statsRes.status, 403);
    const statsJson = await statsRes.json();
    assert.equal(statsJson.errorCode, 'RESULTS_NOT_PUBLISHED');

    const histRes = await fetch(`${baseUrl}/api/history`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const histJson = await histRes.json();
    const myHist = histJson.data.find((h) => h.id === `sess-a-${runId}`);
    assert.ok(myHist);
    assert.equal(myHist.score, null);
    assert.equal(myHist.resultsPublished, false);

    const subRes = await fetch(`${baseUrl}/api/submissions/student/${studentA.id}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const subJson = await subRes.json();
    assert.equal(subJson.data[0].score, null);
    assert.equal(subJson.data[0].testcase_results, undefined);

    const dbAllRes = await fetch(`${baseUrl}/api/db/all`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    const dbAllJson = await dbAllRes.json();
    assert.ok(dbAllJson.data.users.every((u) => u.role !== 'STUDENT' || u.id === studentA.id), 'Must not expose peer students');
    assert.ok(dbAllJson.data.submissions.every((s) => s.student_id === studentA.id && s.score === null));
  });

  await t.test('3. Students cannot publish results or access other students result IDs', async () => {
    const stuPubRes = await fetch(`${baseUrl}/api/tests/${assessment.id}/publish-results`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
      body: JSON.stringify({ resultsPublished: true }),
    });
    assert.equal(stuPubRes.status, 403);

    const crossRes = await fetch(`${baseUrl}/api/tests/${assessment.id}/my-result?studentId=${studentB.id}`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(crossRes.status, 403);
  });

  await t.test('4. Admin publishing enables student-only result, concealed hidden testcases, and anonymous aggregate stats', async () => {
    const pubRes = await fetch(`${baseUrl}/api/tests/${assessment.id}/publish-results`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ resultsPublished: true }),
    });
    assert.equal(pubRes.status, 200);
    assert.equal((await pubRes.json()).data.resultsPublished, true);

    const myResA = await fetch(`${baseUrl}/api/tests/${assessment.id}/my-result`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(myResA.status, 200);
    const jsonA = await myResA.json();
    assert.equal(jsonA.data.resultsPublished, true);
    assert.equal(jsonA.data.marksObtained, 16);
    assert.equal(jsonA.data.maxMarks, 20);
    assert.equal(jsonA.data.percentage, 80);
    assert.equal(jsonA.data.questionResults.length, 1);
    assert.equal(jsonA.data.questionResults[0].marksObtained, 16);

    const hiddenTc = jsonA.data.questionResults[0].testCaseResults.find((tc) => tc.isHidden);
    assert.equal(hiddenTc.input, '[Hidden]');
    assert.equal(hiddenTc.expectedOutput, '[Hidden]');

    // Aggregate statistics endpoint returns ONLY the 3 statistics (12, 16, 20), excluding incomplete (0) & malpractice (0)
    const statsRes = await fetch(`${baseUrl}/api/tests/${assessment.id}/statistics`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    assert.equal(statsRes.status, 200);
    const statsJson = await statsRes.json();
    assert.deepEqual(Object.keys(statsJson.data).sort(), [
      'averageScore',
      'highestScore',
      'lowestScore',
    ]);
    assert.equal(statsJson.data.lowestScore, 12);
    assert.equal(statsJson.data.averageScore, 16);
    assert.equal(statsJson.data.highestScore, 20);

    // Faculty can also view, and Admin can unpublish results immediately hiding student access again
    const facStatsRes = await fetch(`${baseUrl}/api/tests/${assessment.id}/statistics`, {
      headers: { Authorization: `Bearer ${facultyToken}` },
    });
    assert.equal(facStatsRes.status, 200);

    const unpubRes = await fetch(`${baseUrl}/api/tests/${assessment.id}/publish-results`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ resultsPublished: false }),
    });
    assert.equal(unpubRes.status, 200);

    const hiddenAgainRes = await fetch(`${baseUrl}/api/tests/${assessment.id}/my-result`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal((await hiddenAgainRes.json()).data.resultsPublished, false);

    const hiddenStatsRes = await fetch(`${baseUrl}/api/tests/${assessment.id}/statistics`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${tokenA}` },
    });
    assert.equal(hiddenStatsRes.status, 403);
  });

  await t.test('5. Admin password reset hashes password cleanly and /api/db/save on users never returns 500 or stores plaintext password', async () => {
    const resetRes = await fetch(`${baseUrl}/api/users/${studentA.id}/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ password: 'Student@123', newPassword: 'Student@123' }),
    });
    assert.equal(resetRes.status, 200);
    const updatedInStore = memoryStore.users.find((u) => u.id === studentA.id);
    assert.ok(updatedInStore.password.startsWith('$2'));
    assert.equal(updatedInStore.rawPassword, undefined);

    const saveRes = await fetch(`${baseUrl}/api/db/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        table: 'users',
        id: studentA.id,
        data: {
          id: studentA.id,
          name: studentA.name,
          email: studentA.email,
          role: 'CANDIDATE',
          password: 'PlaintextShouldNotBeExposed',
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.equal(saveJson.data.saved.password, undefined);
  });
});
