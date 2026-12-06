import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let vite;
let CandidateDashboard;
let submissionUtils;
let supabaseDb;

before(async () => {
  vite = await createServer({
    configFile: './vite.config.ts',
    configLoader: 'runner',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });

  CandidateDashboard = (await vite.ssrLoadModule('/src/components/candidate/CandidateDashboard.tsx')).CandidateDashboard;
  submissionUtils = await vite.ssrLoadModule('/src/utils/submissionUtils.ts');
  supabaseDb = await vite.ssrLoadModule('/src/services/supabaseDatabase.ts');
});

after(async () => {
  if (vite) await vite.close();
});

const sampleQuestions = [
  { id: 'q-1', title: 'Array Sum', points: 20, difficulty: 'EASY' },
];

const studentUser = {
  id: 'stu-render-1',
  name: 'Karthik',
  email: 'karthik@drngpit.ac.in',
  registerNumber: '710722104099',
  role: 'CANDIDATE',
};

function renderDashboard(assessments, sessions = []) {
  return renderToStaticMarkup(
    React.createElement(CandidateDashboard, {
      assessments,
      sessions,
      submissions: [],
      questions: sampleQuestions,
      currentUser: studentUser,
      currentUserId: studentUser.id,
      onStartAssessment: () => {},
      onViewResults: () => {},
      onNavigateToTab: () => {},
    })
  );
}

test('1. normalizeSessionFields & isCandidateSessionCompleted recognize raw Supabase/backend rows', () => {
  const rawDbRow = {
    id: 'sess-db-1',
    test_id: 'asm-db-1',
    student_id: 'stu-render-1',
    student_email: 'karthik@drngpit.ac.in',
    status: 'SUBMITTED',
    attempt_status: 'SUBMITTED',
    canonical_status: 'completed',
    completed_at: '2026-11-01T10:30:00.000Z',
    submitted_at: '2026-11-01T10:30:00.000Z',
    attempt_number: 1,
  };

  const normalized = supabaseDb.normalizeSessionFields(rawDbRow);
  assert.equal(normalized.assessmentId, 'asm-db-1');
  assert.equal(normalized.candidateId, 'stu-render-1');
  assert.equal(normalized.state, 'SUBMITTED');
  assert.equal(normalized.completedAt, '2026-11-01T10:30:00.000Z');
  assert.equal(submissionUtils.isCandidateSessionCompleted(rawDbRow), true);
  assert.equal(submissionUtils.isCandidateSessionCompleted(normalized), true);
  assert.equal(submissionUtils.isCandidateSessionActive(normalized), false);
});

test('2. getStudentAssessmentStatus computes all 5 canonical statuses accurately', () => {
  const activeAsm = {
    id: 'asm-1',
    title: 'Active Test',
    status: 'ACTIVE',
    durationMinutes: 60,
    maxAttempts: 1,
    questions: sampleQuestions,
  };

  // not_started
  const sNotStarted = submissionUtils.getStudentAssessmentStatus(activeAsm, [], [studentUser.id]);
  assert.equal(sNotStarted.status, 'not_started');
  assert.equal(sNotStarted.canStart, true);
  assert.equal(sNotStarted.canResume, false);
  assert.equal(sNotStarted.canRetake, false);

  // in_progress
  const sInProgress = submissionUtils.getStudentAssessmentStatus(
    activeAsm,
    [{ id: 's-ip', assessmentId: 'asm-1', candidateId: studentUser.id, state: 'ACTIVE', status: 'ACTIVE', attempt_status: 'IN_PROGRESS' }],
    [studentUser.id]
  );
  assert.equal(sInProgress.status, 'in_progress');
  assert.equal(sInProgress.canStart, false);
  assert.equal(sInProgress.canResume, true);

  // completed single-attempt
  const sCompleted = submissionUtils.getStudentAssessmentStatus(
    activeAsm,
    [{ id: 's-done', assessmentId: 'asm-1', candidateId: studentUser.id, state: 'SUBMITTED', status: 'SUBMITTED', completed_at: '2026-11-01T10:00:00Z' }],
    [studentUser.id]
  );
  assert.equal(sCompleted.status, 'completed');
  assert.equal(sCompleted.canStart, false);
  assert.equal(sCompleted.canResume, false);
  assert.equal(sCompleted.canRetake, false);
  assert.equal(sCompleted.canEnterAssessment, false);

  // expired (window closed, never started)
  const sExpired = submissionUtils.getStudentAssessmentStatus(
    { ...activeAsm, id: 'asm-exp', status: 'CLOSED', endTime: '2020-01-01T00:00:00Z' },
    [],
    [studentUser.id]
  );
  assert.equal(sExpired.status, 'expired');
  assert.equal(sExpired.canEnterAssessment, false);

  // cancelled
  const sCancelled = submissionUtils.getStudentAssessmentStatus(
    { ...activeAsm, id: 'asm-can', status: 'CANCELLED' },
    [],
    [studentUser.id]
  );
  assert.equal(sCancelled.status, 'cancelled');
  assert.equal(sCancelled.canEnterAssessment, false);
});

test('3. CandidateDashboard shows Start Test / Resume Test / Completed / Retake / Cancelled / Expired correctly', () => {
  const baseAsm = {
    title: 'Core Java Practical',
    durationMinutes: 60,
    status: 'ACTIVE',
    questions: sampleQuestions,
  };

  // A. not_started -> Start Test
  const htmlStart = renderDashboard([{ ...baseAsm, id: 'a-start', maxAttempts: 1 }], []);
  assert.match(htmlStart, />Start Test</);
  assert.doesNotMatch(htmlStart, /Resume Test/);

  // B. in_progress -> Resume Test
  const htmlResume = renderDashboard(
    [{ ...baseAsm, id: 'a-resume', maxAttempts: 1 }],
    [{ id: 'sess-ip', assessmentId: 'a-resume', candidateId: studentUser.id, state: 'ACTIVE', attempt_status: 'IN_PROGRESS', startedAt: '2026-11-01T09:00:00Z' }]
  );
  assert.match(htmlResume, />Resume Test</);
  assert.match(htmlResume, /In Progress/);
  assert.doesNotMatch(htmlResume, />Start Test</);

  // C. completed single-attempt, unpublished results -> NEVER shows Start Test; shows Submitted — Awaiting Results
  const htmlCompletedUnpub = renderDashboard(
    [{ ...baseAsm, id: 'a-done-unpub', maxAttempts: 1, resultsPublished: false }],
    [{ id: 'sess-done-1', assessmentId: 'a-done-unpub', candidateId: studentUser.id, state: 'SUBMITTED', status: 'SUBMITTED', score: 18, completedAt: '2026-11-01T09:50:00Z' }]
  );
  assert.doesNotMatch(htmlCompletedUnpub, />Start Test</);
  assert.doesNotMatch(htmlCompletedUnpub, /Resume Test/);
  assert.match(htmlCompletedUnpub, /Completed \(1\/1\)/);
  assert.match(htmlCompletedUnpub, /Submitted — Awaiting Results/);
  assert.match(htmlCompletedUnpub, />Awaiting Results</);

  // D. completed single-attempt, published results -> shows View Result, NO Start Test
  const htmlCompletedPub = renderDashboard(
    [{ ...baseAsm, id: 'a-done-pub', maxAttempts: 1, resultsPublished: true, showResultsToStudents: true }],
    [{ id: 'sess-done-2', assessmentId: 'a-done-pub', candidateId: studentUser.id, state: 'SUBMITTED', status: 'SUBMITTED', score: 18, completedAt: '2026-11-01T09:50:00Z' }]
  );
  assert.doesNotMatch(htmlCompletedPub, />Start Test</);
  assert.match(htmlCompletedPub, /Completed \(1\/1\)/);
  assert.match(htmlCompletedPub, />View Result</);

  // E. multi-attempt (1/2 used) -> shows Retake Test (Attempt 2/2) + Previous Attempts history
  const htmlMultiRetake = renderDashboard(
    [{ ...baseAsm, id: 'a-multi', maxAttempts: 2, allowRetake: true, resultsPublished: true, showResultsToStudents: true }],
    [{ id: 'sess-m-1', assessmentId: 'a-multi', candidateId: studentUser.id, state: 'SUBMITTED', status: 'SUBMITTED', attemptNumber: 1, score: 14, completedAt: '2026-11-01T09:50:00Z' }]
  );
  assert.match(htmlMultiRetake, /Retake Test \(Attempt 2\/2\)/);
  assert.match(htmlMultiRetake, /Previous Attempts:/);
  assert.match(htmlMultiRetake, /Attempt #1: 14\/20/);

  // F. cancelled & expired -> never show Start Test
  const htmlCancelled = renderDashboard([{ ...baseAsm, id: 'a-can', status: 'CANCELLED' }], []);
  assert.doesNotMatch(htmlCancelled, />Start Test</);
  assert.match(htmlCancelled, /Assessment cancelled/);

  const htmlExpired = renderDashboard(
    [{ ...baseAsm, id: 'a-exp', status: 'CLOSED', endTime: '2020-01-01T00:00:00Z' }],
    []
  );
  assert.doesNotMatch(htmlExpired, />Start Test</);
  assert.match(htmlExpired, /Assessment expired/);
});
