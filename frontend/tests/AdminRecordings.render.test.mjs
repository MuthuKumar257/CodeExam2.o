import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let vite;
let AdminRecordingsPanel;
let Sidebar;

before(async () => {
  vite = await createServer({
    configFile: './vite.config.ts',
    configLoader: 'runner',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });

  const panelMod = await vite.ssrLoadModule('/src/components/admin/AdminRecordingsPanel.tsx');
  const sideMod = await vite.ssrLoadModule('/src/components/common/Sidebar.tsx');
  AdminRecordingsPanel = panelMod.AdminRecordingsPanel;
  Sidebar = sideMod.Sidebar;
});

after(async () => {
  if (vite) await vite.close();
});

test('1. Admin Sidebar includes Proctoring Recordings navigation item', () => {
  const html = renderToStaticMarkup(
    React.createElement(Sidebar, {
      role: 'ADMIN',
      activeNav: 'admin_recordings',
      onSelectNav: () => {},
    })
  );

  assert.match(html, /Proctoring Recordings/);
});

test('2. AdminRecordingsPanel displays assessment name, student name/register no, duration, upload status, retry, playback & download controls', () => {
  const html = renderToStaticMarkup(
    React.createElement(AdminRecordingsPanel, {
      disableAutoFetch: true,
      assessments: [
        { id: 'asmt-101', title: 'Midterm Algorithms Exam' },
      ],
      users: [
        { id: 'stu-1', name: 'Ananya Rao', registerNumber: '22CS045', email: 'ananya@drngpit.ac.in', role: 'CANDIDATE' },
      ],
      initialRecordings: [
        {
          recordingId: 'rec-drive-1',
          assessmentId: 'asmt-101',
          studentId: 'stu-1',
          recordingType: 'screen',
          status: 'COMPLETED',
          duration: 185,
          sizeBytes: 2048000,
          uploadStatus: 'COMPLETED',
          isDriveVerified: true,
          driveFolderPath: 'CodeExam Recordings/asmt-101/stu-1',
        },
        {
          recordingId: 'rec-pending-2',
          assessmentId: 'asmt-101',
          studentId: 'stu-1',
          recordingType: 'camera',
          status: 'COMPLETED',
          duration: 65,
          sizeBytes: 512000,
          uploadStatus: 'LOCAL_PRESERVED',
          isDriveVerified: false,
        },
      ],
    })
  );

  assert.match(html, /Proctoring Recordings/);
  assert.match(html, /Midterm Algorithms Exam/);
  assert.match(html, /Ananya Rao/);
  assert.match(html, /22CS045/);
  assert.match(html, /03:05/);
  assert.match(html, /Drive Verified/);
  assert.match(html, /Local Preserved \(Retry Pending\)/);
  assert.match(html, /CodeExam Recordings\/asmt-101\/stu-1/);
  assert.match(html, /Retry/);
  assert.match(html, /Play/);
  assert.match(html, /Download/);
});
