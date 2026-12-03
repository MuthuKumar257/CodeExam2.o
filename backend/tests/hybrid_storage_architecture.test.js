import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import fs from 'fs/promises';
import path from 'path';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test-hybrid-storage-secret-key';
}

import { AuthController } from '../controllers/authController.js';
import { UserService } from '../services/userService.js';
import { memoryStore } from '../services/supabaseService.js';
import {
  setGoogleDriveClientForTesting,
  uploadVideoToDrive,
  ensureDriveFolderHierarchy,
} from '../services/googleDriveService.js';
import {
  createRecording,
  appendChunk,
  finalizeRecording,
  getRecording,
  listAllRecordings,
  retryRecordingUpload,
  resumePendingUploads,
} from '../services/recordingService.js';
import recordingRoutes, { registerRecordingLookups } from '../routes/recordingRoutes.js';
import driveRoutes from '../routes/driveRoutes.js';

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

test('Hybrid Storage Architecture — Auth, Drive Hierarchy, Workflow & Security', async (t) => {
  const runId = Date.now().toString(36);
  const createdTempFiles = [];

  await t.test('1. Auth hashes passwords cleanly and rejects hardcoded demo password bypasses', async () => {
    const email = `hybrid.sec.${runId}@drngpit.ac.in`;
    const created = await UserService.createUser({
      name: 'Hybrid Security Student',
      email,
      password: 'RealStrongPassword#99',
      role: 'STUDENT',
      register_number: `REG-HYB-${runId}`,
      extraFields: { rawPassword: 'SHOULD_BE_STRIPPED', tempPassword: 'ALSO_STRIPPED' },
    });

    assert.equal(created.password, undefined);
    assert.equal(created.rawPassword, undefined);
    assert.equal(created.tempPassword, undefined);

    const stored = memoryStore.users.find((u) => u.id === created.id);
    assert.ok(stored);
    assert.ok(stored.password.startsWith('$2'));
    assert.notEqual(stored.password, 'RealStrongPassword#99');
    assert.equal(stored.rawPassword, undefined);
    assert.equal(stored.tempPassword, undefined);

    // Reject hardcoded demo passwords like 'password' / 'Student@123' / 'Admin@123'
    for (const bypassCandidate of ['password', 'Student@123', 'Admin@123', 'Faculty@123']) {
      const req = { body: { identifier: email, password: bypassCandidate } };
      const res = createMockRes();
      await AuthController.login(req, res, (err) => { throw err; });
      assert.equal(res.statusCode, 401);
      assert.equal(res.body.success, false);
    }

    // Valid password succeeds and does not leak hash or rawPassword
    const okReq = { body: { identifier: email, password: 'RealStrongPassword#99' } };
    const okRes = createMockRes();
    await AuthController.login(okReq, okRes, (err) => { throw err; });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.success, true);
    assert.ok(okRes.body.data.token);
    assert.equal(okRes.body.data.user.password, undefined);
    assert.equal(okRes.body.data.user.rawPassword, undefined);
  });

  await t.test('2. Google Drive organizes recordings under private CodeExam Recordings/<Assessment>/<Student> hierarchy without public links', async () => {
    const createdFolders = [];
    const createdPermissions = [];
    const uploadedFiles = [];

    const mockDrive = {
      files: {
        list: async ({ q }) => {
          const match = q.match(/name = '([^']+)'/);
          const folderName = match?.[1];
          const existing = createdFolders.find((f) => f.name === folderName);
          return { data: { files: existing ? [{ id: existing.id, name: existing.name }] : [] } };
        },
        create: async ({ requestBody, media }) => {
          if (requestBody.mimeType === 'application/vnd.google-apps.folder') {
            const folder = {
              id: `fld-${createdFolders.length + 1}`,
              name: requestBody.name,
              parents: requestBody.parents || [],
            };
            createdFolders.push(folder);
            return { data: folder };
          }
          if (media?.body) {
            for await (const _chunk of media.body) {}
          }
          const uploaded = {
            id: `drv-priv-${uploadedFiles.length + 1}`,
            name: requestBody.name,
            parents: requestBody.parents || [],
            size: '16',
            webViewLink: `https://drive.google.com/file/d/drv-priv-${uploadedFiles.length + 1}/view`,
          };
          uploadedFiles.push(uploaded);
          return { data: uploaded };
        },
        get: async ({ fileId }) => {
          const found = uploadedFiles.find((u) => u.id === fileId);
          return { data: found || { id: fileId, name: 'folder', size: '16' } };
        },
      },
      permissions: {
        create: async (args) => {
          createdPermissions.push(args);
          return { data: { id: 'perm-1' } };
        },
      },
    };

    setGoogleDriveClientForTesting(mockDrive);
    const tempFile = path.resolve(`./data/recordings/hier-test-${runId}.webm`);
    await fs.mkdir(path.dirname(tempFile), { recursive: true });
    await fs.writeFile(tempFile, Buffer.from('PRIVATE_VIDEO_BYTES'));
    createdTempFiles.push(tempFile);

    try {
      const hierarchy = await ensureDriveFolderHierarchy({
        drive: mockDrive,
        rootFolderId: null,
        assessmentId: `asmt-${runId}`,
        studentId: `stu-${runId}`,
      });
      assert.equal(hierarchy.folderPath, `CodeExam Recordings/asmt-${runId}/stu-${runId}`);
      assert.deepEqual(
        createdFolders.map((f) => f.name),
        ['CodeExam Recordings', `asmt-${runId}`, `stu-${runId}`]
      );
      assert.deepEqual(createdFolders[1].parents, [createdFolders[0].id]);
      assert.deepEqual(createdFolders[2].parents, [createdFolders[1].id]);

      const uploadRes = await uploadVideoToDrive({
        filePath: tempFile,
        recordingId: `rec-hier-${runId}`,
        assessmentId: `asmt-${runId}`,
        candidateId: `stu-${runId}`,
        duration: 42,
      });

      assert.equal(uploadRes.success, true);
      assert.equal(uploadRes.verified, true);
      assert.equal(uploadRes.isPrivate, true);
      assert.equal(uploadRes.driveDownloadUrl, null);
      assert.equal(uploadRes.driveFolderId, hierarchy.studentFolderId);
      assert.deepEqual(uploadedFiles[0].parents, [hierarchy.studentFolderId]);
      assert.equal(createdPermissions.length, 0, 'Must NEVER create public Drive permissions');
    } finally {
      setGoogleDriveClientForTesting(null);
    }
  });

  await t.test('3. Duplicate prevention, failed upload recovery via retry/resume, and exam integrity', async () => {
    const assessmentId = `asmt-dup-${runId}`;
    const attemptId = `sess-dup-${runId}`;
    const studentId = `stu-dup-${runId}`;

    // Preserve pre-existing exam session & submission
    memoryStore.sessions.push({
      id: attemptId,
      testId: assessmentId,
      candidateId: studentId,
      candidateName: 'Exam Integrity Student',
      registerNumber: `REG-${runId}`,
      status: 'SUBMITTED',
      score: 95,
    });

    const r1 = await createRecording({
      assessmentId,
      attemptId,
      sessionId: attemptId,
      studentId,
      recordingType: 'screen',
    });
    const r2 = await createRecording({
      assessmentId,
      attemptId,
      sessionId: attemptId,
      studentId,
      recordingType: 'screen',
    });

    assert.equal(r1.recordingId, r2.recordingId);
    assert.equal(r2.deduplicated, true);

    await appendChunk(r1.recordingId, 0, Buffer.from('CHUNK_ZERO_BYTES'), 12);

    // Force Drive failure on finalize -> local file preserved & exam session untouched
    setGoogleDriveClientForTesting({
      files: {
        create: async ({ media }) => {
          media?.body?.destroy?.();
          throw new Error('Drive transient outage');
        },
      },
    });

    try {
      const failedFinalize = await finalizeRecording(r1.recordingId, 15, []);
      assert.equal(failedFinalize.status, 'COMPLETED');
      assert.equal(failedFinalize.uploadStatus, 'LOCAL_PRESERVED');
      assert.equal(failedFinalize.isDriveVerified, false);
      createdTempFiles.push(failedFinalize.filePath);

      const sessionStillIntact = memoryStore.sessions.find((s) => s.id === attemptId);
      assert.equal(sessionStillIntact.status, 'SUBMITTED');
      assert.equal(sessionStillIntact.score, 95);

      // Now Drive recovers and retry/resume succeeds
      setGoogleDriveClientForTesting({
        files: {
          create: async ({ requestBody, media }) => {
            for await (const _c of media.body) {}
            return { data: { id: `drv-retried-${runId}`, name: requestBody.name, size: '16' } };
          },
          get: async ({ fileId }) => ({ data: { id: fileId, size: '16' } }),
        },
      });

      const resumed = await resumePendingUploads();
      const targetResumed = resumed.find((x) => x.recordingId === r1.recordingId) || await retryRecordingUpload(r1.recordingId);
      assert.equal(targetResumed.uploadStatus, 'COMPLETED');
      assert.equal(targetResumed.isDriveVerified, true);
      assert.equal(targetResumed.driveFileId, `drv-retried-${runId}`);

      const stored = await getRecording(r1.recordingId);
      assert.equal(stored.uploadStatus, 'COMPLETED');
      const listed = await listAllRecordings({ assessmentId });
      assert.ok(listed.some((rec) => rec.recordingId === r1.recordingId && rec.studentRegisterNo === `REG-${runId}`));
    } finally {
      setGoogleDriveClientForTesting(null);
    }
  });

  await t.test('4. HTTP routes enforce admin-only playback/download/Drive access and student ownership on capture', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/recordings', recordingRoutes);
    app.use('/api/drive', driveRoutes);
    registerRecordingLookups(app);

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const secret = process.env.JWT_SECRET;
    const studentToken = jwt.sign({ id: `stu-http-${runId}`, role: 'STUDENT', name: 'Student One' }, secret);
    const otherStudentToken = jwt.sign({ id: `stu-other-${runId}`, role: 'STUDENT', name: 'Other Student' }, secret);
    const facultyToken = jwt.sign({ id: `fac-http-${runId}`, role: 'FACULTY', name: 'Faculty One' }, secret);
    const adminToken = jwt.sign({ id: `adm-http-${runId}`, role: 'ADMIN', name: 'Admin One' }, secret);

    try {
      // Student starts own recording -> 201
      const startRes = await fetch(`${baseUrl}/api/recordings/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studentToken}` },
        body: JSON.stringify({
          assessmentId: `asmt-http-${runId}`,
          attemptId: `att-http-${runId}`,
          studentId: `stu-http-${runId}`,
        }),
      });
      assert.equal(startRes.status, 201);
      const startJson = await startRes.json();
      const recId = startJson.data.recordingId;

      // Another student cannot append chunks -> 403
      const fd = new FormData();
      fd.append('chunk', new Blob([Buffer.from('HACK')]), 'chunk.webm');
      fd.append('chunkIndex', '0');
      const spoofChunkRes = await fetch(`${baseUrl}/api/recordings/${recId}/chunk`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${otherStudentToken}` },
        body: fd,
      });
      assert.equal(spoofChunkRes.status, 403);

      // Owner uploads chunk & finalizes
      const ownerFd = new FormData();
      ownerFd.append('chunk', new Blob([Buffer.from('VALID_VIDEO_PAYLOAD')]), 'chunk0.webm');
      ownerFd.append('chunkIndex', '0');
      const ownerChunkRes = await fetch(`${baseUrl}/api/recordings/${recId}/chunk`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${studentToken}` },
        body: ownerFd,
      });
      assert.equal(ownerChunkRes.status, 200);

      const finalizeRes = await fetch(`${baseUrl}/api/recordings/${recId}/finalize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${studentToken}` },
        body: JSON.stringify({ duration: 25 }),
      });
      assert.equal(finalizeRes.status, 200);
      const finJson = await finalizeRes.json();
      assert.equal(finJson.data.driveViewUrl, undefined, 'Student finalize response must not expose Drive links');
      createdTempFiles.push(path.resolve(`./data/recordings/${recId}.webm`));

      // Unauthenticated, Student, and Faculty blocked from Admin recording listing, playback, download, and Drive endpoints
      for (const pathCheck of [
        '/api/recordings/admin/all',
        `/api/recordings/stream/${recId}`,
        `/api/recordings/${recId}/download`,
        '/api/drive/status',
      ]) {
        const unauthRes = await fetch(`${baseUrl}${pathCheck}`);
        assert.equal(unauthRes.status, 401, `Expected 401 on ${pathCheck}`);

        const stuRes = await fetch(`${baseUrl}${pathCheck}`, {
          headers: { Authorization: `Bearer ${studentToken}` },
        });
        assert.equal(stuRes.status, 403, `Expected 403 for student on ${pathCheck}`);

        const facRes = await fetch(`${baseUrl}${pathCheck}`, {
          headers: { Authorization: `Bearer ${facultyToken}` },
        });
        assert.equal(facRes.status, 403, `Expected 403 for faculty on ${pathCheck}`);
      }

      // Admin can list, stream, and download private video directly
      const adminListRes = await fetch(`${baseUrl}/api/recordings/admin/all`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(adminListRes.status, 200);
      const adminListJson = await adminListRes.json();
      assert.ok(adminListJson.data.recordings.some((r) => r.recordingId === recId));

      const adminStreamRes = await fetch(`${baseUrl}/api/recordings/stream/${recId}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(adminStreamRes.status, 200);
      const streamedBytes = await adminStreamRes.text();
      assert.equal(streamedBytes, 'VALID_VIDEO_PAYLOAD');

      const adminDlRes = await fetch(`${baseUrl}/api/recordings/${recId}/download`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      assert.equal(adminDlRes.status, 200);
      assert.ok(adminDlRes.headers.get('content-disposition')?.includes('attachment'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // Cleanup temp recording files
  for (const fp of createdTempFiles) {
    if (fp) {
      await fs.unlink(fp).catch(() => {});
    }
  }
});
