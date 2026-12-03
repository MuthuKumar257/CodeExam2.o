import test from 'node:test';
import assert from 'node:assert/strict';
import { UserService } from '../services/userService.js';
import { memoryStore } from '../services/supabaseService.js';

test('student statistics page through records and count unique active assignments', async () => {
  const originalUsers = memoryStore.users;
  const originalClasses = memoryStore.classes;
  const originalDeletedIds = memoryStore.deletedUserIds;
  const pageSize = 1000;
  const activeStudents = Array.from({ length: pageSize + 2 }, (_, index) => ({
    id: `stats-student-${index}`,
    name: `Student ${index}`,
    email: `stats-student-${index}@example.test`,
    role: 'STUDENT',
    department: 'Pagination Test Department',
    classIds: ['stats-class', 'stats-class'],
  }));
  const inactiveStudent = {
    id: 'stats-inactive-student',
    name: 'Inactive Student',
    email: 'stats-inactive@example.test',
    role: 'CANDIDATE',
    department: 'Pagination Test Department',
    status: 'INACTIVE',
    class_ids: ['stats-class'],
  };
  const deletedStudent = {
    id: 'stats-deleted-student',
    name: 'Deleted Student',
    email: 'stats-deleted@example.test',
    role: 'STUDENT',
    department: 'Pagination Test Department',
    classIds: ['stats-class'],
  };
  const transferredStudent = {
    id: 'stats-transferred-student',
    name: 'Transferred Student',
    email: 'stats-transferred@example.test',
    role: 'STUDENT',
    department: 'Pagination Test Department',
    classIds: ['stats-class-new'],
  };
  const duplicateId = { ...activeStudents[0], role: 'CANDIDATE', email: 'duplicate-id@example.test' };

  memoryStore.users = [
    ...originalUsers,
    ...activeStudents,
    inactiveStudent,
    deletedStudent,
    transferredStudent,
    duplicateId,
  ];
  memoryStore.classes = [
    ...originalClasses,
    {
      id: 'stats-class',
      name: 'Statistics Test Class',
      studentIds: [
        ...activeStudents.map((student) => student.id),
        activeStudents[0].id,
        inactiveStudent.id,
        deletedStudent.id,
        transferredStudent.id,
        'not-a-student',
      ],
    },
    {
      id: 'stats-class-new',
      name: 'New Class',
      studentIds: [transferredStudent.id],
    },
  ];
  memoryStore.deletedUserIds = new Set([...originalDeletedIds, deletedStudent.id]);

  try {
    const stats = await UserService.getStudentStats();
    assert.equal(stats.total, pageSize + 4);
    assert.equal(stats.active, pageSize + 3);
    assert.equal(stats.inactive, 1);
    assert.equal(stats.byDepartment['Pagination Test Department'], pageSize + 4);
    assert.equal(stats.byClass['stats-class'], pageSize + 3);
    assert.equal(stats.byClass['stats-class-new'], 1);
  } finally {
    memoryStore.users = originalUsers;
    memoryStore.classes = originalClasses;
    memoryStore.deletedUserIds = originalDeletedIds;
  }
});
