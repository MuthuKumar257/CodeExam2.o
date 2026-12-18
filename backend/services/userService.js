import bcrypt from 'bcryptjs';
import {
  memoryStore,
  supabase,
  isSupabaseConfigured,
  savePersistentStore,
  persistRecordToSupabase,
  unpackSupabaseRow,
} from './supabaseService.js';
import { logger } from '../utils/logger.js';

// Concurrency lock to prevent race conditions during simultaneous user creation
const inFlightRegistrations = new Set();

export class UserService {
  static normalizeEmail(email) {
    if (!email || typeof email !== 'string') return '';
    return email.trim().toLowerCase();
  }

  static normalizeRegisterNumber(val) {
    if (val === undefined || val === null) return '';
    return String(val).trim();
  }

  static isStudentRecord(user) {
    return ['STUDENT', 'CANDIDATE'].includes(String(user?.role || '').trim().toUpperCase());
  }

  static isDeletedStudent(user) {
    return Boolean(
      memoryStore.deletedUserIds?.has(user?.id) ||
      memoryStore.deletedUserIds?.has(String(user?.id || '').trim()) ||
      user?.isDeleted === true ||
      user?.is_deleted === true ||
      user?.deletedAt ||
      user?.deleted_at ||
      String(user?.status || '').toUpperCase() === 'DELETED' ||
      String(user?.accountStatus || user?.account_status || '').toUpperCase() === 'DELETED' ||
      String(user?.provisioningState || user?.provisioning_state || '').toUpperCase() === 'DELETED'
    );
  }

  static isActiveStudent(user) {
    const status = String(user?.status || '').trim().toUpperCase();
    const accountStatus = String(user?.accountStatus || user?.account_status || '').trim().toUpperCase();
    const provisioningState = String(user?.provisioningState || user?.provisioning_state || '').trim().toUpperCase();
    const inactiveStatuses = new Set(['INACTIVE', 'DISABLED', 'DELETED', 'SUSPENDED', 'ARCHIVED', 'FAILED']);
    return user?.isActive !== false &&
      user?.is_active !== false &&
      !inactiveStatuses.has(status) &&
      !inactiveStatuses.has(accountStatus) &&
      !inactiveStatuses.has(provisioningState);
  }

  static buildUserSupabaseRow(user = {}) {
    const normalizedEmail = this.normalizeEmail(user.email || user.email_normalized);
    const rawReg = user.register_number ?? user.registerNumber ?? user.registerNo ?? user.rollNumber;
    const regStr = this.normalizeRegisterNumber(rawReg);
    const classIds = Array.isArray(user.class_ids || user.classIds)
      ? Array.from(new Set((user.class_ids || user.classIds).map(String)))
      : [];

    const {
      password: rawPasswordValue,
      rawPassword: _ignoreRawPass,
      tempPassword: _ignoreTempPass,
      data: _nestedData,
      ...rest
    } = user || {};

    const cleanData = {
      ...(_nestedData && typeof _nestedData === 'object' ? _nestedData : {}),
      ...rest,
      ...(normalizedEmail ? { email: normalizedEmail, email_normalized: normalizedEmail } : {}),
      register_number: regStr,
      registerNumber: regStr,
      registerNo: regStr,
      class_ids: classIds,
      classIds,
    };
    delete cleanData.password;
    delete cleanData.rawPassword;
    delete cleanData.tempPassword;

    const hashedPassword =
      typeof rawPasswordValue === 'string' && rawPasswordValue.startsWith('$2')
        ? rawPasswordValue
        : undefined;

    const authUid = user.auth_user_id || user.authUserId || null;
    const isDeleted = this.isDeletedStudent(user);
    const isActive = !isDeleted && user.is_active !== false && user.isActive !== false;
    const status = String(user.status || (isDeleted ? 'DELETED' : 'ACTIVE')).toUpperCase();
    const deletedAt = user.deleted_at || user.deletedAt || (isDeleted ? new Date().toISOString() : null);
    const deletedBy = user.deleted_by || user.deletedBy || null;

    cleanData.isDeleted = isDeleted;
    cleanData.is_deleted = isDeleted;
    cleanData.isActive = isActive;
    cleanData.is_active = isActive;
    cleanData.status = status;
    if (deletedAt) {
      cleanData.deletedAt = deletedAt;
      cleanData.deleted_at = deletedAt;
    }
    if (deletedBy) {
      cleanData.deletedBy = deletedBy;
      cleanData.deleted_by = deletedBy;
    }

    return {
      id: user.id,
      ...(authUid ? { auth_user_id: authUid } : { auth_user_id: null }),
      name: (user.name || '').trim(),
      email: normalizedEmail || (user.email || '').trim().toLowerCase(),
      role: String(user.role || 'STUDENT').toUpperCase(),
      register_number: regStr || null,
      department: user.department || 'Computer Science & Engineering',
      institution_id: user.institution_id || user.institutionId || 'inst-01',
      avatar: user.avatar || null,
      password: hashedPassword || null,
      class_ids: classIds,
      is_deleted: isDeleted,
      is_active: isActive,
      status,
      deleted_at: deletedAt,
      deleted_by: deletedBy,
      data: cleanData,
      created_at: user.created_at || user.createdAt || new Date().toISOString(),
      updated_at: user.updated_at || user.updatedAt || new Date().toISOString(),
    };
  }

  static normalizeDepartmentName(dept) {
    if (!dept || typeof dept !== 'string') return '';
    const cleaned = dept
      .trim()
      .toLowerCase()
      .replace(/&/g, ' and ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const aliases = new Map([
      ['cse', 'computer science and engineering'],
      ['cs', 'computer science and engineering'],
      ['computer science', 'computer science and engineering'],
      ['ece', 'electronics and communication engineering'],
      ['eee', 'electrical and electronics engineering'],
      ['it', 'information technology'],
      ['mech', 'mechanical engineering'],
      ['civil', 'civil engineering'],
      ['aids', 'artificial intelligence and data science'],
      ['ai and ds', 'artificial intelligence and data science'],
      ['aiml', 'artificial intelligence and machine learning'],
      ['ai and ml', 'artificial intelligence and machine learning'],
    ]);
    return aliases.get(cleaned) || cleaned;
  }

  static isUuid(value) {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.trim());
  }

  static buildClassPersistenceRow(cls = {}) {
    const { data: _rawData, ...cleanCls } = cls || {};
    const studentIds = Array.isArray(cls.student_ids || cls.studentIds)
      ? Array.from(new Set((cls.student_ids || cls.studentIds).map(String)))
      : [];
    const staffIds = Array.isArray(cls.staff_ids || cls.staffIds)
      ? Array.from(new Set((cls.staff_ids || cls.staffIds).map(String)))
      : [];
    const facultyIds = Array.isArray(cls.faculty_ids || cls.facultyIds)
      ? Array.from(new Set((cls.faculty_ids || cls.facultyIds).map(String)))
      : staffIds;
    const studentCount = studentIds.length;
    const updatedAt = new Date().toISOString();
    return {
      id: cls.id,
      name: cls.name || '',
      code: cls.code || '',
      department: cls.department || cls.department_id || cls.departmentId || '',
      semester: Number(cls.semester || 1),
      academic_year: cls.academic_year || cls.academicYear || '2025-2026',
      student_count: studentCount,
      staff_ids: staffIds,
      faculty_ids: facultyIds,
      student_ids: studentIds,
      data: {
        ...(_rawData && typeof _rawData === 'object' ? _rawData : {}),
        ...cleanCls,
        studentIds,
        student_ids: studentIds,
        staffIds,
        staff_ids: staffIds,
        facultyIds,
        faculty_ids: facultyIds,
        studentCount,
        student_count: studentCount,
        updatedAt,
      },
      updated_at: updatedAt,
    };
  }

  static async resolveActorProfile(actor) {
    if (!actor) return null;
    let resolved = { ...actor };
    const actorId = String(actor.id || '').trim();
    const actorEmail = this.normalizeEmail(actor.email);
    const matched = (memoryStore.users || []).find(
      (u) =>
        (actorId && String(u.id) === actorId) ||
        (actorEmail && this.normalizeEmail(u.email) === actorEmail)
    );
    if (matched) {
      resolved = { ...matched, ...resolved, department: resolved.department || matched.department };
      if (!resolved.classIds && !resolved.class_ids) {
        resolved.classIds = matched.classIds || matched.class_ids || [];
      }
      return resolved;
    }
    if (isSupabaseConfigured && supabase && actorId) {
      const fromDb = await this.findUserInSupabase('id', actorId);
      if (fromDb) {
        resolved = { ...fromDb, ...resolved, department: resolved.department || fromDb.department };
        if (!resolved.classIds && !resolved.class_ids) {
          resolved.classIds = fromDb.classIds || fromDb.class_ids || [];
        }
      }
    }
    return resolved;
  }

  static async canActorDeleteStudent({ actor, targetUser }) {
    const actorRole = String(actor?.role || '').trim().toUpperCase();
    if (!actor || !['ADMIN', 'FACULTY'].includes(actorRole)) {
      const err = new Error('You do not have permission to delete student records.');
      err.statusCode = 403;
      err.errorCode = 'FORBIDDEN';
      throw err;
    }

    const targetRole = String(targetUser?.role || '').trim().toUpperCase();
    if (
      targetRole === 'ADMIN' &&
      ['usr-admin', 'usr-admin-cse-drngp'].includes(String(targetUser?.id))
    ) {
      const err = new Error('The master administrator account cannot be deleted.');
      err.statusCode = 403;
      err.errorCode = 'ADMIN_DELETE_FORBIDDEN';
      throw err;
    }

    if (actorRole === 'ADMIN') {
      return true;
    }

    // FACULTY checks
    if (!['STUDENT', 'CANDIDATE'].includes(targetRole)) {
      const err = new Error('Faculty members can only delete student accounts.');
      err.statusCode = 403;
      err.errorCode = 'FORBIDDEN';
      throw err;
    }

    const resolvedActor = await this.resolveActorProfile(actor);
    const actorIds = new Set(
      [
        resolvedActor?.id,
        resolvedActor?.uid,
        resolvedActor?.auth_user_id,
        this.normalizeEmail(resolvedActor?.email),
      ]
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase())
    );
    const actorClassIds = new Set(
      [
        ...(Array.isArray(resolvedActor?.classIds) ? resolvedActor.classIds : []),
        ...(Array.isArray(resolvedActor?.class_ids) ? resolvedActor.class_ids : []),
        ...(Array.isArray(resolvedActor?.data?.classIds) ? resolvedActor.data.classIds : []),
        ...(Array.isArray(resolvedActor?.data?.class_ids) ? resolvedActor.data.class_ids : []),
      ]
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase())
    );

    const targetIdLower = String(targetUser.id || '').trim().toLowerCase();
    const targetEmailLower = this.normalizeEmail(targetUser.email);
    const targetRegLower = this.normalizeRegisterNumber(
      targetUser.register_number ?? targetUser.registerNumber ?? targetUser.registerNo
    ).toLowerCase();
    const targetIdentifiers = new Set([targetIdLower, targetEmailLower, targetRegLower].filter(Boolean));
    const targetClassIds = new Set(
      [
        ...(Array.isArray(targetUser.classIds) ? targetUser.classIds : []),
        ...(Array.isArray(targetUser.class_ids) ? targetUser.class_ids : []),
        ...(Array.isArray(targetUser.data?.classIds) ? targetUser.data.classIds : []),
        ...(Array.isArray(targetUser.data?.class_ids) ? targetUser.data.class_ids : []),
      ]
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase())
    );

    // 1. Check classroom assignment scope
    let classesList = Array.isArray(memoryStore.classes) ? [...memoryStore.classes] : [];
    if (classesList.length === 0 && isSupabaseConfigured && supabase) {
      try {
        const { data } = await supabase.from('classes').select('*');
        if (Array.isArray(data)) {
          classesList = data.map(unpackSupabaseRow);
        }
      } catch {}
    }

    for (const cls of classesList) {
      if (!cls) continue;
      const clsIdLower = String(cls.id || '').trim().toLowerCase();
      const clsNameLower = String(cls.name || cls.className || '').trim().toLowerCase();

      const staffList = [
        ...(Array.isArray(cls.staffIds) ? cls.staffIds : []),
        ...(Array.isArray(cls.staff_ids) ? cls.staff_ids : []),
        ...(Array.isArray(cls.facultyIds) ? cls.facultyIds : []),
        ...(Array.isArray(cls.faculty_ids) ? cls.faculty_ids : []),
      ].map((id) => String(id).trim().toLowerCase());
      const facultyInClass =
        staffList.some((id) => actorIds.has(id)) ||
        (clsIdLower && actorClassIds.has(clsIdLower)) ||
        (clsNameLower && actorClassIds.has(clsNameLower));

      if (!facultyInClass) continue;

      const clsStudents = [
        ...(Array.isArray(cls.studentIds) ? cls.studentIds : []),
        ...(Array.isArray(cls.student_ids) ? cls.student_ids : []),
      ].map((id) => String(id).trim().toLowerCase());

      if (
        clsStudents.some((sid) => targetIdentifiers.has(sid)) ||
        (clsIdLower && targetClassIds.has(clsIdLower)) ||
        (clsNameLower && targetClassIds.has(clsNameLower))
      ) {
        return true;
      }
    }

    // Direct intersection between faculty classIds and target student classIds
    for (const cid of targetClassIds) {
      if (actorClassIds.has(cid)) return true;
    }

    // 2. Check assessments managed by this faculty containing explicit candidateIds
    for (const asm of memoryStore.tests || []) {
      const asmFacultyId = String(asm?.facultyId || asm?.faculty_id || asm?.creatorId || asm?.creator_id || '').trim().toLowerCase();
      if (!asmFacultyId || !actorIds.has(asmFacultyId)) continue;
      const candidates = [
        ...(Array.isArray(asm.candidateIds) ? asm.candidateIds : []),
        ...(Array.isArray(asm.candidate_ids) ? asm.candidate_ids : []),
      ].map((id) => String(id).trim().toLowerCase());
      if (candidates.some((cid) => targetIdentifiers.has(cid))) {
        return true;
      }
    }

    // 3. Department scope match (if student belongs to another dept, must have class match above; if same dept, permitted)
    const actorDept = this.normalizeDepartmentName(resolvedActor?.department);
    const targetDept = this.normalizeDepartmentName(targetUser?.department);
    if (actorDept && targetDept && actorDept === targetDept) {
      return true;
    }

    const err = new Error('You are not authorized to delete students outside your assigned classes or department.');
    err.statusCode = 403;
    err.errorCode = 'FORBIDDEN';
    throw err;
  }

  static async hasHistoricalAcademicRecords(studentId, studentEmail = '') {
    const normEmail = this.normalizeEmail(studentEmail);
    const matchesStudent = (rec) => {
      if (!rec || typeof rec !== 'object') return false;
      const sid = String(rec.student_id || rec.studentId || rec.candidate_id || rec.candidateId || '').trim();
      if (sid && sid === String(studentId)) return true;
      const recEmail = this.normalizeEmail(rec.student_email || rec.candidate_email || rec.candidateEmail);
      return Boolean(normEmail && recEmail && recEmail === normEmail);
    };

    const completedStatuses = new Set(['SUBMITTED', 'AUTO_SUBMITTED', 'TERMINATED_MALPRACTICE', 'DISQUALIFIED', 'COMPLETED', 'ENDED']);
    const hasCompletedSession = (memoryStore.sessions || []).some(
      (s) =>
        matchesStudent(s) &&
        (completedStatuses.has(String(s.status || s.attempt_status || s.state || '').toUpperCase()) ||
          Boolean(s.submitted_at || s.completed_at || s.ended_at))
    );
    if (hasCompletedSession) return true;

    if ((memoryStore.submissions || []).some(matchesStudent)) return true;

    if (isSupabaseConfigured && supabase) {
      try {
        const [{ data: subRows }, { data: recRows }, { data: attRows }] = await Promise.all([
          supabase.from('submissions').select('id').eq('student_id', studentId).limit(1),
          supabase.from('recordings').select('id').eq('student_id', studentId).limit(1),
          supabase.from('attempts').select('id,status,submitted_at,completed_at').eq('student_id', studentId).limit(20),
        ]);
        if ((subRows && subRows.length > 0) || (recRows && recRows.length > 0)) return true;
        if (Array.isArray(attRows) && attRows.some((a) => completedStatuses.has(String(a.status || '').toUpperCase()) || a.submitted_at || a.completed_at)) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  static async deleteStudentAccount({ studentId, actor, requireStudentRole = true, requestId = 'DEL-STU' }) {
    if (!studentId || typeof studentId !== 'string' || !studentId.trim()) {
      const err = new Error('Student ID is required.');
      err.statusCode = 400;
      err.errorCode = 'MISSING_ID';
      throw err;
    }

    const trimmedId = studentId.trim();
    if (!memoryStore.deletedUserIds) {
      memoryStore.deletedUserIds = new Set();
    }

    let index = (memoryStore.users || []).findIndex((u) => String(u.id) === trimmedId);
    let targetUser = index !== -1 ? memoryStore.users[index] : null;

    if (!targetUser && isSupabaseConfigured && supabase) {
      targetUser = await this.findUserById(trimmedId);
      if (targetUser) {
        index = memoryStore.users.findIndex((u) => String(u.id) === trimmedId);
      }
    }

    if (!targetUser) {
      if (memoryStore.deletedUserIds.has(trimmedId)) {
        return { id: trimmedId, deleted: true, alreadyDeleted: true };
      }
      const err = new Error('Student not found.');
      err.statusCode = 404;
      err.errorCode = 'NOT_FOUND';
      throw err;
    }

    if (this.isDeletedStudent(targetUser) || memoryStore.deletedUserIds.has(trimmedId)) {
      memoryStore.deletedUserIds.add(trimmedId);
      return { id: trimmedId, deleted: true, alreadyDeleted: true };
    }

    if (requireStudentRole && !this.isStudentRecord(targetUser)) {
      const err = new Error('Student not found.');
      err.statusCode = 404;
      err.errorCode = 'NOT_FOUND';
      throw err;
    }

    // Enforce backend role + department/classroom authorization before mutating any state
    await this.canActorDeleteStudent({ actor, targetUser });

    // Capture rollback snapshots so failures never leave partial in-memory/state corruption
    const usersSnapshot = [...(memoryStore.users || [])];
    const classesSnapshot = (memoryStore.classes || []).map((c) => ({ ...c }));
    const testsSnapshot = (memoryStore.tests || []).map((t) => ({ ...t }));
    const sessionsSnapshot = (memoryStore.sessions || []).map((s) => ({ ...s }));
    const allocationsSnapshot = [...(memoryStore.allocations || [])];
    const deletedSetSnapshot = new Set(memoryStore.deletedUserIds);

    const now = new Date().toISOString();
    const targetEmailNorm = this.normalizeEmail(targetUser.email);
    const targetReg = this.normalizeRegisterNumber(
      targetUser.register_number ?? targetUser.registerNumber ?? targetUser.registerNo
    );
    const targetIdentifiers = new Set([trimmedId, targetEmailNorm, targetReg.toLowerCase()].filter(Boolean));
    const authUid = targetUser.auth_user_id || targetUser.authUserId || (this.isUuid(trimmedId) ? trimmedId : null);

    try {
      const preserveHistory = await this.hasHistoricalAcademicRecords(trimmedId, targetUser.email);

      // 1. Delete Supabase Auth account first if UUID is linked so deleted student cannot re-authenticate
      if (isSupabaseConfigured && supabase && authUid && this.isUuid(authUid) && supabase.auth?.admin?.deleteUser) {
        try {
          await supabase.auth.admin.deleteUser(authUid);
        } catch (authDelErr) {
          logger.warn(`[UserService] [${requestId}] Supabase Auth delete warning for ${authUid}: ${authDelErr?.message}`);
        }
      }

      // 2. Soft-delete (if academic history exists) or hard-delete user profile in Supabase & memory
      if (preserveHistory) {
        const softDeletedUser = {
          ...targetUser,
          id: trimmedId,
          auth_user_id: null,
          password: null,
          is_deleted: true,
          isDeleted: true,
          is_active: false,
          isActive: false,
          status: 'DELETED',
          deleted_at: now,
          deletedAt: now,
          deleted_by: actor?.id || 'SYSTEM',
          deletedBy: actor?.id || 'SYSTEM',
          class_ids: [],
          classIds: [],
          updated_at: now,
          updatedAt: now,
        };
        if (isSupabaseConfigured && supabase) {
          const row = this.buildUserSupabaseRow(softDeletedUser);
          await persistRecordToSupabase('users', row, { onConflict: 'id', fallbackTable: 'profiles' });
          try {
            await persistRecordToSupabase('profiles', row, { onConflict: 'id' });
          } catch {}
        }
        if (index !== -1) {
          memoryStore.users[index] = softDeletedUser;
        } else {
          memoryStore.users.push(softDeletedUser);
        }
      } else {
        if (isSupabaseConfigured && supabase) {
          const { error: usersDelErr } = await supabase.from('users').delete().eq('id', trimmedId);
          if (usersDelErr && usersDelErr.code !== 'PGRST205') throw usersDelErr;
          if (usersDelErr?.code === 'PGRST205') {
            const { error: profDelErr } = await supabase.from('profiles').delete().eq('id', trimmedId);
            if (profDelErr && profDelErr.code !== 'PGRST205') throw profDelErr;
          } else {
            const { error: profDelErr } = await supabase.from('profiles').delete().eq('id', trimmedId);
            if (profDelErr && profDelErr.code !== 'PGRST205') {
              logger.warn(`[UserService] [${requestId}] Profile delete warning: ${profDelErr.message}`);
            }
          }
        }
        if (index !== -1) {
          memoryStore.users.splice(index, 1);
        }
      }

      memoryStore.deletedUserIds.add(trimmedId);

      // 3. Terminate any live/in-progress assessment sessions for the deleted student
      const activeStates = new Set(['ACTIVE', 'IN_PROGRESS', 'ENVIRONMENT_CHECK']);
      const completedAssessmentIds = new Set(
        (memoryStore.sessions || [])
          .filter(
            (s) =>
              (String(s.student_id || s.candidateId || s.studentId) === trimmedId ||
                (targetEmailNorm && this.normalizeEmail(s.student_email || s.candidateEmail) === targetEmailNorm)) &&
              !activeStates.has(String(s.status || s.attempt_status || s.state || '').toUpperCase())
          )
          .map((s) => String(s.test_id || s.assessmentId || ''))
          .filter(Boolean)
      );

      for (const s of memoryStore.sessions || []) {
        const sOwnerId = String(s.student_id || s.candidateId || s.studentId || '').trim();
        const sOwnerEmail = this.normalizeEmail(s.student_email || s.candidateEmail);
        const matches = sOwnerId === trimmedId || (targetEmailNorm && sOwnerEmail === targetEmailNorm);
        const sState = String(s.status || s.attempt_status || s.state || '').toUpperCase();
        if (matches && activeStates.has(sState)) {
          s.status = 'ENDED';
          s.attempt_status = 'TERMINATED_ACCOUNT_DELETED';
          s.state = 'ENDED';
          s.isActive = false;
          s.is_active = false;
          s.ended_at = now;
          s.endedAt = now;
          s.updated_at = now;
          if (isSupabaseConfigured && supabase) {
            try {
              await persistRecordToSupabase(
                'attempts',
                { id: s.id, status: 'ENDED', ended_at: now, data: s, updated_at: now },
                { onConflict: 'id', fallbackTable: 'sessions' }
              );
            } catch {}
          }
        }
      }

      // 4. Remove unsubmitted pre-exam question allocations while keeping allocations tied to submitted history
      if (Array.isArray(memoryStore.allocations)) {
        memoryStore.allocations = memoryStore.allocations.filter((alloc) => {
          const allocStuId = String(alloc.student_id || alloc.studentId || '').trim();
          const allocTestId = String(alloc.assessment_id || alloc.assessmentId || alloc.test_id || '').trim();
          if (allocStuId !== trimmedId) return true;
          return preserveHistory && completedAssessmentIds.has(allocTestId);
        });
      }
      if (isSupabaseConfigured && supabase && !preserveHistory) {
        try {
          await supabase.from('student_question_allocations').delete().eq('student_id', trimmedId);
        } catch {}
      }

      // 5. Cascade remove student from classes (using proper Supabase snake_case schema mapping!)
      if (Array.isArray(memoryStore.classes)) {
        for (const cls of memoryStore.classes) {
          let modified = false;
          for (const key of ['studentIds', 'student_ids', 'staffIds', 'staff_ids', 'facultyIds', 'faculty_ids']) {
            if (Array.isArray(cls[key])) {
              const filtered = cls[key].filter((id) => !targetIdentifiers.has(String(id).trim().toLowerCase()));
              if (filtered.length !== cls[key].length) {
                cls[key] = filtered;
                modified = true;
              }
            }
          }
          if (modified) {
            const countVal = Array.isArray(cls.studentIds) ? cls.studentIds.length : (cls.student_ids?.length || 0);
            cls.student_count = countVal;
            cls.studentCount = countVal;
            cls.updated_at = now;
            if (isSupabaseConfigured && supabase) {
              try {
                await persistRecordToSupabase('classes', this.buildClassPersistenceRow(cls), { onConflict: 'id' });
              } catch (clsErr) {
                logger.warn(`[UserService] [${requestId}] Class cascade update notice (${cls.id}): ${clsErr?.message}`);
              }
            }
          }
        }
      }

      // 6. Cascade remove student from assessment candidate assignment lists (preserve tests/results intact)
      if (Array.isArray(memoryStore.tests)) {
        for (const test of memoryStore.tests) {
          let testModified = false;
          for (const key of ['candidateIds', 'candidate_ids']) {
            if (Array.isArray(test[key])) {
              const filtered = test[key].filter((id) => !targetIdentifiers.has(String(id).trim().toLowerCase()));
              if (filtered.length !== test[key].length) {
                test[key] = filtered;
                testModified = true;
              }
            }
          }
          if (testModified && isSupabaseConfigured && supabase) {
            try {
              const updatedData = {
                ...(test.data && typeof test.data === 'object' ? test.data : {}),
                candidateIds: test.candidateIds || test.candidate_ids || [],
                candidate_ids: test.candidate_ids || test.candidateIds || [],
              };
              await supabase
                .from('assessments')
                .update({ data: updatedData, updated_at: now })
                .eq('id', test.id);
            } catch {}
          }
        }
      }

      savePersistentStore();

      const { broadcastDatabaseUpdate } = await import('../websocket/testSocket.js');
      broadcastDatabaseUpdate({ table: 'users', id: trimmedId, action: 'delete' });
      broadcastDatabaseUpdate({ table: 'students', id: trimmedId, action: 'delete' });

      return {
        id: trimmedId,
        deleted: true,
        softDeleted: preserveHistory,
        preservedHistoricalRecords: preserveHistory,
      };
    } catch (err) {
      memoryStore.users = usersSnapshot;
      memoryStore.classes = classesSnapshot;
      memoryStore.tests = testsSnapshot;
      memoryStore.sessions = sessionsSnapshot;
      memoryStore.allocations = allocationsSnapshot;
      memoryStore.deletedUserIds = deletedSetSnapshot;
      throw err;
    }
  }

  static mergeUserIntoMemory(unpacked) {
    if (!unpacked || !unpacked.id) return unpacked;
    const idx = memoryStore.users.findIndex((u) => String(u.id) === String(unpacked.id));
    if (idx === -1) {
      memoryStore.users.push(unpacked);
      return unpacked;
    }
    const existing = memoryStore.users[idx];
    const merged = {
      ...existing,
      ...unpacked,
      password: unpacked.password || existing.password,
      auth_user_id: unpacked.auth_user_id || existing.auth_user_id,
    };
    memoryStore.users[idx] = merged;
    return merged;
  }

  static async findUserInSupabase(column, value, { ilike = false } = {}) {
    if (!isSupabaseConfigured || !supabase || !value) return null;
    for (const tableName of ['users', 'profiles']) {
      try {
        let query = supabase.from(tableName).select('*');
        query = ilike ? query.ilike(column, value) : query.eq(column, value);
        const { data, error } = await query.limit(1).maybeSingle();
        if (error) {
          if (error.code === 'PGRST205') continue;
          return null;
        }
        if (data) {
          const unpacked = unpackSupabaseRow(data);
          const normEmail = this.normalizeEmail(unpacked.email || unpacked.email_normalized);
          if (normEmail) {
            unpacked.email = normEmail;
            unpacked.email_normalized = normEmail;
          }
          return this.mergeUserIntoMemory(unpacked);
        }
        return null;
      } catch {}
    }
    return null;
  }

  /**
   * Find user by registration number.
   */
  static async findUserByRegisterNumber(regNumber) {
    const normalized = this.normalizeRegisterNumber(regNumber);
    if (!normalized) return null;

    let user = memoryStore.users.find((u) => {
      const raw = u.register_number ?? u.registerNumber ?? u.registerNo ?? u.rollNumber;
      return this.normalizeRegisterNumber(raw).toUpperCase() === normalized.toUpperCase();
    });

    if ((!user || !user.password) && isSupabaseConfigured && supabase) {
      const sbUser = await this.findUserInSupabase('register_number', normalized, { ilike: true });
      if (sbUser) {
        user = sbUser;
      }
    }

    return user || null;
  }

  /**
   * Scans for existing duplicate emails in the database, merges associations
   * (sessions, attempts, submissions, history) into a single primary record,
   * and ensures email_normalized is populated on all users.
   */
  static async auditAndMergeDuplicateEmails() {
    logger.info('[UserService] Auditing users for duplicate emails...');
    const emailGroups = new Map();

    // 1. Group in-memory users by normalized email
    for (const user of memoryStore.users) {
      const normalized = this.normalizeEmail(user.email || user.email_normalized);
      if (!normalized) continue;
      user.email_normalized = normalized;
      user.email = normalized;

      if (!emailGroups.has(normalized)) {
        emailGroups.set(normalized, []);
      }
      emailGroups.get(normalized).push(user);
    }

    let mergedDuplicatesCount = 0;

    // 2. Safely merge any duplicates without losing data
    for (const [normalizedEmail, users] of emailGroups.entries()) {
      if (users.length > 1) {
        logger.warn(`[UserService] Found ${users.length} duplicate records for ${normalizedEmail}. Merging...`);

        // Select primary record: priority ADMIN > FACULTY > STUDENT, then oldest created_at
        users.sort((a, b) => {
          const roleScore = (r) => (r === 'ADMIN' ? 3 : r === 'FACULTY' ? 2 : 1);
          const scoreDiff = roleScore(b.role) - roleScore(a.role);
          if (scoreDiff !== 0) return scoreDiff;
          return new Date(a.created_at || 0) - new Date(b.created_at || 0);
        });

        const primary = users[0];
        const duplicates = users.slice(1);

        for (const duplicate of duplicates) {
          mergedDuplicatesCount++;
          logger.info(`[UserService] Merging duplicate user ${duplicate.id} into primary ${primary.id}`);

          // Re-point sessions & attempts
          memoryStore.sessions.forEach((s) => {
            if (s.student_id === duplicate.id || s.candidateId === duplicate.id) {
              s.student_id = primary.id;
              s.candidateId = primary.id;
              s.student_name = primary.name;
              s.student_email = primary.email;
            }
          });

          // Re-point submissions
          memoryStore.submissions.forEach((sub) => {
            if (sub.student_id === duplicate.id || sub.studentId === duplicate.id) {
              sub.student_id = primary.id;
              sub.studentId = primary.id;
              sub.student_name = primary.name;
            }
          });

          // Remove the duplicate from memoryStore
          const dupIdx = memoryStore.users.findIndex((u) => u.id === duplicate.id);
          if (dupIdx !== -1) {
            memoryStore.users.splice(dupIdx, 1);
          }
        }
      }
    }

    logger.info(`[UserService] Audit complete. ${memoryStore.users.length} unique user records active.`);
    return {
      mergedDuplicatesCount,
      uniqueUsersCount: memoryStore.users.length,
    };
  }

  /**
   * Find exactly one user by normalized email.
   * Checks memoryStore and Supabase.
   */
  static async findUserByNormalizedEmail(email) {
    const normalized = this.normalizeEmail(email);
    if (!normalized) return null;

    let user = memoryStore.users.find(
      (u) => (u.email_normalized || this.normalizeEmail(u.email)) === normalized
    );

    if ((!user || !user.password) && isSupabaseConfigured && supabase) {
      const sbUser = await this.findUserInSupabase('email', normalized, { ilike: true });
      if (sbUser) {
        user = sbUser;
      }
    }

    return user || null;
  }

  /**
   * Find user by unique ID.
   */
  static async findUserById(id) {
    if (!id) return null;
    let user = memoryStore.users.find((u) => u.id === id);
    if ((!user || !user.password) && isSupabaseConfigured && supabase) {
      const sbUser = await this.findUserInSupabase('id', id);
      if (sbUser) {
        user = sbUser;
      }
    }
    return user || null;
  }

  /**
   * Create a user with race-condition protection and guaranteed email uniqueness.
   */
  static async createUser({
    name,
    email,
    password,
    role = 'STUDENT',
    register_number,
    registerNumber,
    registerNo,
    department,
    institution_id = 'inst-01',
    extraFields = {},
  }) {
    const normalizedEmail = this.normalizeEmail(email);
    if (!normalizedEmail) {
      const error = new Error('Valid email address is required.');
      error.statusCode = 400;
      error.errorCode = 'INVALID_EMAIL';
      throw error;
    }
    if (!name || !name.trim()) {
      const error = new Error('Name is required.');
      error.statusCode = 400;
      error.errorCode = 'MISSING_FIELDS';
      throw error;
    }

    // Race-condition guard: check in-flight creations
    if (inFlightRegistrations.has(normalizedEmail)) {
      const error = new Error('A registration with this email is currently being processed.');
      error.statusCode = 409;
      error.errorCode = 'EMAIL_ALREADY_EXISTS';
      throw error;
    }

    inFlightRegistrations.add(normalizedEmail);

    try {
      // Check existing user in database / cache
      const existing = await this.findUserByNormalizedEmail(normalizedEmail);
      if (existing) {
        if (this.isDeletedStudent(existing)) {
          const error = new Error('This student account was deleted and cannot be re-registered with the same email.');
          error.statusCode = 409;
          error.errorCode = 'STUDENT_DELETED';
          throw error;
        }
        const error = new Error('This email is already registered to another person.');
        error.statusCode = 409;
        error.errorCode = 'EMAIL_ALREADY_EXISTS';
        throw error;
      }

      const rawReg = register_number !== undefined
        ? register_number
        : (registerNumber !== undefined
            ? registerNumber
            : (registerNo !== undefined
                ? registerNo
                : (extraFields?.registerNumber !== undefined ? extraFields.registerNumber : extraFields?.registerNo)));
      const regStr = rawReg !== undefined && rawReg !== null ? String(rawReg).trim() : '';

      if (regStr) {
        const existingReg = await this.findUserByRegisterNumber(regStr);
        if (existingReg) {
          const error = new Error(`Register number ${regStr} is already assigned to ${existingReg.name || existingReg.email}.`);
          error.statusCode = 409;
          error.errorCode = 'REGISTER_NUMBER_ALREADY_EXISTS';
          throw error;
        }
      }

      const defaultPass = role === 'FACULTY' ? 'Faculty@123' : role === 'ADMIN' ? 'Admin@123' : 'Student@123';
      const plainInput = password || defaultPass;
      const hashedPassword = await bcrypt.hash(plainInput, 10);
      const userId = `usr-${role.toLowerCase()}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

      let authUserId = null;
      if (isSupabaseConfigured && supabase?.auth?.admin?.createUser) {
        try {
          const { data: sbCreated } = await supabase.auth.admin.createUser({
            email: normalizedEmail,
            password: plainInput,
            email_confirm: true,
            user_metadata: {
              name: name.trim(),
              role: role.toUpperCase(),
              register_number: regStr,
              department: department || 'Computer Science & Engineering',
            },
          });
          if (sbCreated?.user?.id) {
            authUserId = sbCreated.user.id;
          }
        } catch {}
      }

      const {
        password: _ignorePass,
        rawPassword: _ignoreRawPass,
        tempPassword: _ignoreTempPass,
        ...sanitizedExtra
      } = extraFields || {};

      const newUser = {
        ...sanitizedExtra,
        id: userId,
        ...(authUserId ? { auth_user_id: authUserId } : {}),
        name: name.trim(),
        email: normalizedEmail,
        email_normalized: normalizedEmail,
        password: hashedPassword,
        role: role.toUpperCase(),
        register_number: regStr,
        registerNumber: regStr,
        registerNo: regStr,
        department: department || 'Computer Science & Engineering',
        institution_id,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      if (isSupabaseConfigured && supabase) {
        const supabaseUserRow = this.buildUserSupabaseRow(newUser);
        try {
          await persistRecordToSupabase('users', supabaseUserRow, {
            onConflict: 'email',
            fallbackTable: 'profiles',
          });
        } catch (dbError) {
          if (dbError.code === '23505' || dbError.message?.includes('duplicate key') || dbError.message?.includes('unique constraint')) {
            const error = new Error('This email is already registered to another person.');
            error.statusCode = 409;
            error.errorCode = 'EMAIL_ALREADY_EXISTS';
            throw error;
          }
          logger.error('[UserService] Supabase user insert failed:', dbError.message);
          throw dbError;
        }
      }

      memoryStore.users.push(newUser);
      savePersistentStore();

      const { password: _, ...safeUser } = newUser;
      return safeUser;
    } finally {
      inFlightRegistrations.delete(normalizedEmail);
    }
  }

  /**
   * Bulk import students with in-file and database duplicate detection,
   * safe batching, and permanent database persistence.
   */
  static async bulkImportStudents(studentsList = []) {
    if (!Array.isArray(studentsList) || studentsList.length === 0) {
      return {
        success: true,
        imported: [],
        importedCount: 0,
        skippedCount: 0,
        duplicatesInFile: 0,
        duplicatesInFileList: [],
        duplicatesInDatabase: 0,
        alreadyRegistered: [],
        failuresCount: 0,
        failures: [],
        totalProcessed: 0,
      };
    }

    const seenEmailsInFile = new Set();
    const seenRegsInFile = new Set();
    const duplicatesInFile = [];
    const failures = [];
    const validCandidates = [];
    const alreadyRegistered = [];
    const imported = [];

    // 1. Identify in-file duplicates and validate required fields
    for (const item of studentsList) {
      if (!item || typeof item !== 'object') {
        failures.push({ item, reason: 'Invalid record format' });
        continue;
      }

      const email = this.normalizeEmail(item.email);
      const name = (item.name || '').trim();
      const rawReg = item.register_number ?? item.registerNumber ?? item.registerNo ?? item.rollNumber;
      const reg = this.normalizeRegisterNumber(rawReg);

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        failures.push({ name: name || 'Unknown', email: item.email || '', reason: 'Invalid or missing email address' });
        continue;
      }

      if (!name) {
        failures.push({ name: '', email, reason: 'Name is required' });
        continue;
      }

      const isEmailDupInFile = seenEmailsInFile.has(email);
      const isRegDupInFile = reg ? seenRegsInFile.has(reg.toUpperCase()) : false;

      if (isEmailDupInFile || isRegDupInFile) {
        duplicatesInFile.push({
          email,
          name,
          registerNumber: reg,
          reason: isEmailDupInFile ? 'Duplicate email within file' : 'Duplicate register number within file',
        });
      } else {
        seenEmailsInFile.add(email);
        if (reg) seenRegsInFile.add(reg.toUpperCase());
        validCandidates.push({
          ...item,
          name,
          email,
          email_normalized: email,
          registerNumber: reg,
          register_number: reg,
          registerNo: reg,
        });
      }
    }

    // 2. Identify database duplicates efficiently in batch
    const candidateEmails = validCandidates.map((c) => c.email);
    const candidateRegs = validCandidates.map((c) => c.registerNumber).filter(Boolean);

    // Build fast in-memory lookup maps from memoryStore
    const existingEmailMap = new Map();
    const existingRegMap = new Map();

    for (const u of memoryStore.users) {
      const normEmail = this.normalizeEmail(u.email);
      if (normEmail) existingEmailMap.set(normEmail, u);
      const rawReg = u.register_number || u.registerNumber || u.registerNo;
      const normReg = this.normalizeRegisterNumber(rawReg);
      if (normReg) existingRegMap.set(normReg.toUpperCase(), u);
    }

    // Single batch query to Supabase for any uncached emails
    if (isSupabaseConfigured && supabase) {
      const uncachedEmails = candidateEmails.filter((e) => !existingEmailMap.has(e));
      if (uncachedEmails.length > 0) {
        try {
          let { data, error } = await supabase.from('users').select('*').in('email', uncachedEmails);
          if (error && error.code === 'PGRST205') {
            const pRes = await supabase.from('profiles').select('*').in('email', uncachedEmails);
            data = pRes.data;
            error = pRes.error;
          }
          if (Array.isArray(data)) {
            for (const u of data) {
              const unpacked = unpackSupabaseRow(u);
              const normEmail = this.normalizeEmail(unpacked.email);
              if (normEmail) {
                existingEmailMap.set(normEmail, unpacked);
                if (!memoryStore.users.some((x) => x.id === unpacked.id)) memoryStore.users.push(unpacked);
              }
            }
          }
        } catch (e) {
          logger.warn('[UserService] Supabase batch email check warning:', e.message);
        }
      }

      // Single batch query to Supabase for any uncached register numbers
      const uncachedRegs = candidateRegs.filter((r) => !existingRegMap.has(r.toUpperCase()));
      if (uncachedRegs.length > 0) {
        try {
          let { data, error } = await supabase.from('users').select('*').in('register_number', uncachedRegs);
          if (error && error.code === 'PGRST205') {
            const pRes = await supabase.from('profiles').select('*').in('register_number', uncachedRegs);
            data = pRes.data;
            error = pRes.error;
          }
          if (Array.isArray(data)) {
            for (const u of data) {
              const unpacked = unpackSupabaseRow(u);
              const rawReg = unpacked.register_number || unpacked.registerNumber || unpacked.registerNo;
              const normReg = this.normalizeRegisterNumber(rawReg);
              if (normReg) {
                existingRegMap.set(normReg.toUpperCase(), unpacked);
                if (!memoryStore.users.some((x) => x.id === unpacked.id)) memoryStore.users.push(unpacked);
              }
            }
          }
        } catch (e) {
          logger.warn('[UserService] Supabase batch register_number check warning:', e.message);
        }
      }
    }

    const candidatesToInsert = [];
    for (const candidate of validCandidates) {
      const existingEmail = existingEmailMap.get(candidate.email);
      if (existingEmail) {
        const isDeleted = this.isDeletedStudent(existingEmail);
        alreadyRegistered.push({
          email: candidate.email,
          name: candidate.name,
          registerNumber: candidate.registerNumber,
          existingId: existingEmail.id,
          deleted: isDeleted,
          reason: isDeleted
            ? 'Student account was previously deleted'
            : 'Email already registered in database',
        });
        continue;
      }

      if (candidate.registerNumber) {
        const existingReg = existingRegMap.get(candidate.registerNumber.toUpperCase());
        if (existingReg) {
          const isDeleted = this.isDeletedStudent(existingReg);
          alreadyRegistered.push({
            email: candidate.email,
            name: candidate.name,
            registerNumber: candidate.registerNumber,
            existingId: existingReg.id,
            deleted: isDeleted,
            reason: isDeleted
              ? `Register number ${candidate.registerNumber} belongs to a deleted student account`
              : `Register number ${candidate.registerNumber} already registered in database`,
          });
          continue;
        }
      }

      candidatesToInsert.push(candidate);
    }

    // 3. Batch process valid candidates in safe chunks of 50
    const BATCH_SIZE = 50;
    const defaultPassword = 'Student@123';
    const hashedPassword = await bcrypt.hash(defaultPassword, 10);

    for (let i = 0; i < candidatesToInsert.length; i += BATCH_SIZE) {
      const batch = candidatesToInsert.slice(i, i + BATCH_SIZE);
      const preparedBatch = [];

      for (const item of batch) {
        const userId = `usr-student-${Date.now()}-${Math.floor(Math.random() * 100000)}-${preparedBatch.length}`;
        const itemPassword = (item.password && item.password !== defaultPassword)
          ? await bcrypt.hash(item.password, 10)
          : hashedPassword;

        const {
          password: _ignorePass,
          rawPassword: _ignoreRawPass,
          tempPassword: _ignoreTempPass,
          ...cleanItem
        } = item;

        const studentRecord = {
          ...cleanItem,
          id: userId,
          name: item.name.trim(),
          email: item.email,
          email_normalized: item.email,
          password: itemPassword,
          role: 'STUDENT',
          register_number: item.registerNumber || '',
          registerNumber: item.registerNumber || '',
          registerNo: item.registerNumber || '',
          department: item.department || 'Computer Science & Engineering',
          institution_id: item.institution_id || item.institutionId || 'inst-01',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };

        preparedBatch.push(studentRecord);
      }

      // Persist batch to Supabase PostgreSQL safely
      if (isSupabaseConfigured && supabase && preparedBatch.length > 0) {
        const preparedRows = preparedBatch.map((studentRecord) => this.buildUserSupabaseRow(studentRecord));
        let { error: upsertErr } = await supabase
          .from('users')
          .upsert(preparedRows, { onConflict: 'email' });
        if (upsertErr && ['PGRST205', 'PGRST204', '42703'].includes(upsertErr.code)) {
          const profileResult = await supabase
            .from('profiles')
            .upsert(preparedRows, { onConflict: 'email' });
          upsertErr = profileResult.error;
        }
        if (upsertErr) {
          logger.error('[UserService] Supabase bulk upsert failed:', upsertErr.message);
          throw upsertErr;
        }
      }

      for (const studentRecord of preparedBatch) {
        memoryStore.users.push(studentRecord);
        const { password: _, ...safeStudent } = studentRecord;
        imported.push(safeStudent);
      }
    }

    // Persist memoryStore state to disk
    if (imported.length > 0) {
      savePersistentStore(true);
    }

    return {
      success: true,
      imported,
      importedCount: imported.length,
      skippedCount: duplicatesInFile.length + alreadyRegistered.length + failures.length,
      duplicatesInFile: duplicatesInFile.length,
      duplicatesInFileList: duplicatesInFile,
      duplicatesInDatabase: alreadyRegistered.length,
      alreadyRegistered,
      failuresCount: failures.length,
      failures,
      totalProcessed: studentsList.length,
    };
  }

  /**
   * Paginated list of users with proper pagination metadata.
   */
  static async listUsers({ role, department, page = 1, limit = 50 }) {
    const p = Math.max(1, Number(page));
    const l = Math.max(1, Number(limit));

    let users = memoryStore.users;
    if (role) {
      const rUpper = String(role).toUpperCase();
      if (rUpper === 'STUDENT' || rUpper === 'CANDIDATE') {
        users = users.filter((u) => ['STUDENT', 'CANDIDATE'].includes(String(u.role).toUpperCase()));
      } else {
        users = users.filter((u) => String(u.role).toUpperCase() === rUpper);
      }
    }
    if (department) {
      users = users.filter((u) => u.department === department);
    }

    // Helper to normalize user fields
    const normalizeUser = (u) => {
      const unpacked = unpackSupabaseRow(u);
      const { password: _, rawPassword: __, tempPassword: ___, ...safe } = unpacked;
      const rawReg = safe.register_number ?? safe.registerNumber ?? safe.registerNo ?? safe.rollNumber;
      const reg = rawReg !== undefined && rawReg !== null ? String(rawReg).trim() : '';
      const canonicalClassIds = Array.isArray(u.class_ids)
        ? u.class_ids
        : Array.isArray(u.classIds)
        ? u.classIds
        : null;
      const legacyClassIds = [
        safe.data?.classIds,
        safe.data?.class_ids,
      ].filter(Array.isArray).flat();
      const hasClassAssignments = canonicalClassIds !== null ||
        Array.isArray(safe.data?.classIds) ||
        Array.isArray(safe.data?.class_ids);
      const classIds = canonicalClassIds ?? legacyClassIds;
      return {
        ...safe,
        register_number: reg,
        registerNumber: reg,
        registerNo: reg,
        ...(hasClassAssignments
          ? {
              class_ids: Array.from(new Set(classIds.map(String))),
              classIds: Array.from(new Set(classIds.map(String))),
            }
          : {}),
      };
    };

    // If Supabase is available and has users table, query active records with pagination
    if (isSupabaseConfigured && supabase) {
      try {
        let sourceTable = 'users';
        const buildQuery = (tableName, includeActiveFilter = true) => {
          let q = supabase.from(tableName).select('*', { count: 'exact' });
          if (includeActiveFilter) {
            q = q.eq('is_deleted', false);
          }
          if (role) {
            const rUpper = String(role).toUpperCase();
            if (rUpper === 'STUDENT' || rUpper === 'CANDIDATE') {
              q = q.in('role', ['STUDENT', 'CANDIDATE', 'student', 'candidate']);
            } else {
              q = q.eq('role', rUpper);
            }
          }
          if (department) q = q.eq('department', department);
          return q;
        };

        const from = (p - 1) * l;
        const to = from + l - 1;
        let { data, count, error } = await buildQuery('users', true).range(from, to);

        if (error && error.code === 'PGRST205') {
          sourceTable = 'profiles';
          const profRes = await buildQuery('profiles', true).range(from, to);
          data = profRes.data;
          count = profRes.count;
          error = profRes.error;
        }

        if (error && ['PGRST204', '42703'].includes(error.code)) {
          const rows = [];
          const pageSize = 1000;
          for (let offset = 0; ; offset += pageSize) {
            const pageResult = await supabase.from(sourceTable).select('*', { count: 'exact' }).range(offset, offset + pageSize - 1);
            if (pageResult.error) throw pageResult.error;
            if (!Array.isArray(pageResult.data) || pageResult.data.length === 0) break;
            rows.push(...pageResult.data.map(normalizeUser));
            if (rows.length >= (pageResult.count ?? 0) || pageResult.data.length < pageSize) break;
          }
          const filtered = rows.filter((u) =>
            (!role || (String(role).toUpperCase() === 'STUDENT' || String(role).toUpperCase() === 'CANDIDATE'
              ? this.isStudentRecord(u)
              : String(u.role || '').toUpperCase() === String(role).toUpperCase())) &&
            (!department || u.department === department) &&
            !this.isDeletedStudent(u)
          );
          const total = filtered.length;
          const dataPage = filtered.slice(from, to + 1);
          return {
            data: dataPage,
            pagination: { page: p, limit: l, total, hasMore: p * l < total },
          };
        }

        if (error) throw error;

        if (!error && Array.isArray(data)) {
          const safeData = data
            .map(normalizeUser)
            .filter((u) => !this.isDeletedStudent(u) && !memoryStore.deletedUserIds?.has(String(u.id || '').trim()));
          const total = count ?? safeData.length;
          return {
            data: safeData,
            pagination: {
              page: p,
              limit: l,
              total,
              hasMore: p * l < total,
            },
          };
        }
      } catch (err) {
        logger.error('[UserService] Supabase listUsers failed:', err.message);
        throw err;
      }
    }

    users = users.filter((u) => !this.isDeletedStudent(u) && !memoryStore.deletedUserIds?.has(String(u.id || '').trim()));
    const total = users.length;
    const startIndex = (p - 1) * l;
    const paginated = users.slice(startIndex, startIndex + l).map(normalizeUser);

    return {
      data: paginated,
      pagination: {
        page: p,
        limit: l,
        total,
        hasMore: p * l < total,
      },
    };
  }

  static async getStudentRecords() {
    const recordsById = new Map();
    let page = 1;
    let hasMore = true;
    const limit = 1000;

    while (hasMore) {
      const result = await this.listUsers({ role: 'STUDENT', page, limit });
      for (const student of result.data) {
        const id = String(student.id || '').trim();
        if (id && this.isStudentRecord(student) && !this.isDeletedStudent(student) && !recordsById.has(id)) {
          recordsById.set(id, student);
        }
      }
      hasMore = result.pagination.hasMore;
      page += 1;
    }

    return Array.from(recordsById.values());
  }

  /**
   * Student counts are derived from complete, uniquely identified student records.
   */
  static async getStudentStats() {
    const students = await this.getStudentRecords();
    const departmentCounts = {};
    const classMembers = new Map();
    const classAliases = new Map();

    for (const cls of memoryStore.classes || []) {
      if (memoryStore.deletedClassIds?.has(cls.id)) continue;
      const id = String(cls.id || '').trim();
      const name = String(cls.name || cls.className || '').trim().toLowerCase();
      if (id) {
        classMembers.set(id, new Set());
        classAliases.set(id.toLowerCase(), id);
      }
      if (id && name) classAliases.set(name, id);
    }

    const byId = new Map(students.map((student) => [String(student.id), student]));
    for (const student of students) {
      const department = String(student.department || 'General').trim() || 'General';
      departmentCounts[department] = (departmentCounts[department] || 0) + 1;

      const classAssignmentIds = [
        ...(Array.isArray(student.classIds) ? student.classIds : []),
        ...(Array.isArray(student.class_ids) ? student.class_ids : []),
      ];
      for (const rawClassId of new Set(classAssignmentIds.map((id) => String(id).trim()).filter(Boolean))) {
        const classId = classAliases.get(rawClassId.toLowerCase());
        if (!classId || memoryStore.deletedClassIds?.has(classId)) continue;
        classMembers.get(classId).add(String(student.id));
      }
    }

    for (const cls of memoryStore.classes || []) {
      if (memoryStore.deletedClassIds?.has(cls.id)) continue;
      const classId = String(cls.id || '').trim();
      if (!classId) continue;
      const memberIds = [
        ...(Array.isArray(cls.studentIds) ? cls.studentIds : []),
        ...(Array.isArray(cls.student_ids) ? cls.student_ids : []),
        ...(Array.isArray(cls.data?.studentIds) ? cls.data.studentIds : []),
        ...(Array.isArray(cls.data?.student_ids) ? cls.data.student_ids : []),
      ];
      for (const rawStudentId of memberIds) {
        const studentId = String(rawStudentId).trim();
        const student = byId.get(studentId);
        const hasStudentClassAssignments = Array.isArray(student?.classIds) || Array.isArray(student?.class_ids);
        if (student && !hasStudentClassAssignments) classMembers.get(classId).add(studentId);
      }
    }

    const byClass = Object.fromEntries(
      Array.from(classMembers, ([classId, members]) => [classId, members.size])
    );
    const total = students.length;
    const active = students.filter((student) => this.isActiveStudent(student)).length;

    return {
      total,
      active,
      inactive: total - active,
      byDepartment: departmentCounts,
      byClass,
    };
  }
}

// Automatically audit on import
UserService.auditAndMergeDuplicateEmails().catch((err) => {
  logger.warn('[UserService] Initial duplicate email audit error:', err.message);
});
