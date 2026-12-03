import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let vite;
let QuestionBank;
let bulkDeleteQuestionsApi;

const sampleQuestions = [
  {
    id: 'q-test-1',
    type: 'CODING',
    title: 'Two Sum Problem',
    problemStatement: 'Find two numbers adding to target.',
    difficulty: 'EASY',
    tags: ['Array', 'Hash'],
    points: 20,
    inputsCount: 2,
    pointsPerHiddenTestCase: 10,
    testCases: [
      { id: 'tc-1', input: '[2,7,11,15], 9', expectedOutput: '[0,1]', isPublic: true },
      { id: 'tc-2', input: '[3,2,4], 6', expectedOutput: '[1,2]', isPublic: false },
    ],
  },
  {
    id: 'q-test-2',
    type: 'CODING',
    title: 'Binary Tree Level Order',
    problemStatement: 'Return level order traversal.',
    difficulty: 'MEDIUM',
    tags: ['Tree', 'BFS'],
    points: 30,
    inputsCount: 1,
    pointsPerHiddenTestCase: 15,
    testCases: [
      { id: 'tc-3', input: '[3,9,20]', expectedOutput: '[[3],[9,20]]', isPublic: true },
    ],
  },
  {
    id: 'q-test-3',
    type: 'CODING',
    title: 'Median of Two Sorted Arrays',
    problemStatement: 'Find median in O(log(m+n)).',
    difficulty: 'HARD',
    tags: ['Binary Search'],
    points: 50,
    inputsCount: 2,
    pointsPerHiddenTestCase: 25,
    testCases: [],
  },
];

before(async () => {
  vite = await createServer({
    configFile: './vite.config.ts',
    configLoader: 'runner',
    server: { middlewareMode: true },
    appType: 'custom',
  });
  ({ QuestionBank } = await vite.ssrLoadModule('/src/components/faculty/QuestionBank.tsx'));
  ({ bulkDeleteQuestionsApi } = await vite.ssrLoadModule('/src/services/api.ts'));
});

after(async () => {
  await vite?.close();
});

test('QuestionBank renders per-question checkboxes, selection controls, counts, and pagination', () => {
  const markup = renderToStaticMarkup(
    React.createElement(QuestionBank, {
      questions: sampleQuestions,
      onAddQuestion: () => {},
      onUpdateQuestion: () => {},
      onDeleteQuestion: async () => {},
      onBulkDeleteQuestions: async () => ({
        deletedIds: [],
        notFoundIds: [],
        failed: [],
        deletedCount: 0,
        requestedCount: 0,
      }),
      pageSize: 2,
    })
  );

  // Per-question checkboxes for page 1 (2 questions per page)
  assert.match(markup, /aria-label="Select question Two Sum Problem"/);
  assert.match(markup, /aria-label="Select question Binary Tree Level Order"/);
  assert.doesNotMatch(markup, /aria-label="Select question Median of Two Sorted Arrays"/);

  // Select All / Page and Delete Selected controls + counts
  assert.match(markup, /Select Page/);
  assert.match(markup, /Select All \(3\)/);
  assert.match(markup, /data-testid="selected-question-count"[^>]*>.*?0.*?selected/);
  assert.match(markup, /3 questions/);
  assert.match(markup, /Delete Selected/);

  // Pagination controls
  assert.match(markup, /Page 1 of 2/);
  assert.match(markup, /Showing.*1.*2.*of.*3/);

  // Existing UI controls preserved
  assert.match(markup, /Question Bank/);
  assert.match(markup, /Add Coding Question/);
  assert.match(markup, /Import Excel \/ CSV/);
  assert.match(markup, /Excel Template/);
});

test('QuestionBank renders single-page Select All label when all questions fit on one page', () => {
  const markup = renderToStaticMarkup(
    React.createElement(QuestionBank, {
      questions: sampleQuestions,
      onAddQuestion: () => {},
      onDeleteQuestion: async () => {},
      pageSize: 12,
    })
  );

  assert.match(markup, /aria-label="Select all questions"/);
  assert.match(markup, /aria-label="Select question Median of Two Sorted Arrays"/);
});

test('bulkDeleteQuestionsApi rejects empty and invalid ID arrays before issuing network requests', async () => {
  await assert.rejects(() => bulkDeleteQuestionsApi([]), /Select at least one question/);
  await assert.rejects(() => bulkDeleteQuestionsApi(['bad id!']), /Invalid question ID/);
});
