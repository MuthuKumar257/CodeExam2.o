import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'http';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test-auth-persistence-secret';
}

import { memoryStore, unpackSupabaseRow } from '../services/supabaseService.js';
import { UserService } from '../services/userService.js';
import authRoutes from '../routes/authRoutes.js';
import userRoutes from '../routes/userRoutes.js';
import dbRoutes from '../routes/dbRoutes.js';

function signUser(user) {
  return jwt.sign(user, process.env.JWT_SECRET, { expiresIn: '2h' });
}

test('Auth & User Persistence — Schema Packing, Unpacking, Login, Password Reset & Partial Saves', async (t) => {
  const runId = Date.now().toString(36);
  const snapshotUsers = [...memoryStore.users];

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/db', dbRoutes);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    memoryStore.users = snapshotUsers;
    await new Promise((resolve) => server.close(resolve));
  });

  const adminToken = signUser({
    id: `usr-admin-${runId}`,
    email: `admin.${runId}@drngpit.ac.in`,
    role: 'ADMIN',
  });

  await t.test('authentication lookup checks profiles when users has no matching row', async () => {
    const profileEmail = `profile.${runId}@drngpit.ac.in`;
    const queriedTables = [];
    const fakeClient = {
      from(table) {
        queriedTables.push(table);
        return {
          select() { return this; },
          ilike() { return this; },
          limit() { return this; },
          async maybeSingle() {
            if (table === 'users') return { data: null, error: null };
            return {
              data: {
                id: `usr-profile-${runId}`,
                email: profileEmail.toUpperCase(),
                role: 'STUDENT',
                password: '$2a$10$profile-hash',
              },
              error: null,
            };
          },
        };
      },
    };

    const found = await UserService.findUserInSupabase('email', profileEmail, {
      ilike: true,
      fresh: true,
      client: fakeClient,
    });
    assert.deepEqual(queriedTables, ['users', 'profiles']);
    assert.equal(found.email, profileEmail);
    assert.equal(found.role, 'STUDENT');
  });

  const registeredStudentEmail = `new-student.${runId}@drngpit.ac.in`;
  let registeredStudentId = null;
  await t.test('new student can log in with normalized email and concurrent sessions', async () => {
    const registerRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Registered Student',
        email: registeredStudentEmail,
        password: 'StudentPass@2026',
        role: 'STUDENT',
      }),
    });
    const registerJson = await registerRes.json();
    assert.equal(registerRes.status, 201);
    assert.equal(registerJson.data.user.email, registeredStudentEmail.toLowerCase());
    registeredStudentId = registerJson.data.user.id;

    const login = () => fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        identifier: `  ${registeredStudentEmail.toUpperCase()}  `,
        password: 'StudentPass@2026',
      }),
    });
    const [firstRes, secondRes] = await Promise.all([login(), login()]);
    const firstJson = await firstRes.json();
    const secondJson = await secondRes.json();
    assert.equal(firstRes.status, 200);
    assert.equal(secondRes.status, 200);
    assert.equal(firstJson.data.user.id, registeredStudentId);
    assert.ok(jwt.verify(firstJson.data.token, process.env.JWT_SECRET));

    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${firstJson.data.token}` },
    });
    const meJson = await meRes.json();
    assert.equal(meRes.status, 200);
    assert.equal(meJson.data.id, registeredStudentId);

    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${firstJson.data.token}` },
    });
    assert.equal(logoutRes.status, 200);
    const reloginRes = await login();
    assert.equal(reloginRes.status, 200);

    const invalidRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: registeredStudentEmail, password: 'WrongPassword!' }),
    });
    const invalidJson = await invalidRes.json();
    assert.equal(invalidRes.status, 401);
    assert.equal(invalidJson.errorCode, 'INVALID_CREDENTIALS');

    const duplicateRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Duplicate Student',
        email: registeredStudentEmail.toUpperCase(),
        password: 'AnotherPass@2026',
        role: 'STUDENT',
      }),
    });
    assert.equal(duplicateRes.status, 409);
  });

  await t.test('disabled student account is rejected without changing its credentials', async () => {
    const student = memoryStore.users.find((candidate) => candidate.id === registeredStudentId);
    assert.ok(student);
    student.status = 'SUSPENDED';

    const disabledRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: registeredStudentEmail, password: 'StudentPass@2026' }),
    });
    const disabledJson = await disabledRes.json();
    assert.equal(disabledRes.status, 403);
    assert.equal(disabledJson.errorCode, 'ACCOUNT_DISABLED');

    student.status = 'ACTIVE';
  });

  await t.test('public registration cannot grant privileged roles and provisioned admin can log in', async () => {
    const missingPassword = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Student Without Password',
        email: `no-password.${runId}@drngpit.ac.in`,
        role: 'STUDENT',
      }),
    });
    assert.equal(missingPassword.status, 400);

    for (const role of ['ADMIN', 'FACULTY']) {
      const response = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Unauthorized Privileged User',
          email: `unauthorized-${role.toLowerCase()}.${runId}@drngpit.ac.in`,
          password: 'PrivilegedPass@2026',
          role,
        }),
      });
      assert.equal(response.status, 403);
    }

    const adminEmail = `authorized-admin.${runId}@drngpit.ac.in`;
    const admin = await UserService.createUser({
      name: 'Authorized Admin',
      email: adminEmail,
      password: 'AdminPass@2026',
      role: 'ADMIN',
    });
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: 'AdminPass@2026' }),
    });
    const adminJson = await adminLogin.json();
    assert.equal(adminLogin.status, 200);
    assert.equal(adminJson.data.user.id, admin.id);
    assert.equal(adminJson.data.user.role, 'ADMIN');
  });

  await t.test('buildUserSupabaseRow maps only relational schema columns and never leaks passwords into data JSONB', async () => {
    const hash = await bcrypt.hash('Faculty@123', 10);
    const row = UserService.buildUserSupabaseRow({
      id: `usr-fac-${runId}`,
      auth_user_id: '11111111-1111-4111-8111-111111111111',
      name: 'Dr. Kavitha',
      email: `Kavitha.${runId}@drngpit.ac.in`,
      email_normalized: `kavitha.${runId}@drngpit.ac.in`,
      password: hash,
      rawPassword: 'Faculty@123',
      role: 'FACULTY',
      registerNumber: 'FAC001',
      registerNo: 'FAC001',
      employeeId: 'EMP-99',
      department: 'CSE',
      classIds: ['cls-1'],
    });

    const allowedCols = new Set([
      'id',
      'auth_user_id',
      'name',
      'email',
      'role',
      'register_number',
      'department',
      'institution_id',
      'avatar',
      'password',
      'class_ids',
      'is_deleted',
      'is_active',
      'status',
      'deleted_at',
      'deleted_by',
      'data',
      'created_at',
      'updated_at',
    ]);
    for (const key of Object.keys(row)) {
      assert.ok(allowedCols.has(key), `Unexpected Supabase column key "${key}" on users row`);
    }
    assert.equal(row.password, hash);
    assert.equal(row.register_number, 'FAC001');
    assert.equal(row.data.employeeId, 'EMP-99');
    assert.equal(row.data.password, undefined);
    assert.equal(row.data.rawPassword, undefined);
    assert.equal(row.data.tempPassword, undefined);

    const unpacked = unpackSupabaseRow(row);
    assert.equal(unpacked.password, hash, 'unpackSupabaseRow must preserve top-level bcrypt hash');
    assert.equal(unpacked.auth_user_id, '11111111-1111-4111-8111-111111111111');
    assert.equal(unpacked.employeeId, 'EMP-99');
  });

  const facultyEmail = `faculty.${runId}@drngpit.ac.in`;
  let createdFacultyId = null;

  await t.test('POST /api/users creates faculty with hashed password and login succeeds', async () => {
    const createRes = await fetch(`${baseUrl}/api/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        name: 'Prof. Kumar',
        email: facultyEmail,
        role: 'FACULTY',
        department: 'CSE',
        employeeId: `EMP-${runId}`,
        password: 'Faculty@123',
      }),
    });
    const createJson = await createRes.json();
    assert.equal(createRes.status, 201);
    assert.equal(createJson.success, true);
    createdFacultyId = createJson.data.id;
    assert.equal(createJson.data.password, undefined);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: facultyEmail, password: 'Faculty@123' }),
    });
    const loginJson = await loginRes.json();
    assert.equal(loginRes.status, 200);
    assert.equal(loginJson.success, true);
    assert.ok(loginJson.data.token);
    assert.equal(loginJson.data.user.id, createdFacultyId);

    const badLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: facultyEmail, password: 'WrongPassword!' }),
    });
    assert.equal(badLoginRes.status, 401);
  });

  await t.test('POST /api/db/save on users preserves existing bcrypt password hash', async () => {
    const saveRes = await fetch(`${baseUrl}/api/db/save`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        table: 'users',
        id: createdFacultyId,
        data: {
          id: createdFacultyId,
          name: 'Prof. Kumar (Updated)',
          email: facultyEmail,
          role: 'FACULTY',
          classIds: ['cls-cse-a'],
        },
      }),
    });
    assert.equal(saveRes.status, 200);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: facultyEmail, password: 'Faculty@123' }),
    });
    const loginJson = await loginRes.json();
    assert.equal(loginRes.status, 200);
    assert.equal(loginJson.data.user.name, 'Prof. Kumar (Updated)');
  });

  const bulkReg = `22CSE${runId.slice(-4).toUpperCase()}`;
  const bulkEmail = `student.${runId}@drngpit.ac.in`;
  let bulkStudentId = null;

  await t.test('bulkImportStudents provisions default hashed password and supports registerNumber login + reset', async () => {
    const bulkResult = await UserService.bulkImportStudents([
      {
        name: 'Student One',
        email: bulkEmail,
        registerNumber: bulkReg,
        department: 'CSE',
      },
    ]);
    assert.equal(bulkResult.importedCount, 1);
    bulkStudentId = bulkResult.imported[0].id;

    // Login via register number with default password
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: bulkReg, password: 'Student@123' }),
    });
    const loginJson = await loginRes.json();
    assert.equal(loginRes.status, 200);
    assert.equal(loginJson.data.user.id, bulkStudentId);

    // Update password as that student
    const studentToken = loginJson.data.token;
    const updRes = await fetch(`${baseUrl}/api/users/${bulkStudentId}/update-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`,
      },
      body: JSON.stringify({ newPassword: 'CustomPass@2026' }),
    });
    assert.equal(updRes.status, 200);

    const loginNewRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: bulkEmail, password: 'CustomPass@2026' }),
    });
    assert.equal(loginNewRes.status, 200);

    // Reset password back as admin
    const resetRes = await fetch(`${baseUrl}/api/users/${bulkStudentId}/reset-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ password: 'Student@123' }),
    });
    assert.equal(resetRes.status, 200);

    const loginResetRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: bulkReg, password: 'Student@123' }),
    });
    assert.equal(loginResetRes.status, 200);
  });
});
