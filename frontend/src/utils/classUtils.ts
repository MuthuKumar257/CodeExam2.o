import { Assessment, Classroom, User } from '../types';

export function isStudentUser(user: User | null | undefined): boolean {
  const role = String(user?.role || '').trim().toUpperCase();
  return role === 'CANDIDATE' || role === 'STUDENT';
}

export function isActiveStudentUser(user: User | null | undefined): boolean {
  if (!isStudentUser(user)) return false;
  const status = String(user?.status || '').trim().toUpperCase();
  const accountStatus = String(user?.accountStatus || (user as any)?.account_status || '').trim().toUpperCase();
  const provisioningState = String(user?.provisioningState || (user as any)?.provisioning_state || '').trim().toUpperCase();
  const inactiveStatuses = new Set(['INACTIVE', 'DISABLED', 'DELETED', 'SUSPENDED', 'ARCHIVED', 'FAILED']);
  return user?.isActive !== false &&
    (user as any)?.is_active !== false &&
    !inactiveStatuses.has(status) &&
    !inactiveStatuses.has(accountStatus) &&
    !inactiveStatuses.has(provisioningState);
}

export function isDeletedStudentUser(user: User | null | undefined): boolean {
  const status = String(user?.status || '').trim().toUpperCase();
  const accountStatus = String(user?.accountStatus || (user as any)?.account_status || '').trim().toUpperCase();
  const provisioningState = String(user?.provisioningState || (user as any)?.provisioning_state || '').trim().toUpperCase();
  return Boolean(
    (user as any)?.isDeleted === true ||
    (user as any)?.is_deleted === true ||
    (user as any)?.deletedAt ||
    (user as any)?.deleted_at ||
    status === 'DELETED' ||
    accountStatus === 'DELETED' ||
    provisioningState === 'DELETED'
  );
}

export function deduplicateStudentUsersById(users: User[] | null | undefined): User[] {
  if (!Array.isArray(users)) return [];
  const unique = new Map<string, User>();
  for (const user of users) {
    const id = String(user?.id || '').trim();
    if (user && id && isStudentUser(user) && !isDeletedStudentUser(user) && !unique.has(id)) unique.set(id, user);
  }
  return Array.from(unique.values());
}

/**
 * Deduplicate users by stable unique ID, lowercase email, and non-empty register number.
 * Merges duplicate entries so no student is ever counted twice in any dashboard.
 */
export function deduplicateUsers(users: User[] | null | undefined): User[] {
  if (!Array.isArray(users)) return [];
  const seenIds = new Set();
  const seenEmails = new Set();
  const seenRegs = new Set();
  const unique = [];

  for (const user of users) {
    if (!user) continue;
    const idKey = user.id ? String(user.id).trim().toLowerCase() : '';
    const emailKey = user.email ? String(user.email).trim().toLowerCase() : '';
    const rawReg = user.registerNumber || user.registerNo || (user as any).register_number;
    const regKey = rawReg ? String(rawReg).trim().toLowerCase() : '';

    if (idKey && seenIds.has(idKey)) continue;
    if (emailKey && seenEmails.has(emailKey)) continue;
    if (regKey && isStudentUser(user) && seenRegs.has(regKey)) continue;

    if (idKey) seenIds.add(idKey);
    if (emailKey) seenEmails.add(emailKey);
    if (regKey && isStudentUser(user)) seenRegs.add(regKey);
    unique.push(user);
  }
  return unique;
}

/**
 * Authoritative single source of truth for students eligible for an assessment.
 * Applies consistent deduplication and class/candidate scoping.
 */
export function getAssessmentEligibleStudents(
  asm: Assessment | null | undefined,
  allUsers: User[],
  allClasses: Classroom[] = []
): User[] {
  if (!asm) return [];

  const candidateUsers = deduplicateStudentUsersById(allUsers.filter(isActiveStudentUser));
  const rawAssessment = asm as Assessment & Record<string, any>;
  const classIds = [
    rawAssessment.classId,
    ...(rawAssessment.class_id ? [rawAssessment.class_id] : []),
    ...(rawAssessment.assignedClassIds || []),
    ...(rawAssessment.class_ids || []),
  ].filter(Boolean).map(String);

  const explicitCandidateIds = [
    ...(rawAssessment.candidateIds || []),
    ...(rawAssessment.candidate_ids || []),
    ...(rawAssessment.data?.candidateIds || []),
    ...(rawAssessment.data?.candidate_ids || []),
  ].filter(Boolean).map(String);
  const scopedClassIds = classIds.filter((id) => !['ALL', 'UNIVERSAL'].includes(id.trim().toUpperCase()));

  // 1. If explicit candidate IDs are provided, filter directly
  if (explicitCandidateIds.length > 0) {
    const candidateIdSet = new Set(explicitCandidateIds.map((id) => id.trim().toLowerCase()));
    return candidateUsers.filter(
      (u) =>
        candidateIdSet.has(String(u.id).trim().toLowerCase()) ||
        (u.email && candidateIdSet.has(u.email.trim().toLowerCase())) ||
        (u.registerNumber && candidateIdSet.has(u.registerNumber.trim().toLowerCase()))
    );
  }

  // 2. If assigned to specific classes, include all students belonging to those classes
  if (scopedClassIds.length > 0) {
    const relevantClasses = allClasses.filter((c) => scopedClassIds.includes(String(c.id)));
    const matchedStudents = new Map();

    for (const cls of relevantClasses) {
      for (const stu of candidateUsers) {
        if (isStudentAssignedToClass(cls, stu)) {
          matchedStudents.set(stu.id, stu);
        }
      }
    }
    return Array.from(matchedStudents.values());
  }

  // 3. Otherwise (General / ALL), all active candidate students are eligible
  return candidateUsers;
}

export function getAssessmentEligibleStudentCount(
  asm: Assessment | null | undefined,
  allUsers: User[],
  allClasses: Classroom[] = []
): number {
  return getAssessmentEligibleStudents(asm, allUsers, allClasses).length;
}

export function isStudentAssignedToClass(cls: Classroom, stu: User): boolean {
  if (!cls || !stu || isDeletedStudentUser(stu)) return false;
  const cStudentIds = [
    ...(cls.studentIds || []),
    ...((cls as any).student_ids || []),
    ...((cls as any).data?.studentIds || []),
    ...((cls as any).data?.student_ids || []),
  ].map((id) => String(id).trim().toLowerCase());

  const sClassIds = [
    ...(stu.classIds || []),
    ...((stu as any).class_ids || []),
    ...((stu as any).data?.classIds || []),
    ...((stu as any).data?.class_ids || []),
  ].map((id) => String(id).trim().toLowerCase());
  const hasStudentClassAssignments = [
    stu.classIds,
    (stu as any).class_ids,
    (stu as any).data?.classIds,
    (stu as any).data?.class_ids,
  ].some(Array.isArray);

  const clsIdLower = String(cls.id || '').trim().toLowerCase();
  const clsNameLower = String(cls.name || (cls as any).className || '').trim().toLowerCase();

  // 1. Direct Class ID or Class Name in Student's classIds
  if (sClassIds.includes(clsIdLower) || (clsNameLower && sClassIds.includes(clsNameLower))) return true;

  if (hasStudentClassAssignments) return false;

  // 2. Direct Student ID / UID / RegNo / Email / Name in Classroom's studentIds
  if (stu.id && cStudentIds.includes(String(stu.id).trim().toLowerCase())) return true;
  if (stu.uid && cStudentIds.includes(String(stu.uid).trim().toLowerCase())) return true;
  if (stu.registerNumber && cStudentIds.includes(String(stu.registerNumber).trim().toLowerCase())) return true;
  if (stu.registerNo && cStudentIds.includes(String(stu.registerNo).trim().toLowerCase())) return true;
  if ((stu as any).register_number && cStudentIds.includes(String((stu as any).register_number).trim().toLowerCase())) return true;
  if (stu.email && cStudentIds.includes(String(stu.email).trim().toLowerCase())) return true;

  // 3. Match by student className or classroom property if stored on user
  const stuClassName = String((stu as any).className || (stu as any).classroom || (stu as any).class || '').trim().toLowerCase();
  if (stuClassName && (stuClassName === clsIdLower || stuClassName === clsNameLower)) return true;

  return false;
}

export function isFacultyAssignedToClass(cls: Classroom, fac: User): boolean {
  if (!cls || !fac || isDeletedStudentUser(fac)) return false;
  const cStaffIds = [
    ...(cls.staffIds || []),
    ...((cls as any).staff_ids || []),
    ...((cls as any).data?.staffIds || []),
    ...((cls as any).data?.staff_ids || []),
  ].map((id) => String(id).trim().toLowerCase());
  const cFacultyIds = [
    ...(cls.facultyIds || []),
    ...((cls as any).faculty_ids || []),
    ...((cls as any).data?.facultyIds || []),
    ...((cls as any).data?.faculty_ids || []),
  ].map((id) => String(id).trim().toLowerCase());
  const allStaffIds = [...cStaffIds, ...cFacultyIds];
  const fClassIds = [
    ...(fac.classIds || []),
    ...((fac as any).class_ids || []),
    ...((fac as any).data?.classIds || []),
    ...((fac as any).data?.class_ids || []),
  ].map((id) => String(id).trim().toLowerCase());
  const clsIdLower = String(cls.id || '').trim().toLowerCase();
  const clsNameLower = String(cls.name || (cls as any).className || '').trim().toLowerCase();

  if (fac.id && allStaffIds.includes(String(fac.id).trim().toLowerCase())) return true;
  if (fac.uid && allStaffIds.includes(String(fac.uid).trim().toLowerCase())) return true;
  if (fac.email && allStaffIds.includes(String(fac.email).trim().toLowerCase())) return true;
  if (fClassIds.includes(clsIdLower) || (clsNameLower && fClassIds.includes(clsNameLower))) return true;

  return false;
}

export function syncStudentsToClassroom(cls: Classroom, allUsers: User[]): { updatedClass: Classroom; updatedUsers: User[] } {
  if (!cls) return { updatedClass: cls, updatedUsers: [] };

  const deletedIds = new Set(
    allUsers
      .filter(isDeletedStudentUser)
      .map((u) => String(u.id || '').trim())
      .filter(Boolean)
  );

  const matchedStudents = allUsers.filter(
    (u) => isStudentUser(u) && !isDeletedStudentUser(u) && isStudentAssignedToClass(cls, u)
  );

  const matchedIds = matchedStudents.map((s) => s.id);
  const existingIds = (cls.studentIds || [])
    .map((id) => String(id).trim())
    .filter((id) => Boolean(id) && !deletedIds.has(id));

  // Deduplicate merged IDs
  const combinedIds = Array.from(new Set([...existingIds, ...matchedIds]));

  const updatedClass: Classroom = {
    ...cls,
    studentIds: combinedIds,
    updatedAt: new Date().toISOString(),
  };

  const updatedUsers: User[] = [];
  for (const stu of matchedStudents) {
    const currentClassIds = (stu.classIds || []).map((id) => String(id).trim());
    if (!currentClassIds.includes(cls.id)) {
      updatedUsers.push({
        ...stu,
        classIds: [cls.id],
        updatedAt: new Date().toISOString(),
      });
    }
  }

  return { updatedClass, updatedUsers };
}
