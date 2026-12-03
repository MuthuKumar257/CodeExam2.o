import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let vite;
let CreateAssessment;
let LiveMonitoring;
let FacultyAssessmentsPage;

const sampleBank = [
  { id: 'q-e1', title: 'Two Sum', type: 'CODING', problemStatement: 'P1', difficulty: 'EASY', points: 10, tags: [] },
  { id: 'q-e2', title: 'Reverse String', type: 'CODING', problemStatement: 'P2', difficulty: 'EASY', points: 10, tags: [] },
  { id: 'q-m1', title: 'Merge Intervals', type: 'CODING', problemStatement: 'P3', difficulty: 'MEDIUM', points: 20, tags: [] },
  { id: 'q-h1', title: 'Word Ladder', type: 'CODING', problemStatement: 'P4', difficulty: 'HARD', points: 30, tags: [] },
];

before(async () => {
  vite = await createServer({
    configFile: './vite.config.ts',
    configLoader: 'runner',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });

  const caMod = await vite.ssrLoadModule('/src/components/faculty/CreateAssessment.tsx');
  const lmMod = await vite.ssrLoadModule('/src/components/faculty/LiveMonitoring.tsx');
  const faMod = await vite.ssrLoadModule('/src/components/faculty/FacultyAssessmentsPage.tsx');
  CreateAssessment = caMod.CreateAssessment;
  LiveMonitoring = lmMod.LiveMonitoring;
  FacultyAssessmentsPage = faMod.FacultyAssessmentsPage;
});

after(async () => {
  if (vite) await vite.close();
});

test('1. CreateAssessment initializes randomized difficulty settings cleanly', () => {
  const html = renderToStaticMarkup(
    React.createElement(CreateAssessment, {
      questionBank: sampleBank,
      onCreateAssessment: () => {},
      onCancel: () => {},
      editingAssessment: {
        id: 'asm-edit-rand',
        title: 'Difficulty Allocation Exam',
        description: '',
        instructions: '',
        durationMinutes: 60,
        startTime: new Date().toISOString(),
        endTime: new Date(Date.now() + 3600000).toISOString(),
        maxAttempts: 1,
        passingScore: 50,
        institutionId: 'inst-1',
        facultyId: 'fac-1',
        facultyName: 'Faculty',
        allowedLanguages: ['javascript'],
        securitySettings: {},
        riskWeights: {},
        questions: [],
        candidateIds: [],
        status: 'ACTIVE',
        randomizeQuestions: true,
        easyCount: 2,
        mediumCount: 1,
        hardCount: 1,
        totalQuestionsCount: 4,
        questionPoolMode: 'BANK',
        createdAt: new Date().toISOString(),
      },
    })
  );

  assert.match(html, /Edit Assessment/);
});

test('2. LiveMonitoring displays candidate allocation breakdown & status safely', () => {
  const html = renderToStaticMarkup(
    React.createElement(LiveMonitoring, {
      assessments: [
        {
          id: 'asm-live-1',
          title: 'Midterm Algorithms',
          description: '',
          instructions: '',
          durationMinutes: 60,
          startTime: new Date(Date.now() - 60000).toISOString(),
          endTime: new Date(Date.now() + 3600000).toISOString(),
          maxAttempts: 1,
          passingScore: 50,
          institutionId: 'inst-1',
          facultyId: 'fac-1',
          facultyName: 'Prof',
          allowedLanguages: ['python'],
          securitySettings: { maxWarnings: 5 },
          riskWeights: {},
          questions: sampleBank,
          candidateIds: [],
          status: 'ACTIVE',
          randomizeQuestions: true,
          createdAt: new Date().toISOString(),
        },
      ],
      questions: sampleBank,
      sessions: [
        {
          id: 'sess-live-1',
          candidateId: 'stu-1',
          candidateName: 'Priya Sharma',
          candidateEmail: 'priya@test.edu',
          candidateRegisterNo: 'REG7788',
          assessmentId: 'asm-live-1',
          assessmentTitle: 'Midterm Algorithms',
          state: 'ACTIVE',
          currentQuestionIndex: 0,
          allocatedQuestionIds: ['q-e1', 'q-e2', 'q-m1', 'q-h1'],
          allocatedEasyCount: 2,
          allocatedMediumCount: 1,
          allocatedHardCount: 1,
          allocationStatus: 'ALLOCATED',
          warningsCount: 0,
          cameraActive: true,
          micActive: true,
          fullscreenActive: true,
          connectionStatus: 'CONNECTED',
          proctoringEvents: [],
          startedAt: new Date().toISOString(),
        },
      ],
      onInspectCandidate: () => {},
    })
  );

  assert.match(html, /Question Allocations/);
  assert.match(html, /Priya Sharma/);
  assert.match(html, /REG7788/);
  assert.match(html, /E:2/);
  assert.match(html, /M:1/);
  assert.match(html, /H:1/);
  assert.match(html, /ALLOCATED/);
  assert.ok(FacultyAssessmentsPage);
});
