import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

let vite;
let CandidatesPage;
let syncStudentsToClassroom;
let isStudentAssignedToClass;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true },
    appType: 'custom',
  });
  const candidatesMod = await vite.ssrLoadModule('/src/components/faculty/CandidatesPage.tsx');
  const classUtilsMod = await vite.ssrLoadModule('/src/utils/classUtils.ts');
  CandidatesPage = candidatesMod.CandidatesPage;
  syncStudentsToClassroom = classUtilsMod.syncStudentsToClassroom;
  isStudentAssignedToClass = classUtilsMod.isStudentAssignedToClass;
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
