import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let vite;
let Sidebar;
let CandidateDashboard;
let AssessmentCompletedLockView;
let AdminDashboard;

before(async () => {
  vite = await createServer({
    configFile: './vite.config.ts',
    configLoader: 'runner',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });

  Sidebar = (await vite.ssrLoadModule('/src/components/common/Sidebar.tsx')).Sidebar;
  CandidateDashboard = (await vite.ssrLoadModule('/src/components/candidate/CandidateDashboard.tsx')).CandidateDashboard;
  AssessmentCompletedLockView = (await vite.ssrLoadModule('/src/components/candidate/AssessmentCompletedLockView.tsx')).AssessmentCompletedLockView;
  AdminDashboard = (await vite.ssrLoadModule('/src/components/admin/AdminDashboard.tsx')).AdminDashboard;
});

after(async () => {
  if (vite) await vite.close();
});

test('1. Student Sidebar omits Rankings and Leaderboard completely', () => {
  const html = renderToStaticMarkup(
    React.createElement(Sidebar, {
      role: 'CANDIDATE',
      activeNav: 'candidate_dashboard',
      onSelectNav: () => {},
    })
  );

  assert.match(html, /My Assessments/);
  assert.doesNotMatch(html, /Leaderboard|Rankings/i);
});

test('2. CandidateDashboard removes leaderboard UI and hides marks until resultsPublished is enabled', () => {
  const baseProps = {
    sessions: [
      {
        id: 'sess-1',
        assessmentId: 'asm-1',
        candidateId: 'stu-1',
        candidateName: 'Priya',
        state: 'SUBMITTED',
        status: 'SUBMITTED',
        score: 18,
        total_marks: 20,
        startedAt: '2026-10-01T10:00:00Z',
        completedAt: '2026-10-01T10:40:00Z',
      },
    ],
    submissions: [],
    questions: [{ id: 'q1', title: 'Two Sum', points: 20, difficulty: 'EASY' }],
    currentUser: { id: 'stu-1', name: 'Priya', email: 'priya@drngpit.ac.in', role: 'CANDIDATE' },
    currentUserId: 'stu-1',
    onStartAssessment: () => {},
    onViewResults: () => {},
    onNavigateToTab: () => {},
  };

  const unpublishedHtml = renderToStaticMarkup(
    React.createElement(CandidateDashboard, {
      ...baseProps,
      assessments: [
        {
          id: 'asm-1',
          title: 'Midterm Privacy Test',
          durationMinutes: 60,
          resultsPublished: false,
          showResultsToStudents: false,
          questions: [{ id: 'q1', title: 'Two Sum', points: 20, difficulty: 'EASY' }],
        },
      ],
    })
  );

  assert.doesNotMatch(unpublishedHtml, /Leaderboard|View Class Rankings/i);
  assert.match(unpublishedHtml, /Results not yet published/);
  assert.doesNotMatch(unpublishedHtml, /18\/20/);

  const publishedHtml = renderToStaticMarkup(
    React.createElement(CandidateDashboard, {
      ...baseProps,
      assessments: [
        {
          id: 'asm-1',
          title: 'Midterm Privacy Test',
          durationMinutes: 60,
          resultsPublished: true,
          showResultsToStudents: true,
          questions: [{ id: 'q1', title: 'Two Sum', points: 20, difficulty: 'EASY' }],
        },
      ],
    })
  );

  assert.doesNotMatch(publishedHtml, /Leaderboard|View Class Rankings/i);
  assert.match(publishedHtml, /18\/20/);
  assert.match(publishedHtml, /View Result/);
});

test('3. AssessmentCompletedLockView enforces unpublished lock and renders anonymous statistics when published', () => {
  const session = {
    id: 'sess-1',
    assessmentId: 'asm-1',
    candidateId: 'stu-1',
    candidateName: 'Priya',
    state: 'SUBMITTED',
    score: 15,
    warningsCount: 0,
    completedAt: '2026-10-01T10:40:00Z',
  };
  const submissions = [
    {
      id: 'sub-1',
      questionId: 'q1',
      candidateId: 'stu-1',
      assessmentId: 'asm-1',
      status: 'Accepted',
      score: 15,
      testCasesPassed: 3,
      totalTestCases: 3,
      sourceCode: 'console.log(1)',
    },
  ];
  const q1 = { id: 'q1', title: 'Prefix Sum', points: 20, difficulty: 'EASY', sampleTestCases: [], hiddenTestCases: [] };

  const unpublishedHtml = renderToStaticMarkup(
    React.createElement(AssessmentCompletedLockView, {
      assessment: { id: 'asm-1', title: 'OS Exam', resultsPublished: false, showResultsToStudents: false, questions: [q1] },
      session,
      submissions,
      disableAutoFetch: true,
      onReturnToDashboard: () => {},
    })
  );

  assert.match(unpublishedHtml, /Results not yet published/);
  assert.doesNotMatch(unpublishedHtml, /15 \/ 20|Lowest Score|Average Score|Highest Score/);

  const publishedHtml = renderToStaticMarkup(
    React.createElement(AssessmentCompletedLockView, {
      assessment: { id: 'asm-1', title: 'OS Exam', resultsPublished: true, showResultsToStudents: true, questions: [q1] },
      session,
      submissions,
      disableAutoFetch: true,
      initialStatistics: {
        assessmentId: 'asm-1',
        resultsPublished: true,
        lowestScore: 8,
        averageScore: 14.5,
        highestScore: 20,
      },
      onReturnToDashboard: () => {},
    })
  );

  assert.match(publishedHtml, /Evaluation Score/);
  assert.match(publishedHtml, /Lowest Score/);
  assert.match(publishedHtml, /Average Score/);
  assert.match(publishedHtml, /Highest Score/);
  assert.match(publishedHtml, /14\.5/);
});

test('4. AdminDashboard preserves result publication controls and rankings access', () => {
  const html = renderToStaticMarkup(
    React.createElement(AdminDashboard, {
      analytics: { totalInstitutions: 1, totalUsers: 2, activeAssessments: 1, completedSessions: 1, highRiskAlerts: 0 },
      users: [],
      assessments: [
        { id: 'asm-pub', title: 'Published Exam', resultsPublished: true },
        { id: 'asm-hid', title: 'Hidden Exam', resultsPublished: false },
      ],
      sessions: [],
      submissions: [],
      questions: [],
      results: [],
      classes: [],
      currentUser: { id: 'adm-1', name: 'Admin', email: 'admin@drngpit.ac.in', role: 'ADMIN' },
      onAddUser: async () => {},
      onDeleteUser: async () => {},
      onAddClass: async () => {},
      onUpdateClass: async () => {},
      onDeleteClass: async () => {},
      onUpdateSystemSettings: async () => {},
      onUpdateAvatar: async () => {},
      onUpdatePassword: async () => {},
    })
  );

  assert.match(html, /Assessment Result Publication Controls/);
  assert.match(html, /Publish Results/);
  assert.match(html, /Unpublish Results/);
});
