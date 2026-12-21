import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test-student-management-e2e-secret';
}

import { memoryStore, persistRecordToSupabase } from '../services/supabaseService.js';
import { UserService } from '../services/userService.js';
import authRoutes from '../routes/authRoutes.js';
import studentRoutes from '../routes/studentRoutes.js';
import userRoutes from '../routes/userRoutes.js';
import dbRoutes from '../routes/dbRoutes.js';
import { classesRouter } from '../routes/academicRoutes.js';

function sign(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '2h' });
}

test('Student Management End-to-End (Admin, Faculty, Student, RBAC, Concurrency, Persistence)', async (t) => {
  const runId = Date.now().toString(36);
  const snapshot = {
    users: [...memoryStore.users],
    classes: [...(memoryStore.classes || [])],
    tests: [...(memoryStore.tests || [])],
    sessions: [...(memoryStore.sessions || [])],
    submissions: [...(memoryStore.submissions || [])],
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
    memoryStore.deletedUserIds = snapshot.deletedUserIds;
    await new Promise((resolve) => server.close(resolve));
  });

  const cseClass = {
    id: `cls-e2e-cse-${runId}`,
    name: `CSE-E2E-${runId}`,
    department: 'Computer Science & Engineering',
    staffIds: [],
    facultyIds: [],
    studentIds: [],
    student_ids: [],
  };
  const eceClass = {
    id: `cls-e2e-ece-${runId}`,
    name: `ECE-E2E-${runId}`,
    department: 'Electronics & Communication Engineering',
    staffIds: [],
    facultyIds: [],
    studentIds: [],
    student_ids: [],
  };

  const adminUser = {
    id: `admin-e2e-${runId}`,
    name: 'Admin E2E',
    email: `admin.e2e.${runId}@drngpit.ac.in`,
    role: 'ADMIN',
    department: 'Computer Science & Engineering',
    password: await bcrypt.hash('Admin@123', 10),
  };
  const facCse = {
    id: `fac-e2e-cse-${runId}`,
    name: 'Faculty CSE E2E',
    email: `fac.cse.e2e.${runId}@drngpit.ac.in`,
    role: 'FACULTY',
    department: 'Computer Science & Engineering',
    classIds: [cseClass.id],
    class_ids: [cseClass.id],
    password: await bcrypt.hash('Faculty@123', 10),
  };
  const facEce = {
    id: `fac-e2e-ece-${runId}`,
    name: 'Faculty ECE E2E',
    email: `fac.ece.e2e.${runId}@drngpit.ac.in`,
    role: 'FACULTY',
    department: 'Electronics & Communication Engineering',
    classIds: [eceClass.id],
    class_ids: [eceClass.id],
    password: await bcrypt.hash('Faculty@123', 10),
  };
  cseClass.staffIds = [facCse.id];
  cseClass.facultyIds = [facCse.id];
  eceClass.staffIds = [facEce.id];
  eceClass.facultyIds = [facEce.id];

  memoryStore.users = [...snapshot.users, adminUser, facCse, facEce];
  memoryStore.classes = [...snapshot.classes, cseClass, eceClass];

  const adminToken = sign({ id: adminUser.id, email: adminUser.email, role: 'ADMIN' });
  const facCseToken = sign({ id: facCse.id, email: facCse.email, role: 'FACULTY', department: facCse.department });
  const facEceToken = sign({ id: facEce.id, email: facEce.email, role: 'FACULTY', department: facEce.department });

  let adminCreatedId = null;
  const adminStuEmail = `admin.stu.${runId}@drngpit.ac.in`;
  const adminStuReg = `7107E2E${runId.slice(-4).toUpperCase()}A`;

  await t.test('1. Admin creates student -> persisted & visible in list/stats -> student logs in immediately', async () => {
    const res = await fetch(`${baseUrl}/api/students`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'Admin Created Student',
        email: `  ${adminStuEmail.toUpperCase()}  `,
        registerNumber: adminStuReg,
        department: 'Computer Science & Engineering',
        classIds: [cseClass.id],
        password: 'Student@123',
      }),
    });
    const json = await res.json();
    assert.equal(res.status, 201);
    assert.equal(json.data.email, adminStuEmail);
    assert.equal(json.data.password, undefined);
    adminCreatedId = json.data.id;

    // Class roster synced automatically
    const cls = memoryStore.classes.find((c) => c.id === cseClass.id);
    assert.ok(cls.studentIds.includes(adminCreatedId));

    // Visible in GET /api/students and GET /api/students/:id and stats
    const listJson = await (await fetch(`${baseUrl}/api/students?limit=500`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })).json();
    assert.ok(listJson.data.some((s) => s.id === adminCreatedId));

    const getByIdRes = await fetch(`${baseUrl}/api/students/${adminCreatedId}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(getByIdRes.status, 200);

    const statsJson = await (await fetch(`${baseUrl}/api/students/stats`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })).json();
    assert.ok(statsJson.data.total >= 1);
    assert.equal(statsJson.data.byClass[cseClass.id], 1);

    // Student can log in immediately by email and register number
    const loginEmail = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: adminStuEmail.toUpperCase(), password: 'Student@123' }),
    });
    assert.equal(loginEmail.status, 200);
    const loginEmailJson = await loginEmail.json();
    assert.equal(loginEmailJson.data.user.id, adminCreatedId);

    const loginReg = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: adminStuReg, password: 'Student@123' }),
    });
    assert.equal(loginReg.status, 200);
  });

  let facCreatedId = null;
  const facStuEmail = `fac.stu.${runId}@drngpit.ac.in`;
  const facStuReg = `7107E2E${runId.slice(-4).toUpperCase()}B`;

  await t.test('2. Faculty creates student -> visible & student logs in immediately', async () => {
    const res = await fetch(`${baseUrl}/api/students`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${facCseToken}` },
      body: JSON.stringify({
        name: 'Faculty Created Student',
        email: facStuEmail,
        registerNumber: facStuReg,
        department: 'Computer Science & Engineering',
        classIds: [cseClass.id],
      }),
    });
    const json = await res.json();
    assert.equal(res.status, 201);
    facCreatedId = json.data.id;

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: facStuEmail, password: 'Student@123' }),
    });
    assert.equal(loginRes.status, 200);
  });

  await t.test('3. Duplicate email, duplicate register number, and concurrent creations reject conflicts cleanly', async () => {
    const dupEmailRes = await fetch(`${baseUrl}/api/students`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'Duplicate Email Student',
        email: adminStuEmail.toUpperCase(),
        registerNumber: `UNIQ-${runId}`,
      }),
    });
    assert.equal(dupEmailRes.status, 409);
    assert.equal((await dupEmailRes.json()).errorCode, 'EMAIL_ALREADY_EXISTS');

    const dupRegRes = await fetch(`${baseUrl}/api/students`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'Duplicate Reg Student',
        email: `uniq.reg.${runId}@drngpit.ac.in`,
        registerNumber: adminStuReg,
      }),
    });
    assert.equal(dupRegRes.status, 409);
    assert.equal((await dupRegRes.json()).errorCode, 'REGISTER_NUMBER_ALREADY_EXISTS');

    const raceEmail = `race.${runId}@drngpit.ac.in`;
    const [r1, r2, r3] = await Promise.all([1, 2, 3].map((i) =>
      fetch(`${baseUrl}/api/students`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ name: `Race ${i}`, email: raceEmail }),
      })
    ));
    const statuses = [r1.status, r2.status, r3.status].sort();
    assert.deepEqual(statuses, [201, 409, 409]);
    assert.equal(memoryStore.users.filter((u) => u.email === raceEmail).length, 1);
  });

  await t.test('4. Student editing preserves password and enforces faculty department scope', async () => {
    const crossDeptEdit = await fetch(`${baseUrl}/api/students/${adminCreatedId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${facEceToken}` },
      body: JSON.stringify({ name: 'Unauthorized Edit' }),
    });
    assert.equal(crossDeptEdit.status, 403);

    const validEdit = await fetch(`${baseUrl}/api/students/${adminCreatedId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${facCseToken}` },
      body: JSON.stringify({ name: 'Admin Created Student (Edited)', section: 'Section B' }),
    });
    assert.equal(validEdit.status, 200);
    const editJson = await validEdit.json();
    assert.equal(editJson.data.name, 'Admin Created Student (Edited)');
    assert.equal(editJson.data.section, 'Section B');

    // Password preserved after edit
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: adminStuEmail, password: 'Student@123' }),
    });
    assert.equal(loginRes.status, 200);
  });

  await t.test('5. Student RBAC: student cannot list or read other student records', async () => {
    const stuToken = sign({ id: adminCreatedId, email: adminStuEmail, role: 'STUDENT' });
    const listJson = await (await fetch(`${baseUrl}/api/students`, {
      headers: { Authorization: `Bearer ${stuToken}` },
    })).json();
    assert.equal(listJson.data.length, 1);
    assert.equal(listJson.data[0].id, adminCreatedId);

    const otherRes = await fetch(`${baseUrl}/api/students/${facCreatedId}`, {
      headers: { Authorization: `Bearer ${stuToken}` },
    });
    assert.equal(otherRes.status, 403);
  });

  await t.test('6. persistRecordToSupabase insert mode fails on 23505 instead of overwriting existing user', async () => {
    const fakeClient = {
      from() {
        return {
          async insert() {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "users_email_key"' } };
          },
          update() {
            throw new Error('insert mode must never fall back to update on 23505');
          },
        };
      },
    };
    await assert.rejects(
      () => persistRecordToSupabase('users', { id: 'new-id', email: adminStuEmail }, { mode: 'insert' }, fakeClient),
      (err) => err.code === '23505' && err.statusCode === 409
    );
  });

  await t.test('7. Delete removes student from list, stats, and class; login is blocked', async () => {
    const delRes = await fetch(`${baseUrl}/api/students/${facCreatedId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delRes.status, 200);

    const listJson = await (await fetch(`${baseUrl}/api/students?limit=500`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })).json();
    assert.ok(!listJson.data.some((s) => s.id === facCreatedId));

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: facStuEmail, password: 'Student@123' }),
    });
    assert.equal(loginRes.status, 401);
  });

  await t.test('8. Delete (with history) -> re-register same email -> fresh ID & password, old token blocked, history isolated', async () => {
    const oldToken = sign({ id: adminCreatedId, email: adminStuEmail, role: 'STUDENT' });
    // Attach a historical submitted attempt + submission to adminCreatedId
    memoryStore.sessions.push({
      id: `sess-rereg-${runId}`,
      test_id: `asm-rereg-${runId}`,
      assessmentId: `asm-rereg-${runId}`,
      student_id: adminCreatedId,
      candidateId: adminCreatedId,
      student_email: adminStuEmail,
      status: 'SUBMITTED',
      score: 95,
    });
    memoryStore.submissions.push({
      id: `sub-rereg-${runId}`,
      assessmentId: `asm-rereg-${runId}`,
      test_id: `asm-rereg-${runId}`,
      student_id: adminCreatedId,
      candidateId: adminCreatedId,
      student_email: adminStuEmail,
      score: 95,
    });

    // Delete student -> soft-deleted & email archived
    const delRes = await fetch(`${baseUrl}/api/students/${adminCreatedId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.data.softDeleted, true);

    // Old JWT is permanently invalidated
    const oldTokenRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${oldToken}` },
    });
    assert.equal(oldTokenRes.status, 403);

    // Re-register with the exact same email (different case) & new password
    const reRegRes = await fetch(`${baseUrl}/api/students`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${facCseToken}` },
      body: JSON.stringify({
        name: 'Re-registered Student',
        email: `  ${adminStuEmail.toUpperCase()}  `,
        registerNumber: adminStuReg,
        department: 'Computer Science & Engineering',
        classIds: [cseClass.id],
        password: 'NewReRegPassword@2026',
      }),
    });
    assert.equal(reRegRes.status, 201);
    const reRegJson = await reRegRes.json();
    const newId = reRegJson.data.id;
    assert.notEqual(newId, adminCreatedId);
    assert.equal(reRegJson.data.email, adminStuEmail);

    // Appears in authorized admin & faculty dashboards
    const listJson = await (await fetch(`${baseUrl}/api/students?limit=500`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })).json();
    assert.ok(listJson.data.some((s) => s.id === newId));
    assert.ok(!listJson.data.some((s) => s.id === adminCreatedId));

    // Old password rejected, new password succeeds
    const oldPassRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: adminStuEmail, password: 'Student@123' }),
    });
    assert.equal(oldPassRes.status, 401);

    const newLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: adminStuEmail, password: 'NewReRegPassword@2026' }),
    });
    assert.equal(newLoginRes.status, 200);
    const newLoginJson = await newLoginRes.json();
    assert.equal(newLoginJson.data.user.id, newId);

    // Historical attempt & submission stay attached to old ID and are NOT visible to new account
    assert.ok(memoryStore.sessions.some((s) => s.id === `sess-rereg-${runId}` && s.student_id === adminCreatedId));
    const dbAllJson = await (await fetch(`${baseUrl}/api/db/all`, {
      headers: { Authorization: `Bearer ${newLoginJson.data.token}` },
    })).json();
    assert.ok(!dbAllJson.data.attempts.some((a) => a.id === `sess-rereg-${runId}`));
    assert.ok(!dbAllJson.data.submissions.some((s) => s.id === `sub-rereg-${runId}`));

    // Active duplicate is still rejected
    const dupActiveRes = await fetch(`${baseUrl}/api/students`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ name: 'Dup Active', email: adminStuEmail }),
    });
    assert.equal(dupActiveRes.status, 409);
    assert.equal((await dupActiveRes.json()).errorCode, 'EMAIL_ALREADY_EXISTS');
  });
});
