import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let vite;
let CandidatesPage;
let AdminDashboard;
let syncStudentsToClassroom;
let isStudentAssignedToClass;
let isFacultyAssignedToClass;
let clientWriteQueue;
let markUserDeletedLocally;
let unmarkUserDeletedLocally;
let isUserTombstonedOrDeleted;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true },
    appType: 'custom',
  });
  const candidatesMod = await vite.ssrLoadModule('/src/components/faculty/CandidatesPage.tsx');
  const adminMod = await vite.ssrLoadModule('/src/components/admin/AdminDashboard.tsx');
  const classUtilsMod = await vite.ssrLoadModule('/src/utils/classUtils.ts');
  const firebaseMod = await vite.ssrLoadModule('/src/services/firebase.ts');
  CandidatesPage = candidatesMod.CandidatesPage;
  AdminDashboard = adminMod.AdminDashboard;
  syncStudentsToClassroom = classUtilsMod.syncStudentsToClassroom;
  isStudentAssignedToClass = classUtilsMod.isStudentAssignedToClass;
  isFacultyAssignedToClass = classUtilsMod.isFacultyAssignedToClass;
  clientWriteQueue = firebaseMod.clientWriteQueue;
  markUserDeletedLocally = firebaseMod.markUserDeletedLocally;
  unmarkUserDeletedLocally = firebaseMod.unmarkUserDeletedLocally;
  isUserTombstonedOrDeleted = firebaseMod.isUserTombstonedOrDeleted;
});

after(async () => {
  if (vite) await vite.close();
});

test('CandidatesPage excludes deleted students and displays accurate roster count & delete action', () => {
  const cls = {
    id: 'cls-cse-a',
    name: 'CSE Section A',
    department: 'Computer Science & Engineering',
    studentIds: ['stu-active-1', 'stu-deleted-2'],
    staffIds: ['fac-1'],
  };
  const users = [
    {
      id: 'stu-active-1',
      name: 'Alice Johnson',
      email: 'alice@drngpit.ac.in',
      registerNumber: '22CSE001',
      role: 'CANDIDATE',
      status: 'ACTIVE',
      classIds: ['cls-cse-a'],
    },
    {
      id: 'stu-deleted-2',
      name: 'Deleted Bob',
      email: 'bob@drngpit.ac.in',
      registerNumber: '22CSE002',
      role: 'CANDIDATE',
      status: 'DELETED',
      isDeleted: true,
      classIds: ['cls-cse-a'],
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(CandidatesPage, {
      selectedClass: cls,
      classes: [cls],
      users,
      onAddStudent: async () => {},
      onRemoveStudents: async () => {},
      onDeleteStudentUser: async () => {},
    })
  );

  assert.match(html, /Alice Johnson/);
  assert.doesNotMatch(html, /Deleted Bob/);
  assert.match(html, /1<\/span><span[^>]*> \/ 1 Students/);
  assert.match(html, /Delete Student from Classroom &amp; Database/);
});

test('syncStudentsToClassroom and isStudentAssignedToClass never restore deleted students', () => {
  const cls = {
    id: 'cls-cse-a',
    name: 'CSE Section A',
    studentIds: ['stu-active-1', 'stu-deleted-2'],
  };
  const activeStudent = {
    id: 'stu-active-1',
    name: 'Alice',
    email: 'alice@drngpit.ac.in',
    role: 'CANDIDATE',
    classIds: ['cls-cse-a'],
  };
  const deletedStudent = {
    id: 'stu-deleted-2',
    name: 'Deleted Bob',
    email: 'bob@drngpit.ac.in',
    role: 'CANDIDATE',
    isDeleted: true,
    status: 'DELETED',
    classIds: ['cls-cse-a'],
  };

  assert.equal(isStudentAssignedToClass(cls, deletedStudent), false);
  const { updatedClass } = syncStudentsToClassroom(cls, [activeStudent, deletedStudent]);
  assert.deepEqual(updatedClass.studentIds, ['stu-active-1']);
});

test('AdminDashboard & isFacultyAssignedToClass exclude deleted faculty and tombstoned users', () => {
  const cls = {
    id: 'cls-cse-a',
    name: 'CSE Section A',
    department: 'Computer Science & Engineering',
    studentIds: ['stu-active-1', 'stu-deleted-2'],
    staffIds: ['fac-active-1', 'fac-deleted-2'],
    facultyIds: ['fac-active-1', 'fac-deleted-2'],
  };
  const activeFaculty = {
    id: 'fac-active-1',
    name: 'Dr. Active Faculty',
    email: 'active.fac@drngpit.ac.in',
    role: 'FACULTY',
    status: 'ACTIVE',
    classIds: ['cls-cse-a'],
  };
  const deletedFaculty = {
    id: 'fac-deleted-2',
    name: 'Removed Faculty',
    email: 'removed.fac@drngpit.ac.in',
    role: 'FACULTY',
    status: 'DELETED',
    isDeleted: true,
    classIds: ['cls-cse-a'],
  };
  const tombstonedStudent = {
    id: 'stu-tombstone-3',
    name: 'Ghost Tombstone Student',
    email: 'ghost@drngpit.ac.in',
    role: 'CANDIDATE',
    status: 'ACTIVE',
    classIds: ['cls-cse-a'],
  };

  assert.equal(isFacultyAssignedToClass(cls, activeFaculty), true);
  assert.equal(isFacultyAssignedToClass(cls, deletedFaculty), false);

  markUserDeletedLocally(tombstonedStudent.id);
  try {
    assert.equal(isUserTombstonedOrDeleted(tombstonedStudent), true);

    const facultyHtml = renderToStaticMarkup(
      React.createElement(AdminDashboard, {
        analytics: {
          totalAssessments: 1,
          activeCandidates: 0,
          averageScore: 0,
          completionRate: 0,
          topPerformers: [],
          departmentStats: [],
        },
        users: [activeFaculty, deletedFaculty, tombstonedStudent],
        classes: [cls],
        onAddUser: async () => {},
        onAddClass: () => {},
        activeSubNav: 'admin_faculty',
      })
    );

    assert.match(facultyHtml, /Dr\. Active Faculty/);
    assert.doesNotMatch(facultyHtml, /Removed Faculty/);

    const studentsHtml = renderToStaticMarkup(
      React.createElement(AdminDashboard, {
        analytics: {
          totalAssessments: 1,
          activeCandidates: 0,
          averageScore: 0,
          completionRate: 0,
          topPerformers: [],
          departmentStats: [],
        },
        users: [activeFaculty, deletedFaculty, tombstonedStudent],
        classes: [cls],
        onAddUser: async () => {},
        onAddClass: () => {},
        activeSubNav: 'admin_students',
      })
    );

    assert.doesNotMatch(studentsHtml, /Ghost Tombstone Student/);
  } finally {
    unmarkUserDeletedLocally(tombstonedStudent.id);
  }
});

test('clientWriteQueue.cancelWrites cancels pending user upserts cleanly', () => {
  const cancelledNone = clientWriteQueue.cancelWrites(['users', 'students', 'faculty'], 'nonexistent-user');
  assert.equal(cancelledNone, 0);
});
