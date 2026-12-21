import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test-faculty-student-deletion-secret';
}

import { memoryStore } from '../services/supabaseService.js';
import { UserService } from '../services/userService.js';
import { SessionService } from '../services/sessionService.js';
import studentRoutes from '../routes/studentRoutes.js';
import userRoutes from '../routes/userRoutes.js';
import authRoutes from '../routes/authRoutes.js';
import dbRoutes from '../routes/dbRoutes.js';
import { classesRouter } from '../routes/academicRoutes.js';

function signUser(user) {
  return jwt.sign(user, process.env.JWT_SECRET, { expiresIn: '2h' });
}

test('Faculty Student Deletion — Authorization, Soft/Hard Delete, Cascades, Login Block & Integrity', async (t) => {
  const runId = Date.now().toString(36);
  const snapshot = {
    users: [...memoryStore.users],
    classes: [...(memoryStore.classes || [])],
    tests: [...(memoryStore.tests || [])],
    sessions: [...(memoryStore.sessions || [])],
    submissions: [...(memoryStore.submissions || [])],
    allocations: [...(memoryStore.allocations || [])],
    deletedUserIds: new Set(memoryStore.deletedUserIds || []),
  };

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/students', studentRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/db', dbRoutes);
  app.use('/api/classes', classesRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    memoryStore.users = snapshot.users;
    memoryStore.classes = snapshot.classes;
    memoryStore.tests = snapshot.tests;
    memoryStore.sessions = snapshot.sessions;
    memoryStore.submissions = snapshot.submissions;
    memoryStore.allocations = snapshot.allocations;
    memoryStore.deletedUserIds = snapshot.deletedUserIds;
    await new Promise((resolve) => server.close(resolve));
  });

  const passwordHash = await bcrypt.hash('Student@123', 10);

  const facultyCse = {
    id: `fac-cse-${runId}`,
    name: 'Prof. CSE',
    email: `fac.cse.${runId}@drngpit.ac.in`,
    role: 'FACULTY',
    department: 'Computer Science & Engineering',
    classIds: [`cls-cse-${runId}`],
  };

  const facultyEce = {
    id: `fac-ece-${runId}`,
    name: 'Prof. ECE',
    email: `fac.ece.${runId}@drngpit.ac.in`,
    role: 'FACULTY',
    department: 'Electronics and Communication Engineering',
    classIds: [`cls-ece-${runId}`],
  };

  const studentWithHistory = {
    id: `stu-hist-${runId}`,
    name: 'Student History',
    email: `stu.hist.${runId}@drngpit.ac.in`,
    role: 'STUDENT',
    register_number: `22CSEH${runId.slice(-3)}`,
    registerNumber: `22CSEH${runId.slice(-3)}`,
    department: 'Computer Science and Engineering',
    password: passwordHash,
    classIds: [`cls-cse-${runId}`],
    class_ids: [`cls-cse-${runId}`],
    status: 'ACTIVE',
  };

  const studentClean = {
    id: `stu-clean-${runId}`,
    name: 'Student Clean',
    email: `stu.clean.${runId}@drngpit.ac.in`,
    role: 'STUDENT',
    register_number: `22CSEC${runId.slice(-3)}`,
    registerNumber: `22CSEC${runId.slice(-3)}`,
    department: 'CSE',
    password: passwordHash,
    classIds: [`cls-cse-${runId}`],
    class_ids: [`cls-cse-${runId}`],
    status: 'ACTIVE',
  };

  const studentOutsideEce = {
    id: `stu-ece-${runId}`,
    name: 'Student ECE',
    email: `stu.ece.${runId}@drngpit.ac.in`,
    role: 'STUDENT',
    register_number: `22ECE${runId.slice(-3)}`,
    registerNumber: `22ECE${runId.slice(-3)}`,
    department: 'Electronics and Communication Engineering',
    password: passwordHash,
    classIds: [`cls-ece-${runId}`],
    class_ids: [`cls-ece-${runId}`],
    status: 'ACTIVE',
  };

  const clsCse = {
    id: `cls-cse-${runId}`,
    name: 'CSE-A',
    department: 'Computer Science & Engineering',
    staffIds: [facultyCse.id],
    facultyIds: [facultyCse.id],
    studentIds: [studentWithHistory.id, studentClean.id],
    student_ids: [studentWithHistory.id, studentClean.id],
  };

  const clsEce = {
    id: `cls-ece-${runId}`,
    name: 'ECE-A',
    department: 'Electronics and Communication Engineering',
    staffIds: [facultyEce.id],
    facultyIds: [facultyEce.id],
    studentIds: [studentOutsideEce.id],
    student_ids: [studentOutsideEce.id],
  };

  const assessmentCse = {
    id: `asm-cse-${runId}`,
    title: 'DSA Mid Exam',
    facultyId: facultyCse.id,
    status: 'ACTIVE',
    candidateIds: [studentWithHistory.id, studentClean.id],
    candidate_ids: [studentWithHistory.id, studentClean.id],
  };

  const historicalSubmittedSession = {
    id: `sess-hist-${runId}`,
    test_id: assessmentCse.id,
    assessmentId: assessmentCse.id,
    student_id: studentWithHistory.id,
    candidateId: studentWithHistory.id,
    student_email: studentWithHistory.email,
    status: 'SUBMITTED',
    score: 18,
  };

  const activeSessionToTerminate = {
    id: `sess-active-${runId}`,
    test_id: assessmentCse.id,
    assessmentId: assessmentCse.id,
    student_id: studentWithHistory.id,
    candidateId: studentWithHistory.id,
    student_email: studentWithHistory.email,
    status: 'ACTIVE',
    attempt_status: 'IN_PROGRESS',
  };

  const historicalSubmission = {
    id: `sub-hist-${runId}`,
    assessmentId: assessmentCse.id,
    test_id: assessmentCse.id,
    student_id: studentWithHistory.id,
    candidateId: studentWithHistory.id,
    score: 18,
  };

  memoryStore.users = [
    ...snapshot.users,
    facultyCse,
    facultyEce,
    studentWithHistory,
    studentClean,
    studentOutsideEce,
  ];
  memoryStore.classes = [...snapshot.classes, clsCse, clsEce];
  memoryStore.tests = [...snapshot.tests, assessmentCse];
  memoryStore.sessions = [...snapshot.sessions, historicalSubmittedSession, activeSessionToTerminate];
  memoryStore.submissions = [...snapshot.submissions, historicalSubmission];
  memoryStore.allocations = [
    ...snapshot.allocations,
    { id: `alloc-clean-${runId}`, assessment_id: assessmentCse.id, student_id: studentClean.id, allocated_question_ids: ['q-1'] },
    { id: `alloc-hist-${runId}`, assessment_id: assessmentCse.id, student_id: studentWithHistory.id, allocated_question_ids: ['q-1'] },
  ];

  const cseToken = signUser({ id: facultyCse.id, email: facultyCse.email, role: 'FACULTY' });
  const eceToken = signUser({ id: facultyEce.id, email: facultyEce.email, role: 'FACULTY' });
  const stuHistToken = signUser({ id: studentWithHistory.id, email: studentWithHistory.email, role: 'STUDENT' });

  await t.test('1. Unauthorized faculty (outside department/class) and students cannot delete out-of-scope students', async () => {
    // ECE faculty trying to delete CSE student -> 403
    const crossDeptRes = await fetch(`${baseUrl}/api/students/${studentClean.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${eceToken}` },
    });
    assert.equal(crossDeptRes.status, 403);
    assert.ok(memoryStore.users.some((u) => u.id === studentClean.id));

    // CSE faculty trying to delete ECE faculty via /api/users -> 403
    const facTargetRes = await fetch(`${baseUrl}/api/users/${facultyEce.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${cseToken}` },
    });
    assert.equal(facTargetRes.status, 403);
    assert.ok(memoryStore.users.some((u) => u.id === facultyEce.id));

    // Student trying to delete peer -> 403
    const peerRes = await fetch(`${baseUrl}/api/students/${studentClean.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${stuHistToken}` },
    });
    assert.equal(peerRes.status, 403);
  });

  await t.test('2. Faculty deletes student with academic history -> soft-deleted, history preserved, active session terminated, login & API blocked', async () => {
    const delRes = await fetch(`${baseUrl}/api/students/${studentWithHistory.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${cseToken}` },
    });
    const delJson = await delRes.json();
    assert.equal(delRes.status, 200);
    assert.equal(delJson.data.deleted, true);
    assert.equal(delJson.data.softDeleted, true);
    assert.equal(delJson.data.preservedHistoricalRecords, true);

    // Historical submitted session & submission remain intact
    assert.ok(memoryStore.sessions.some((s) => s.id === historicalSubmittedSession.id && s.status === 'SUBMITTED'));
    assert.ok(memoryStore.submissions.some((s) => s.id === historicalSubmission.id));

    // Active session for deleted student was terminated
    const activeSess = memoryStore.sessions.find((s) => s.id === activeSessionToTerminate.id);
    assert.equal(activeSess.status, 'ENDED');
    assert.equal(activeSess.attempt_status, 'TERMINATED_ACCOUNT_DELETED');

    // Removed from classes & assessment assignments
    assert.ok(!clsCse.studentIds.includes(studentWithHistory.id));
    assert.ok(!assessmentCse.candidateIds.includes(studentWithHistory.id));

    // Excluded from /api/students, /api/db/all, and /api/classes counts
    const listRes = await fetch(`${baseUrl}/api/students?limit=500`, {
      headers: { Authorization: `Bearer ${cseToken}` },
    });
    const listJson = await listRes.json();
    assert.ok(!listJson.data.some((s) => s.id === studentWithHistory.id));

    const dbAllRes = await fetch(`${baseUrl}/api/db/all`, {
      headers: { Authorization: `Bearer ${cseToken}` },
    });
    const dbAllJson = await dbAllRes.json();
    assert.ok(!dbAllJson.data.users.some((u) => u.id === studentWithHistory.id));

    const clsRes = await fetch(`${baseUrl}/api/classes`, {
      headers: { Authorization: `Bearer ${cseToken}` },
    });
    const clsJson = await clsRes.json();
    const updatedCls = clsJson.data.find((c) => c.id === clsCse.id);
    assert.equal(updatedCls.student_count, 1);

    // Deleted student login is blocked (email was archived upon deletion, so credentials no longer match)
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: studentWithHistory.email, password: 'Student@123' }),
    });
    assert.ok([401, 403].includes(loginRes.status));

    // Existing JWT token for deleted student is blocked by authMiddleware
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${stuHistToken}` },
    });
    assert.equal(meRes.status, 403);

    // Starting/resuming exam as deleted student is blocked
    await assert.rejects(
      () => SessionService.startOrRestoreSession(assessmentCse.id, studentWithHistory.id, studentWithHistory.name, null, studentWithHistory.email),
      /deleted/i
    );
  });

  await t.test('3. Bulk student import and re-creation allow re-registering a deleted student email as a fresh isolated account', async () => {
    const originalDeletedId = studentWithHistory.id;
    const bulkRes = await UserService.bulkImportStudents([
      {
        name: 'Re-registered History',
        email: studentWithHistory.email,
        registerNumber: studentWithHistory.register_number,
        department: 'CSE',
        password: 'FreshBulkPassword@2026',
      },
    ]);
    assert.equal(bulkRes.importedCount, 1);
    assert.equal(bulkRes.duplicatesInDatabase, 0);
    const reRegUser = bulkRes.imported[0];
    assert.notEqual(reRegUser.id, originalDeletedId);
    assert.equal(reRegUser.email, studentWithHistory.email.toLowerCase());

    // Old soft-deleted record is preserved & archived (no longer holds active email/reg)
    const archivedOld = memoryStore.users.find((u) => u.id === originalDeletedId);
    assert.ok(archivedOld);
    assert.equal(archivedOld.is_deleted, true);
    assert.ok(archivedOld.email.endsWith('@archived.codeexam.local'));
    assert.equal(archivedOld.archived_email, studentWithHistory.email.toLowerCase());

    // Historical submitted session & submission stay tied to the old deleted ID only
    assert.ok(memoryStore.sessions.some((s) => s.id === historicalSubmittedSession.id && s.student_id === originalDeletedId));
    assert.ok(memoryStore.submissions.some((s) => s.id === historicalSubmission.id && s.student_id === originalDeletedId));

    // Re-registered student logs in with fresh password, NOT old password
    const oldPassLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: studentWithHistory.email, password: 'Student@123' }),
    });
    assert.equal(oldPassLogin.status, 401);

    const freshPassLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: studentWithHistory.email, password: 'FreshBulkPassword@2026' }),
    });
    assert.equal(freshPassLogin.status, 200);
    const freshLoginJson = await freshPassLogin.json();
    assert.equal(freshLoginJson.data.user.id, reRegUser.id);

    // Re-registered student cannot see old account's historical attempts/submissions via /api/db/all
    const reRegDbAll = await (
      await fetch(`${baseUrl}/api/db/all`, {
        headers: { Authorization: `Bearer ${freshLoginJson.data.token}` },
      })
    ).json();
    assert.ok(!reRegDbAll.data.attempts.some((a) => a.id === historicalSubmittedSession.id));
    assert.ok(!reRegDbAll.data.submissions.some((s) => s.id === historicalSubmission.id));

    // Active duplicate registration is still blocked with 409 EMAIL_ALREADY_EXISTS
    await assert.rejects(
      () =>
        UserService.createUser({
          name: 'Active Duplicate',
          email: studentWithHistory.email,
          role: 'STUDENT',
        }),
      (err) => err.errorCode === 'EMAIL_ALREADY_EXISTS' && err.statusCode === 409
    );

    // Clean up re-registered user & restore deleted tombstone for subsequent subtests
    memoryStore.users = memoryStore.users.filter((u) => u.id !== reRegUser.id);
    memoryStore.deletedUserIds.add(originalDeletedId);
  });

  await t.test('4. Faculty deletes clean student (no history) -> hard-deleted & cascaded without affecting other students', async () => {
    const delRes = await fetch(`${baseUrl}/api/users/${studentClean.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${cseToken}` },
    });
    const delJson = await delRes.json();
    assert.equal(delRes.status, 200);
    assert.equal(delJson.data.deleted, true);
    assert.equal(delJson.data.softDeleted, false);

    assert.ok(!memoryStore.users.some((u) => u.id === studentClean.id));
    assert.ok(!clsCse.studentIds.includes(studentClean.id));
    assert.ok(!memoryStore.allocations.some((a) => a.student_id === studentClean.id));
    // Unrelated ECE student stays completely untouched
    assert.ok(memoryStore.users.some((u) => u.id === studentOutsideEce.id));
    assert.ok(clsEce.studentIds.includes(studentOutsideEce.id));
  });

  await t.test('5. Stale POST /api/db/save cannot resurrect deleted user or re-add deleted IDs into classroom rosters', async () => {
    const adminToken = signUser({
      id: `admin-${runId}`,
      name: 'Admin',
      email: `admin.${runId}@drngpit.ac.in`,
      role: 'ADMIN',
    });

    // Attempt stale UPSERT resurrection on soft-deleted and hard-deleted student IDs
    const softSaveRes = await fetch(`${baseUrl}/api/db/save`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        table: 'users',
        id: studentWithHistory.id,
        data: {
          ...studentWithHistory,
          status: 'ACTIVE',
          isDeleted: false,
          is_deleted: false,
          isActive: true,
        },
      }),
    });
    const softSaveJson = await softSaveRes.json();
    assert.equal(softSaveRes.status, 200);
    assert.equal(softSaveJson.data.ignoredDeletedUser, true);

    const hardSaveRes = await fetch(`${baseUrl}/api/db/save`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        table: 'users',
        id: studentClean.id,
        data: {
          ...studentClean,
          status: 'ACTIVE',
          isDeleted: false,
        },
      }),
    });
    const hardSaveJson = await hardSaveRes.json();
    assert.equal(hardSaveRes.status, 200);
    assert.equal(hardSaveJson.data.ignoredDeletedUser, true);
    assert.ok(!memoryStore.users.some((u) => u.id === studentClean.id));

    // Attempt stale classroom UPSERT containing deleted student & faculty IDs
    const clsSaveRes = await fetch(`${baseUrl}/api/db/save`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        table: 'classes',
        id: clsCse.id,
        data: {
          ...clsCse,
          studentIds: [studentWithHistory.id, studentClean.id],
          staffIds: [facultyCse.id],
          facultyIds: [facultyCse.id],
        },
      }),
    });
    const clsSaveJson = await clsSaveRes.json();
    assert.equal(clsSaveRes.status, 200);
    assert.deepEqual(clsSaveJson.data.saved.studentIds, []);

    const dbAllAfter = await (
      await fetch(`${baseUrl}/api/db/all`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json();
    assert.ok(!dbAllAfter.data.users.some((u) => u.id === studentWithHistory.id || u.id === studentClean.id));
  });

  await t.test('6. Deleting faculty cascades removal from class staffIds/facultyIds and blocks /api/db/all & listUsers', async () => {
    const adminToken = signUser({
      id: `admin-${runId}`,
      name: 'Admin',
      email: `admin.${runId}@drngpit.ac.in`,
      role: 'ADMIN',
    });

    const delFacRes = await fetch(`${baseUrl}/api/users/${facultyCse.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delFacRes.status, 200);
    const updatedClassRecord = memoryStore.classes.find((c) => c.id === clsCse.id);
    assert.ok(updatedClassRecord);
    assert.ok(!updatedClassRecord.staffIds.includes(facultyCse.id));
    assert.ok(!updatedClassRecord.facultyIds.includes(facultyCse.id));

    const facultyList = await UserService.listUsers({ role: 'FACULTY' });
    assert.ok(!facultyList.data.some((u) => u.id === facultyCse.id));

    const dbAllJson = await (
      await fetch(`${baseUrl}/api/db/all`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).json();
    assert.ok(!dbAllJson.data.users.some((u) => u.id === facultyCse.id));
  });
});
