import { SupabaseClient, User as SupabaseAuthUser } from '@supabase/supabase-js';
import { io as createSocketClient } from 'socket.io-client';
import { compressAvatarImage } from '../utils/imageCompressor';
import { deduplicateStudentUsersById, deduplicateUsers, isStudentUser, isDeletedStudentUser } from '../utils/classUtils';
import { isCandidateSessionCompleted } from '../utils/submissionUtils';
import {
  supabase,
  isSupabaseClientConfigured as isSupabaseConfigured,
  safeGetSession,
  safeGetUser,
  refreshSupabaseSession,
  validateRlsPolicy,
  validateCoreRlsPolicies,
} from './supabase';
import { supabaseSyncLogger } from './supabaseSyncLogger';
import { clientWriteQueue } from './clientWriteQueue';
import { deleteResource, DeletableResource, bulkDeleteQuestionsApi, BulkDeleteQuestionsResult } from './api';
export type { BulkDeleteQuestionsResult };
export { clientWriteQueue };
export {
  supabase,
  isSupabaseConfigured,
  safeGetSession,
  safeGetUser,
  refreshSupabaseSession,
  validateRlsPolicy,
  validateCoreRlsPolicies,
  supabaseSyncLogger,
};

type SupabaseAuthError = {
  message?: string;
  code?: string;
  status?: number;
};

function getSupabaseAuthError(error: SupabaseAuthError | null | undefined): Error & SupabaseAuthError {
  const authError = new Error(error?.message || 'Supabase authentication failed.') as Error & SupabaseAuthError;
  authError.code = error?.code;
  authError.status = error?.status;
  return authError;
}
import {
  Assessment,
  AuditLog,
  CandidateSession,
  TestAttempt,
  Classroom,
  Department,
  FacultyReview,
  Institution,
  ProctoringEvent,
  Question,
  Result,
  Submission,
  SystemSettings,
  FacultySettings,
  StudentSettings,
  User,
  UserRole,
} from '../types';
import {
  DEMO_USERS,
  INITIAL_ASSESSMENTS,
  INITIAL_AUDIT_LOGS,
  INITIAL_CLASSES,
  INITIAL_DEPARTMENTS,
  INITIAL_INSTITUTIONS,
  INITIAL_QUESTIONS,
  INITIAL_SESSIONS,
  INITIAL_SUBMISSIONS,
} from '../data/seedData';

// Clean plain object utility
function cleanObject<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(cleanObject) as unknown as T;
  }
  const cleaned: Record<string, any> = {};
  for (const key of Object.keys(obj)) {
    const val = (obj as Record<string, any>)[key];
    if (val !== undefined) {
      cleaned[key] = cleanObject(val);
    }
  }
  return cleaned as T;
}

// Local Storage & In-Memory Store for instantaneous UI responsiveness and offline resilience
const STORAGE_KEYS = {
  USERS: 'codeguard_db_users',
  CLASSES: 'codeguard_db_classes',
  DEPARTMENTS: 'codeguard_db_departments',
  ASSESSMENTS: 'codeguard_db_assessments',
  QUESTIONS: 'codeguard_db_questions',
  SESSIONS: 'codeguard_db_sessions',
  SUBMISSIONS: 'codeguard_db_submissions',
  RESULTS: 'codeguard_db_results',
  AUDIT_LOGS: 'codeguard_db_audit_logs',
  FACULTY_REVIEWS: 'codeguard_db_faculty_reviews',
  PROCTOR_EVENTS: 'codeguard_db_proctor_events',
  INSTITUTIONS: 'codeguard_db_institutions',
  SYSTEM_SETTINGS: 'codeguard_db_sys_settings',
  FACULTY_SETTINGS: 'codeguard_db_fac_settings',
  STUDENT_SETTINGS: 'codeguard_db_stu_settings',
  CURRENT_USER: 'codeguard_current_user',
};
const LEGACY_DEMO_ASSESSMENT_IDS = new Set(['test-demo-01', 'test-demo-02', 'test-01', 'test-02']);
const LEGACY_DEMO_QUESTION_IDS = new Set([
  'q-1', 'q-2', 'q-3', 'q-4', 'q-5', 'q-6', 'q-7', 'q-8', 'q-9', 'q-10',
  'q-01', 'q-02', 'q-03', 'q-04'
]);
const LEGACY_DEMO_CLASS_IDS = new Set(['cls-01', 'cls-02', 'cls-03']);
const LEGACY_DEMO_DEPARTMENT_IDS = new Set(['dept-01', 'dept-02', 'dept-03']);
const LEGACY_DEMO_USER_EMAILS = new Set([
  'alan.turing@codeguard.edu',
  'ada.lovelace@codeguard.edu',
  'alex.johnson@codeguard.edu',
  'faculty@codeguard.edu',
  'student@codeguard.edu',
  'admin@codeguard.edu',
  'cse.admin@drngpit.ac.in',
]);

export function deduplicateById<T extends { id?: string | number }>(arr: T[] | null | undefined): T[] {
  if (!Array.isArray(arr)) return [];
  const seen = new Set<string | number>();
  const unique: T[] = [];
  for (const item of arr) {
    if (!item) continue;
    const key = item.id !== undefined && item.id !== null ? String(item.id) : JSON.stringify(item);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(item);
    }
  }
  return unique;
}

export function mergeItemSmart<T extends { id?: string | number }>(existing: T | undefined, incoming: T): T {
  if (!existing) return incoming;
  if (!incoming) return existing;

  const merged: any = { ...existing };

  for (const key of Object.keys(incoming)) {
    const val = (incoming as any)[key];
    if (val !== undefined && val !== null) {
      merged[key] = val;
    }
  }

  // Candidate session specific safeguards
  if ('warningsCount' in existing || 'warningsCount' in incoming) {
    const isReset = (incoming as any).isReset || (incoming as any).warningType === 'FALSE_ALARM_CLEARED';
    if (!isReset) {
      merged.warningsCount = Math.max(Number((existing as any).warningsCount || 0), Number((incoming as any).warningsCount || 0));
    }
  }

  // Merge questionStatuses and calculate score as the sum of all submitted question marks
  if ('questionStatuses' in existing || 'questionStatuses' in incoming) {
    const qsExisting = (existing as any).questionStatuses || {};
    const qsIncoming = (incoming as any).questionStatuses || {};
    const mergedQS = { ...qsExisting, ...qsIncoming };
    (merged as any).questionStatuses = mergedQS;
    const qsSum = Object.values(mergedQS).reduce<number>((acc: number, qs: any) => acc + Number(qs?.score || 0), 0);
    if (qsSum > 0) {
      merged.score = qsSum;
    }
  } else if ('score' in existing || 'score' in incoming) {
    merged.score = Math.max(Number((existing as any).score || 0), Number((incoming as any).score || 0));
  }

  if ('codeMap' in existing && (existing as any).codeMap) {
    merged.codeMap = { ...((existing as any).codeMap || {}), ...((incoming as any).codeMap || {}) };
  }

  if ('selectedAnswers' in existing && (existing as any).selectedAnswers) {
    merged.selectedAnswers = { ...((existing as any).selectedAnswers || {}), ...((incoming as any).selectedAnswers || {}) };
  }

  if ('proctoringEvents' in existing && Array.isArray((existing as any).proctoringEvents)) {
    const existingEvents = (existing as any).proctoringEvents || [];
    const incomingEvents = (incoming as any).proctoringEvents || [];
    merged.proctoringEvents = deduplicateById([...existingEvents, ...incomingEvents]);
  }

  const terminalStates = new Set([
    'SUBMITTED',
    'AUTO_SUBMITTED',
    'TERMINATED_MALPRACTICE',
    'DISQUALIFIED',
    'COMPLETED',
    'EXPIRED',
    'CANCELLED',
    'ENDED',
    'CLOSED',
  ]);
  const existingStateUpper = String((existing as any).state || (existing as any).status || (existing as any).attempt_status || '').toUpperCase();
  const incomingStateUpper = String((incoming as any).state || (incoming as any).status || (incoming as any).attempt_status || '').toUpperCase();
  const existingCompleted = terminalStates.has(existingStateUpper) || Boolean((existing as any).completedAt || (existing as any).completed_at || (existing as any).submitted_at);
  if (existingCompleted && !terminalStates.has(incomingStateUpper)) {
    merged.state = (existing as any).state || existingStateUpper;
    merged.status = (existing as any).status || existingStateUpper;
    merged.attempt_status = (existing as any).attempt_status || existingStateUpper;
    merged.submissionStatus = (existing as any).submissionStatus || (existing as any).state || existingStateUpper;
    merged.canonical_status = (existing as any).canonical_status || 'completed';
    if ((existing as any).completedAt || (existing as any).completed_at) {
      merged.completedAt = (existing as any).completedAt || (existing as any).completed_at;
      merged.completed_at = (existing as any).completed_at || (existing as any).completedAt;
    }
  }

  return merged as T;
}

export function mergeArraySmart<T extends { id?: string | number }>(localArr: T[], incomingArr: T[]): T[] {
  if (!Array.isArray(incomingArr)) return deduplicateById(localArr);
  if (!Array.isArray(localArr) || localArr.length === 0) return deduplicateById(incomingArr);

  const localMap = new Map<string, T>();
  for (const item of localArr) {
    if (item && item.id !== undefined && item.id !== null) {
      localMap.set(String(item.id), item);
    }
  }

  const mergedList: T[] = [];
  const processedIds = new Set<string>();

  for (const incomingItem of incomingArr) {
    if (!incomingItem || incomingItem.id === undefined || incomingItem.id === null) continue;
    const idKey = String(incomingItem.id);
    const existing = localMap.get(idKey);
    const merged = mergeItemSmart(existing, incomingItem);
    mergedList.push(merged);
    processedIds.add(idKey);
  }

  for (const [idKey, localItem] of localMap.entries()) {
    if (!processedIds.has(idKey)) {
      mergedList.push(localItem);
    }
  }

  return deduplicateById(mergedList);
}

function loadStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      if (Array.isArray(fallback)) {
        return deduplicateById(fallback) as unknown as T;
      }
      return fallback;
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return deduplicateById(parsed) as unknown as T;
    }
    return parsed;
  } catch {
    return fallback;
  }
}

function saveStorage<T>(key: string, data: T): void {
  try {
    const toSave = Array.isArray(data) ? deduplicateById(data) : data;
    localStorage.setItem(key, JSON.stringify(toSave));
  } catch {}
}

export function normalizeAssessmentFields(asm: any): Assessment {
  if (!asm || typeof asm !== 'object') return asm;
  const unpacked = asm.data && typeof asm.data === 'object' ? { ...asm.data, ...asm } : { ...asm };

  const classId = unpacked.classId || unpacked.class_id || unpacked.data?.classId || unpacked.data?.class_id || '';
  const facultyId =
    unpacked.facultyId ||
    unpacked.faculty_id ||
    unpacked.creatorId ||
    unpacked.creator_id ||
    unpacked.authorId ||
    unpacked.author_id ||
    unpacked.createdBy ||
    unpacked.created_by ||
    unpacked.data?.facultyId ||
    unpacked.data?.faculty_id ||
    '';
  const durationMinutes = Number(
    unpacked.durationMinutes ||
    unpacked.duration_minutes ||
    unpacked.duration ||
    unpacked.data?.durationMinutes ||
    unpacked.data?.duration_minutes ||
    60
  );
  const questions = Array.isArray(unpacked.questions)
    ? unpacked.questions
    : Array.isArray(unpacked.data?.questions)
    ? unpacked.data.questions
    : [];
  const questionIds = Array.isArray(unpacked.questionIds)
    ? unpacked.questionIds
    : Array.isArray(unpacked.question_ids)
    ? unpacked.question_ids
    : Array.isArray(unpacked.data?.questionIds)
    ? unpacked.data.questionIds
    : questions.map((q: any) => (typeof q === 'string' ? q : q?.id)).filter(Boolean);
  const assignedClassIds = Array.isArray(unpacked.assignedClassIds)
    ? unpacked.assignedClassIds
    : Array.isArray(unpacked.class_ids)
    ? unpacked.class_ids
    : Array.isArray(unpacked.data?.assignedClassIds)
    ? unpacked.data.assignedClassIds
    : classId ? [classId] : [];
  const candidateIds = Array.isArray(unpacked.candidateIds)
    ? unpacked.candidateIds
    : Array.isArray(unpacked.candidate_ids)
    ? unpacked.candidate_ids
    : Array.isArray(unpacked.data?.candidateIds)
    ? unpacked.data.candidateIds
    : [];

  const randomizeQuestions = Boolean(
    unpacked.randomizeQuestions ?? unpacked.randomize_questions ?? unpacked.data?.randomizeQuestions ?? false
  );
  const dist = unpacked.difficultyDistribution || unpacked.difficulty_distribution || unpacked.data?.difficultyDistribution || {};
  const easyCount = Number(unpacked.easyCount ?? unpacked.easy_count ?? dist.easy ?? 0) || 0;
  const mediumCount = Number(unpacked.mediumCount ?? unpacked.medium_count ?? dist.medium ?? 0) || 0;
  const hardCount = Number(unpacked.hardCount ?? unpacked.hard_count ?? dist.hard ?? 0) || 0;
  const totalQuestionsCount =
    randomizeQuestions && (easyCount + mediumCount + hardCount > 0)
      ? easyCount + mediumCount + hardCount
      : Number(
          unpacked.totalQuestionsCount ??
          unpacked.total_questions_count ??
          unpacked.questionsPerCandidate ??
          unpacked.questions_per_candidate ??
          questionIds.length
        ) || 0;
  const questionPoolMode =
    (unpacked.questionPoolMode || unpacked.question_pool_mode || (questionIds.length > 0 ? 'CUSTOM' : 'BANK')) as 'BANK' | 'CUSTOM';
  const questionPoolIds = Array.isArray(unpacked.questionPoolIds ?? unpacked.question_pool_ids)
    ? (unpacked.questionPoolIds ?? unpacked.question_pool_ids)
    : questionIds;

  return {
    ...unpacked,
    id: String(unpacked.id),
    title: unpacked.title || 'Untitled Assessment',
    description: unpacked.description || '',
    instructions: unpacked.instructions || '',
    classId,
    class_id: classId,
    facultyId,
    faculty_id: facultyId,
    creatorId: facultyId,
    durationMinutes,
    duration_minutes: durationMinutes,
    questions,
    questionIds,
    question_ids: questionIds,
    randomizeQuestions,
    randomize_questions: randomizeQuestions,
    easyCount,
    easy_count: easyCount,
    mediumCount,
    medium_count: mediumCount,
    hardCount,
    hard_count: hardCount,
    totalQuestionsCount,
    total_questions_count: totalQuestionsCount,
    questionsPerCandidate: totalQuestionsCount || unpacked.questionsPerCandidate,
    questionPoolMode,
    question_pool_mode: questionPoolMode,
    questionPoolIds,
    question_pool_ids: questionPoolIds,
    difficultyDistribution: {
      easy: easyCount,
      medium: mediumCount,
      hard: hardCount,
      total: totalQuestionsCount,
    },
    assignedClassIds,
    candidateIds,
    status: (unpacked.status || 'ACTIVE').toUpperCase(),
  };
}

// Initial Memory Store
const DELETED_USERS_TOMBSTONE_KEY = 'codeguard_deleted_user_ids';
const DELETED_USER_TOMBSTONE_TTL_MS = 30 * 60 * 1000;

function loadDeletedUserTombstones(): Map<string, number> {
  try {
    const raw = localStorage.getItem(DELETED_USERS_TOMBSTONE_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw);
    const now = Date.now();
    const map = new Map<string, number>();
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (Array.isArray(entry) && entry[0]) {
          const ts = Number(entry[1] || 0);
          if (!ts || now - ts < DELETED_USER_TOMBSTONE_TTL_MS) {
            map.set(String(entry[0]).trim(), ts || now);
          }
        }
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

const localDeletedUserTombstones = loadDeletedUserTombstones();

function persistDeletedUserTombstones(): void {
  try {
    const entries = Array.from(localDeletedUserTombstones.entries()).slice(-500);
    localStorage.setItem(DELETED_USERS_TOMBSTONE_KEY, JSON.stringify(entries));
  } catch {}
}

export function markUserDeletedLocally(userId: string): void {
  const trimmed = String(userId || '').trim();
  if (!trimmed) return;
  localDeletedUserTombstones.set(trimmed, Date.now());
  persistDeletedUserTombstones();
}

export function unmarkUserDeletedLocally(userId: string): void {
  const trimmed = String(userId || '').trim();
  if (!trimmed) return;
  localDeletedUserTombstones.delete(trimmed);
  persistDeletedUserTombstones();
}

export function isUserTombstonedOrDeleted(user: any): boolean {
  if (!user || typeof user !== 'object') return false;
  const trimmedId = String(user.id || '').trim();
  return Boolean(
    (trimmedId && localDeletedUserTombstones.has(trimmedId)) ||
    isDeletedStudentUser(user)
  );
}

const localFallback = <T>(seed: T): T => {
  if (import.meta.env.PROD && Array.isArray(seed)) return [] as unknown as T;
  return seed;
};
let localUsers: User[] = loadStorage(STORAGE_KEYS.USERS, localFallback(DEMO_USERS))
  .filter((u) => !LEGACY_DEMO_USER_EMAILS.has(u.email?.toLowerCase() || '') && !isUserTombstonedOrDeleted(u));
saveStorage(STORAGE_KEYS.USERS, localUsers);

let localClasses: Classroom[] = loadStorage(STORAGE_KEYS.CLASSES, localFallback(INITIAL_CLASSES))
  .filter((c) => !LEGACY_DEMO_CLASS_IDS.has(c.id));
saveStorage(STORAGE_KEYS.CLASSES, localClasses);

let localDepartments: Department[] = loadStorage(STORAGE_KEYS.DEPARTMENTS, localFallback(INITIAL_DEPARTMENTS))
  .filter((d) => !LEGACY_DEMO_DEPARTMENT_IDS.has(d.id));
saveStorage(STORAGE_KEYS.DEPARTMENTS, localDepartments);

let localAssessments: Assessment[] = loadStorage(STORAGE_KEYS.ASSESSMENTS, localFallback(INITIAL_ASSESSMENTS))
  .filter((assessment) => !LEGACY_DEMO_ASSESSMENT_IDS.has(assessment.id))
  .map(normalizeAssessmentFields);
saveStorage(STORAGE_KEYS.ASSESSMENTS, localAssessments);

let localQuestions: Question[] = loadStorage(STORAGE_KEYS.QUESTIONS, localFallback(INITIAL_QUESTIONS))
  .filter((q) => !LEGACY_DEMO_QUESTION_IDS.has(q.id));
saveStorage(STORAGE_KEYS.QUESTIONS, localQuestions);

let localSessions: CandidateSession[] = loadStorage(STORAGE_KEYS.SESSIONS, localFallback(INITIAL_SESSIONS))
  .map(normalizeSessionFields)
  .filter(isValidFrontendSession);
let localSubmissions: Submission[] = loadStorage(STORAGE_KEYS.SUBMISSIONS, localFallback(INITIAL_SUBMISSIONS));
let localResults: Result[] = loadStorage(STORAGE_KEYS.RESULTS, []);
let localAuditLogs: AuditLog[] = loadStorage(STORAGE_KEYS.AUDIT_LOGS, INITIAL_AUDIT_LOGS);
let localFacultyReviews: FacultyReview[] = loadStorage(STORAGE_KEYS.FACULTY_REVIEWS, []);
let localProctorEvents: ProctoringEvent[] = loadStorage(STORAGE_KEYS.PROCTOR_EVENTS, []);
let localInstitutions: Institution[] = loadStorage(STORAGE_KEYS.INSTITUTIONS, INITIAL_INSTITUTIONS);

// Subscriptions Registry
type SubCallback<T> = (data: T) => void;
const listeners = {
  users: new Set<SubCallback<User[]>>(),
  classes: new Set<SubCallback<Classroom[]>>(),
  departments: new Set<SubCallback<Department[]>>(),
  assessments: new Set<SubCallback<Assessment[]>>(),
  questions: new Set<SubCallback<Question[]>>(),
  sessions: new Set<SubCallback<CandidateSession[]>>(),
  attempts: new Set<SubCallback<TestAttempt[]>>(),
  submissions: new Set<SubCallback<Submission[]>>(),
  results: new Set<SubCallback<Result[]>>(),
  auditLogs: new Set<SubCallback<AuditLog[]>>(),
  facultyReviews: new Set<SubCallback<FacultyReview[]>>(),
  proctorEvents: new Set<SubCallback<ProctoringEvent[]>>(),
  institutions: new Set<SubCallback<Institution[]>>(),
  systemSettings: new Set<SubCallback<SystemSettings>>(),
  facultySettings: new Set<SubCallback<FacultySettings>>(),
  studentSettings: new Set<SubCallback<StudentSettings>>(),
};

function notify<T>(listenersSet: Set<SubCallback<T>>, data: T) {
  const payload = Array.isArray(data) ? (deduplicateById(data) as unknown as T) : data;
  setTimeout(() => {
    listenersSet.forEach((cb) => {
      try {
        cb(payload);
      } catch (e) {
        console.error('[Supabase State notify error]:', e);
      }
    });
  }, 0);
}

// Helper for backend-authenticated persistence with serialized request queueing, payload auditing & concurrency control
async function persistToBackend(table: string, id: string, data: any, required = false) {
  try {
    const result = await clientWriteQueue.enqueueWrite(table, id, data, { action: 'UPSERT' });
    if (!result.success) throw new Error(result.error || `Unable to save ${table} record ${id}.`);
  } catch (err) {
    console.warn(`[persistToBackend] Unhandled write error for [${table}:${id}]:`, err);
    if (required) throw err;
  }
}

async function deleteFromBackend(table: string, id: string, required = false) {
  try {
    const validResources: Record<string, DeletableResource> = {
      users: 'users',
      students: 'students',
      faculty: 'faculty',
      classes: 'classes',
      departments: 'departments',
      institutions: 'institutions',
      questions: 'questions',
      assessments: 'assessments',
      tests: 'tests',
      testcases: 'testcases',
    };
    if (validResources[table]) {
      const result = await deleteResource(validResources[table], id);
      if (!result.success) throw new Error(`Unable to delete ${table} record ${id}.`);
    } else {
      const result = await clientWriteQueue.enqueueDelete(table, id);
      if (!result.success) throw new Error(result.error || `Unable to delete ${table} record ${id}.`);
    }
  } catch (err: any) {
    if (err?.status === 404 || err?.alreadyDeleted) {
      return;
    }
    console.warn(`[deleteFromBackend] Unhandled delete error for [${table}:${id}]:`, err);
    if (required) throw err;
  }
}

// Real-time socket sync with backend database
try {
  if (typeof window !== 'undefined') {
    const socketUrl = (import.meta.env.VITE_SOCKET_URL || window.location.origin).trim().replace(/\/$/, '');
    const syncSocket = createSocketClient(socketUrl, {
      transports: ['polling', 'websocket'],
      upgrade: true,
      rememberUpgrade: false,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
      timeout: 20000,
      auth: (callback) => {
        const token = typeof window !== 'undefined'
          ? window.localStorage.getItem('codeguard_auth_token')
          : null;
        callback({ token });
      },
    });

    syncSocket.on('db_sync_event', (event: { table: string; id?: string; ids?: string[]; data?: any; action: 'save' | 'delete' | 'clear_all' | 'clear' }) => {
      if (!event || !event.table) return;
      const { table, id, ids, data, action } = event;

      if (table === 'all') {
        fetchAndSyncAllData().catch(() => {});
        return;
      }

      if (table === 'users' || table === 'students' || table === 'faculty') {
        if (action === 'delete') {
          if (id) {
            clientWriteQueue.cancelWrites(['users', 'students', 'faculty'], String(id));
            markUserDeletedLocally(String(id));
          }
          localUsers = localUsers.filter((u) => String(u.id).trim() !== String(id || '').trim() && !isUserTombstonedOrDeleted(u));
          if (id) {
            localClasses = localClasses.map((cls) => ({
              ...cls,
              studentIds: (cls.studentIds || []).filter((sid) => sid !== id),
              staffIds: (cls.staffIds || []).filter((sid) => sid !== id),
              facultyIds: (cls.facultyIds || []).filter((sid) => sid !== id),
            }));
            saveStorage(STORAGE_KEYS.CLASSES, localClasses);
            notify(listeners.classes, localClasses);
          }
        }
        else if (action === 'clear_all' || action === 'clear') localUsers = localUsers.filter((u) => u.role === 'ADMIN');
        else if (data) {
          const incoming = (Array.isArray(data) ? data : [data])
            .map(normalizeUserFields)
            .filter((u) => !isUserTombstonedOrDeleted(u));
          localUsers = deduplicateUsers([...localUsers.filter((u) => !isUserTombstonedOrDeleted(u)), ...incoming]);
        }
        saveStorage(STORAGE_KEYS.USERS, localUsers);
        notify(listeners.users, localUsers);
      } else if (table === 'assessments' || table === 'tests') {
        if (action === 'delete') localAssessments = localAssessments.filter((a) => a.id !== id);
        else if (action === 'clear_all' || action === 'clear') localAssessments = [];
        else if (data) {
          const rawItems = Array.isArray(data) ? data : [data];
          const normalized = rawItems.map(normalizeAssessmentFields);
          localAssessments = mergeArraySmart(localAssessments, normalized);
        }
        saveStorage(STORAGE_KEYS.ASSESSMENTS, localAssessments);
        notify(listeners.assessments, localAssessments);
      } else if (table === 'questions') {
        if (action === 'delete') {
          const deletedIdsSet = new Set<string>([
            ...(id ? [String(id)] : []),
            ...(Array.isArray(ids) ? ids.map(String) : []),
          ]);
          if (deletedIdsSet.size > 0) {
            localQuestions = localQuestions.filter((q) => !deletedIdsSet.has(String(q.id)));
          }
        }
        else if (action === 'clear_all' || action === 'clear') localQuestions = [];
        else if (data) {
          localQuestions = mergeArraySmart(localQuestions, Array.isArray(data) ? data : [data]);
        }
        saveStorage(STORAGE_KEYS.QUESTIONS, localQuestions);
        notify(listeners.questions, localQuestions);
      } else if (table === 'attempts' || table === 'sessions') {
        if (action === 'delete') localSessions = localSessions.filter((s) => s.id !== id);
        else if (action === 'clear_all' || action === 'clear') localSessions = [];
        else if (data) {
          const normalized = (Array.isArray(data) ? data : [data])
            .map(normalizeSessionFields)
            .filter(isValidFrontendSession);
          localSessions = mergeArraySmart(localSessions.filter(isValidFrontendSession), normalized);
        }
        saveStorage(STORAGE_KEYS.SESSIONS, localSessions);
        notify(listeners.sessions, localSessions);
        notify(listeners.attempts, localSessions as unknown as TestAttempt[]);
      } else if (table === 'submissions') {
        if (action === 'delete') localSubmissions = localSubmissions.filter((s) => s.id !== id);
        else if (action === 'clear_all' || action === 'clear') localSubmissions = [];
        else if (data) {
          localSubmissions = mergeArraySmart(localSubmissions, Array.isArray(data) ? data : [data]);
        }
        saveStorage(STORAGE_KEYS.SUBMISSIONS, localSubmissions);
        notify(listeners.submissions, localSubmissions);
      } else if (table === 'results') {
        if (action === 'delete') localResults = localResults.filter((r) => r.id !== id);
        else if (action === 'clear_all' || action === 'clear') localResults = [];
        else if (data) {
          localResults = mergeArraySmart(localResults, Array.isArray(data) ? data : [data]);
        }
        saveStorage(STORAGE_KEYS.RESULTS, localResults);
        notify(listeners.results, localResults);
      } else if (table === 'classes') {
        if (action === 'delete') localClasses = localClasses.filter((c) => c.id !== id);
        else if (action === 'clear_all' || action === 'clear') localClasses = [];
        else if (data) {
          localClasses = mergeArraySmart(localClasses, Array.isArray(data) ? data : [data]);
        }
        saveStorage(STORAGE_KEYS.CLASSES, localClasses);
        notify(listeners.classes, localClasses);
      } else if (table === 'departments') {
        if (action === 'delete') localDepartments = localDepartments.filter((d) => d.id !== id);
        else if (action === 'clear_all' || action === 'clear') localDepartments = [];
        else if (data) {
          localDepartments = mergeArraySmart(localDepartments, Array.isArray(data) ? data : [data]);
        }
        saveStorage(STORAGE_KEYS.DEPARTMENTS, localDepartments);
        notify(listeners.departments, localDepartments);
      } else if (table === 'institutions') {
        if (action === 'delete') localInstitutions = localInstitutions.filter((i) => i.id !== id);
        else if (action === 'clear_all' || action === 'clear') localInstitutions = [];
        else if (data) {
          localInstitutions = mergeArraySmart(localInstitutions, Array.isArray(data) ? data : [data]);
        }
        saveStorage(STORAGE_KEYS.INSTITUTIONS, localInstitutions);
        notify(listeners.institutions, localInstitutions);
      } else if (table === 'audit_logs' || table === 'auditLogs') {
        if (action === 'clear_all' || action === 'clear') localAuditLogs = [];
        else if (action === 'delete') localAuditLogs = localAuditLogs.filter((l) => l.id !== id);
        else if (data) {
          localAuditLogs = mergeArraySmart(localAuditLogs, Array.isArray(data) ? data : [data]);
        }
        saveStorage(STORAGE_KEYS.AUDIT_LOGS, localAuditLogs);
        notify(listeners.auditLogs, localAuditLogs);
      } else if (table === 'system_settings' || table === 'systemSettings') {
        if (data) {
          localSystemSettings = cleanObject(data);
          saveStorage(STORAGE_KEYS.SYSTEM_SETTINGS, localSystemSettings);
          notify(listeners.systemSettings, localSystemSettings);
        }
      } else if (table === 'faculty_settings' || table === 'facultySettings') {
        if (data) {
          localFacultySettings = cleanObject(data);
          saveStorage(STORAGE_KEYS.FACULTY_SETTINGS, localFacultySettings);
          notify(listeners.facultySettings, localFacultySettings);
        }
      } else if (table === 'student_settings' || table === 'studentSettings') {
        if (data) {
          localStudentSettings = cleanObject(data);
          saveStorage(STORAGE_KEYS.STUDENT_SETTINGS, localStudentSettings);
          notify(listeners.studentSettings, localStudentSettings);
        }
      }
    });
  }
} catch (e) {
  console.warn('[Realtime Socket Sync Init Warn]:', e);
}

let isAssessmentActiveFlag = false;

export function setAssessmentActiveState(active: boolean): void {
  isAssessmentActiveFlag = active;
  if (typeof window !== 'undefined') {
    if (active) {
      sessionStorage.setItem('codeexam_active_assessment_active', 'true');
    } else {
      sessionStorage.removeItem('codeexam_active_assessment_active');
    }
  }
}

export function isAssessmentActive(): boolean {
  if (isAssessmentActiveFlag) return true;
  if (typeof window !== 'undefined') {
    return sessionStorage.getItem('codeexam_active_assessment_active') === 'true';
  }
  return false;
}

function resolveFrontendApiBase(): string {
  const raw = (import.meta.env.VITE_API_URL || '').trim().replace(/\/$/, '');
  if (!raw || typeof window === 'undefined') return raw;
  if (
    window.location.protocol === 'https:' &&
    raw.startsWith('http://') &&
    !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(raw)
  ) {
    return raw.replace(/^http:\/\//i, 'https://');
  }
  return raw;
}

export const API_BASE = resolveFrontendApiBase();

export function isValidFrontendSession(raw: any): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const id = String(raw.id || '').trim();
  if (!id) return false;
  if (/^(evt-|res-|log-|setting-)/i.test(id)) return false;
  if (raw.isProctoringEvent || raw.isResultRecord || raw.isAuditLog || raw.isSystemSetting || raw.type === 'PROCTORING_EVENT') {
    return false;
  }
  return true;
}

export function normalizeSessionFields(raw: any): CandidateSession {
  if (!raw || typeof raw !== 'object') return raw;
  const unpacked = raw.data && typeof raw.data === 'object' ? { ...raw.data, ...raw } : raw;
  const assessmentId = unpacked.assessmentId || unpacked.test_id || unpacked.assessment_id || '';
  const candidateId = unpacked.candidateId || unpacked.student_id || unpacked.studentId || unpacked.candidate_id || '';
  const candidateEmail = (unpacked.candidateEmail || unpacked.student_email || unpacked.candidate_email || '').trim().toLowerCase() || undefined;
  const attemptNumber = Math.max(1, Number(unpacked.attemptNumber ?? unpacked.attempt_number ?? 1));
  const startedAt = unpacked.startedAt || unpacked.startTime || unpacked.started_at || unpacked.start_time || unpacked.created_at;
  const completedAt = unpacked.completedAt || unpacked.completed_at || unpacked.submitted_at || unpacked.submissionTime || undefined;
  const submittedAt = unpacked.submitted_at || unpacked.completed_at || unpacked.completedAt || unpacked.submissionTime || undefined;

  const terminalSet = new Set([
    'SUBMITTED',
    'AUTO_SUBMITTED',
    'TERMINATED_MALPRACTICE',
    'DISQUALIFIED',
    'EXPIRED',
    'COMPLETED',
    'CLOSED',
    'ENDED',
  ]);
  const stateUpper = String(unpacked.state || unpacked.status || unpacked.attempt_status || unpacked.submissionStatus || 'ACTIVE').toUpperCase();
  const isTerminal =
    Boolean(completedAt || submittedAt) ||
    terminalSet.has(stateUpper) ||
    terminalSet.has(String(unpacked.status || '').toUpperCase()) ||
    terminalSet.has(String(unpacked.attempt_status || '').toUpperCase()) ||
    terminalSet.has(String(unpacked.submissionStatus || '').toUpperCase());

  const resolvedState = isTerminal
    ? (terminalSet.has(String(unpacked.state || '').toUpperCase())
        ? String(unpacked.state).toUpperCase()
        : terminalSet.has(String(unpacked.status || '').toUpperCase())
        ? String(unpacked.status).toUpperCase()
        : terminalSet.has(String(unpacked.attempt_status || '').toUpperCase())
        ? String(unpacked.attempt_status).toUpperCase()
        : 'SUBMITTED')
    : (unpacked.state || (stateUpper === 'IN_PROGRESS' ? 'ACTIVE' : stateUpper));

  return {
    ...unpacked,
    assessmentId,
    test_id: assessmentId,
    assessment_id: assessmentId,
    candidateId,
    studentId: candidateId,
    student_id: candidateId,
    ...(candidateEmail ? { candidateEmail, student_email: candidateEmail } : {}),
    attemptNumber,
    attempt_number: attemptNumber,
    state: resolvedState,
    status: unpacked.status || resolvedState,
    attempt_status: unpacked.attempt_status || (isTerminal ? resolvedState : 'IN_PROGRESS'),
    submissionStatus: unpacked.submissionStatus || unpacked.attempt_status || (isTerminal ? resolvedState : 'IN_PROGRESS'),
    canonical_status: unpacked.canonical_status || (isTerminal ? (resolvedState === 'EXPIRED' && !submittedAt ? 'expired' : 'completed') : 'in_progress'),
    ...(startedAt ? { startedAt, startTime: startedAt, started_at: startedAt } : {}),
    ...(completedAt ? { completedAt, completed_at: completedAt } : {}),
    ...(submittedAt ? { submitted_at: submittedAt, submissionTime: submittedAt } : {}),
    ...(unpacked.totalPoints !== undefined || unpacked.total_marks !== undefined || unpacked.total_points !== undefined
      ? {
          totalPoints: Number(unpacked.totalPoints ?? unpacked.total_marks ?? unpacked.total_points),
          total_marks: Number(unpacked.total_marks ?? unpacked.totalPoints ?? unpacked.total_points),
        }
      : {}),
  };
}

async function fetchAllPaginatedRecords<T>(path: string, limit: number): Promise<T[]> {
  const records: T[] = [];
  const headers = typeof window !== 'undefined' ? getAuthHeaders() : undefined;
  for (let page = 1; ; page += 1) {
    const res = await fetch(`${API_BASE}${path}?page=${page}&limit=${limit}`, { headers });
    if (!res.ok) throw new Error(`${path} returned status ${res.status}`);
    const json = await res.json();
    if (!json.success || !Array.isArray(json.data)) {
      throw new Error(json.message || `The ${path} response was invalid.`);
    }
    records.push(...json.data);
    const hasMore = typeof json.pagination?.hasMore === 'boolean'
      ? json.pagination.hasMore
      : json.data.length === limit;
    if (!hasMore) return records;
  }
}

// Modular database fetching helpers to prevent monolithic /api/db/all loads
let studentFetchPromise: Promise<void> | null = null;
let studentFetchRequestedAfterFlight = false;
let classFetchPromise: Promise<void> | null = null;
let departmentFetchPromise: Promise<void> | null = null;
let classFetchRequestedAfterFlight = false;
let departmentFetchRequestedAfterFlight = false;
let isFetchingInstitutions = false;
let isFetchingAssessments = false;
let isFetchingQuestions = false;
let isFetchingSessions = false;
let isFetchingSubmissions = false;

export function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const token = typeof window !== 'undefined' ? localStorage.getItem('codeguard_auth_token') : null;
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const cur = getLocalStoredUser();
  if (cur?.id) {
    headers['x-user-id'] = cur.id;
    if (cur.role) headers['x-user-role'] = cur.role;
    if (cur.institutionId) headers['x-user-institution'] = cur.institutionId;
  }
  return headers;
}

export async function ensureAuthToken(): Promise<string | null> {
  if (typeof window === 'undefined') return null;

  let currentToken = localStorage.getItem('codeguard_auth_token');
  if (currentToken) {
    try {
      const parts = currentToken.split('.');
      if (parts.length === 3) {
        const payload = JSON.parse(atob(parts[1]));
        const nowSec = Math.floor(Date.now() / 1000);
        if (payload.exp && payload.exp > nowSec + 60) {
          return currentToken;
        }
      }
    } catch {}
  }

  // Token is missing, invalid, or expiring soon. Try Supabase session first,
  // then backend token exchange if authenticated.
  if (supabase) {
    try {
      const { data } = await supabase.auth.getSession();
      if (data?.session?.access_token) {
        const curUser = getLocalStoredUser();
        try {
          const res = await fetch(`${API_BASE}/api/auth/token`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${data.session.access_token}`,
            },
            body: JSON.stringify({
              userId: curUser?.id,
              email: curUser?.email || data.session.user?.email,
              supabaseAccessToken: data.session.access_token,
            }),
          });
          if (res.ok) {
            const json = await res.json();
            if (json.success && json.data?.token) {
              localStorage.setItem('codeguard_auth_token', json.data.token);
              return json.data.token;
            }
          }
        } catch {}
        localStorage.setItem('codeguard_auth_token', data.session.access_token);
        return data.session.access_token;
      }
    } catch {}
  }

  return currentToken;
}


export function normalizeUserFields(user: any): User {
  if (!user || typeof user !== 'object') return user;
  const unpacked = user.data && typeof user.data === 'object' ? { ...user.data, ...user } : user;
  const rawReg = unpacked.registerNumber ?? unpacked.register_number ?? unpacked.registerNo ?? unpacked.rollNumber;
  const regNumber = rawReg !== undefined && rawReg !== null ? String(rawReg).trim() : '';
  const canonicalClassIds = Array.isArray(unpacked.class_ids)
    ? unpacked.class_ids
    : Array.isArray(unpacked.classIds)
    ? unpacked.classIds
    : null;
  const legacyClassIds = [
    unpacked.data?.classIds,
    unpacked.data?.class_ids,
  ].filter(Array.isArray).flat();
  const hasClassAssignments = canonicalClassIds !== null ||
    Array.isArray(unpacked.data?.classIds) ||
    Array.isArray(unpacked.data?.class_ids);
  const classIds = Array.from(new Set((canonicalClassIds ?? legacyClassIds).map(String)));

  return {
    ...unpacked,
    registerNumber: regNumber,
    registerNo: regNumber,
    register_number: regNumber,
    ...(hasClassAssignments ? { classIds, class_ids: classIds } : {}),
    email: unpacked.email ? String(unpacked.email).trim().toLowerCase() : '',
  };
}

export function normalizeClassFields(cls: any): Classroom {
  if (!cls || typeof cls !== 'object') return cls;
  const unpacked = cls.data && typeof cls.data === 'object' ? { ...cls.data, ...cls } : cls;
  const studentIds = Array.from(new Set([
    ...(Array.isArray(unpacked.studentIds) ? unpacked.studentIds : []),
    ...(Array.isArray(unpacked.student_ids) ? unpacked.student_ids : []),
    ...(Array.isArray(unpacked.data?.studentIds) ? unpacked.data.studentIds : []),
    ...(Array.isArray(unpacked.data?.student_ids) ? unpacked.data.student_ids : []),
  ].map(String)));
  const staffIds = Array.isArray(unpacked.staffIds)
    ? unpacked.staffIds
    : Array.isArray(unpacked.staff_ids)
    ? unpacked.staff_ids
    : [];
  const facultyIds = Array.isArray(unpacked.facultyIds)
    ? unpacked.facultyIds
    : Array.isArray(unpacked.faculty_ids)
    ? unpacked.faculty_ids
    : staffIds;

  return {
    ...unpacked,
    studentIds,
    student_ids: studentIds,
    staffIds,
    staff_ids: staffIds,
    facultyIds,
    faculty_ids: facultyIds,
  };
}

export async function fetchModularStudents(): Promise<void> {
  if (isAssessmentActive()) return;
  if (studentFetchPromise) {
    studentFetchRequestedAfterFlight = true;
    return studentFetchPromise;
  }
  const fetchPromise = (async () => {
    do {
      studentFetchRequestedAfterFlight = false;
      try {
        const records = await fetchAllPaginatedRecords<any>('/api/students', 1000);
        const serverStudents = records.map(normalizeUserFields).filter((u) => !isUserTombstonedOrDeleted(u));
        const nonStudents = localUsers.filter((user) => !isStudentUser(user) && !isUserTombstonedOrDeleted(user));
        localUsers = [
          ...deduplicateUsers(nonStudents),
          ...deduplicateStudentUsersById(serverStudents),
        ];
        saveStorage(STORAGE_KEYS.USERS, localUsers);
        notify(listeners.users, localUsers);
      } catch (err) {
        console.warn('[Modular Fetch Exception]: /api/students failed', err);
      }
    } while (studentFetchRequestedAfterFlight && !isAssessmentActive());
  })();
  studentFetchPromise = fetchPromise;

  try {
    await fetchPromise;
  } finally {
    if (studentFetchPromise === fetchPromise) studentFetchPromise = null;
  }
}

export async function refreshStudentsFromDatabase(): Promise<User[]> {
  await fetchModularStudents();
  return deduplicateStudentUsersById(localUsers.filter(isStudentUser));
}
export async function fetchStudentStats(): Promise<{
  total: number;
  active: number;
  inactive: number;
  byDepartment: Record<string, number>;
  byClass: Record<string, number>;
} | null> {
  try {
    const res = await fetch(`${API_BASE}/api/students/stats`, {
      headers: typeof window !== 'undefined' ? getAuthHeaders() : undefined,
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (json.success && json.data) {
      return json.data;
    }
    return null;
  } catch {
    return null;
  }
}


export async function fetchModularFaculty(): Promise<void> {
  if (isAssessmentActive()) return;
  try {
    const records = await fetchAllPaginatedRecords<any>('/api/faculty', 500);
    const serverFaculty = records.map(normalizeUserFields).filter((u: User) => !isUserTombstonedOrDeleted(u));
    const nonFaculty = localUsers.filter((u) => String(u.role).toUpperCase() !== 'FACULTY' && !isUserTombstonedOrDeleted(u));
    localUsers = deduplicateUsers([...nonFaculty, ...serverFaculty]);
    saveStorage(STORAGE_KEYS.USERS, localUsers);
    notify(listeners.users, localUsers);
  } catch (err) {
    console.warn('[Modular Fetch Exception]: /api/faculty failed', err);
  }
}

export async function fetchModularClasses(): Promise<void> {
  if (isAssessmentActive()) return;
  if (classFetchPromise) {
    classFetchRequestedAfterFlight = true;
    return classFetchPromise;
  }
  const fetchPromise = (async () => {
    do {
      classFetchRequestedAfterFlight = false;
      try {
        const classes = await fetchAllPaginatedRecords<any>('/api/classes', 500);
        const serverClasses = classes.map(normalizeClassFields);
        localClasses = deduplicateById(serverClasses.filter((c: any) => !LEGACY_DEMO_CLASS_IDS.has(c.id)));
        saveStorage(STORAGE_KEYS.CLASSES, localClasses);
        notify(listeners.classes, localClasses);
      } catch (err) {
        console.warn('[Modular Fetch Exception]: /api/classes failed', err);
      }
    } while (classFetchRequestedAfterFlight && !isAssessmentActive());
  })();
  classFetchPromise = fetchPromise;
  try {
    await fetchPromise;
  } finally {
    if (classFetchPromise === fetchPromise) classFetchPromise = null;
  }
}

export async function fetchModularDepartments(): Promise<void> {
  if (isAssessmentActive()) return;
  if (departmentFetchPromise) {
    departmentFetchRequestedAfterFlight = true;
    return departmentFetchPromise;
  }
  const fetchPromise = (async () => {
    do {
      departmentFetchRequestedAfterFlight = false;
      try {
        const departments = await fetchAllPaginatedRecords<any>('/api/departments', 100);
        localDepartments = deduplicateById(departments.filter((d: any) => !LEGACY_DEMO_DEPARTMENT_IDS.has(d.id)));
        saveStorage(STORAGE_KEYS.DEPARTMENTS, localDepartments);
        notify(listeners.departments, localDepartments);
      } catch (err) {
        console.warn('[Modular Fetch Exception]: /api/departments failed', err);
      }
    } while (departmentFetchRequestedAfterFlight && !isAssessmentActive());
  })();
  departmentFetchPromise = fetchPromise;
  try {
    await fetchPromise;
  } finally {
    if (departmentFetchPromise === fetchPromise) departmentFetchPromise = null;
  }
}

export async function fetchModularInstitutions(): Promise<void> {
  if (isAssessmentActive() || isFetchingInstitutions) return;
  isFetchingInstitutions = true;
  try {
    const res = await fetch(`${API_BASE}/api/institutions?limit=50`);
    if (!res.ok) return;
    const json = await res.json();
    if (json.success && Array.isArray(json.data)) {
      localInstitutions = deduplicateById(json.data);
      saveStorage(STORAGE_KEYS.INSTITUTIONS, localInstitutions);
      notify(listeners.institutions, localInstitutions);
    }
  } catch (err) {
    console.warn('[Modular Fetch Exception]: /api/institutions failed', err);
  } finally {
    isFetchingInstitutions = false;
  }
}

export async function fetchModularAssessments(): Promise<void> {
  if (isAssessmentActive() || isFetchingAssessments) return;
  isFetchingAssessments = true;
  try {
    if (typeof window !== 'undefined' && getLocalStoredUser()) {
      await ensureAuthToken().catch(() => null);
    }
    const headers = typeof window !== 'undefined' ? getAuthHeaders() : undefined;
    const res = await fetch(`${API_BASE}/api/tests?limit=500`, { headers });
    if (!res.ok) return;
    const json = await res.json();
    if (json.success && Array.isArray(json.data)) {
      const validServerAssessments = json.data
        .filter((a: any) => !a.is_deleted && a.status !== 'DELETED' && !LEGACY_DEMO_ASSESSMENT_IDS.has(a.id))
        .map(normalizeAssessmentFields);
      localAssessments = deduplicateById(validServerAssessments);
      saveStorage(STORAGE_KEYS.ASSESSMENTS, localAssessments);
      notify(listeners.assessments, localAssessments);
    }
  } catch (err) {
    console.warn('[Modular Fetch Exception]: /api/tests failed', err);
  } finally {
    isFetchingAssessments = false;
  }
}

export async function fetchModularQuestions(): Promise<void> {
  if (isAssessmentActive() || isFetchingQuestions) return;
  isFetchingQuestions = true;
  try {
    if (typeof window !== 'undefined' && getLocalStoredUser()) {
      await ensureAuthToken().catch(() => null);
    }
    const serverQuestions = await fetchAllPaginatedRecords<any>('/api/questions', 500);
    const validQuestions = serverQuestions
      .map((q: any) => (q?.data && typeof q.data === 'object' ? { ...q.data, ...q } : q))
      .filter((q: any) => !LEGACY_DEMO_QUESTION_IDS.has(q.id));
    localQuestions = deduplicateById(validQuestions);
    saveStorage(STORAGE_KEYS.QUESTIONS, localQuestions);
    notify(listeners.questions, localQuestions);
  } catch (err) {
    console.warn('[Modular Fetch Exception]: /api/questions failed', err);
  } finally {
    isFetchingQuestions = false;
  }
}

export async function fetchModularSessions(): Promise<void> {
  if (isAssessmentActive() || isFetchingSessions) return;
  isFetchingSessions = true;
  try {
    const cur = getLocalStoredUser();
    if (!cur) return;
    const token = await ensureAuthToken().catch(() => null);
    if (!token && (typeof window === "undefined" || !localStorage.getItem("codeguard_auth_token"))) {
      return;
    }
    const isStudent = isStudentUser(cur);
    const endpoint = isStudent && cur?.id
      ? `${API_BASE}/api/attempts?student_id=${encodeURIComponent(cur.id)}&limit=500`
      : `${API_BASE}/api/attempts?limit=500`;

    const res = await fetch(endpoint, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) return;
    const json = await res.json();
    if (json.success && Array.isArray(json.data)) {
      const normalizedData = json.data
        .map(normalizeSessionFields)
        .filter(isValidFrontendSession);
      if (isStudent && cur?.id) {
        const curEmail = (cur.email || '').trim().toLowerCase();
        const studentOnly = normalizedData.filter(
          (s: any) =>
            s.candidateId === cur.id ||
            s.student_id === cur.id ||
            s.studentId === cur.id ||
            (curEmail && (s.candidateEmail?.toLowerCase() === curEmail || s.student_email?.toLowerCase() === curEmail))
        );
        localSessions = mergeArraySmart(
          localSessions.filter((s: any) =>
            s.candidateId === cur.id ||
            s.student_id === cur.id ||
            s.studentId === cur.id ||
            (curEmail && (s.candidateEmail?.toLowerCase() === curEmail || s.student_email?.toLowerCase() === curEmail))
          ),
          studentOnly
        );
      } else {
        localSessions = mergeArraySmart(localSessions, normalizedData);
      }
      saveStorage(STORAGE_KEYS.SESSIONS, localSessions);
      notify(listeners.sessions, localSessions);
      notify(listeners.attempts, localSessions as any);
    }
  } catch (err) {
    console.warn('[Modular Fetch Exception]: /api/attempts failed', err);
  } finally {
    isFetchingSessions = false;
  }
}

export async function fetchModularSubmissions(): Promise<void> {
  if (isAssessmentActive() || isFetchingSubmissions) return;
  isFetchingSubmissions = true;
  try {
    const cur = getLocalStoredUser();
    if (!cur) return;
    const token = await ensureAuthToken().catch(() => null);
    if (!token && (typeof window === "undefined" || !localStorage.getItem("codeguard_auth_token"))) {
      return;
    }
    const isStudent = isStudentUser(cur);
    const endpoint = isStudent && cur?.id
      ? `${API_BASE}/api/submissions?student_id=${encodeURIComponent(cur.id)}&limit=500`
      : `${API_BASE}/api/submissions?limit=500`;

    const res = await fetch(endpoint, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) return;
    const json = await res.json();
    if (json.success && Array.isArray(json.data)) {
      if (isStudent && cur?.id) {
        const studentOnly = json.data.filter(
          (s: any) =>
            s.candidateId === cur.id ||
            s.student_id === cur.id ||
            s.studentId === cur.id ||
            (cur.email && s.candidateEmail?.toLowerCase() === cur.email.toLowerCase())
        );
        localSubmissions = studentOnly;
      } else {
        localSubmissions = mergeArraySmart(localSubmissions, json.data);
      }
      saveStorage(STORAGE_KEYS.SUBMISSIONS, localSubmissions);
      notify(listeners.submissions, localSubmissions);
    }
  } catch (err) {
    console.warn('[Modular Fetch Exception]: /api/submissions failed', err);
  } finally {
    isFetchingSubmissions = false;
  }
}

// Backward-compatible trigger that only runs modular fetches instead of a monolithic /api/db/all
export async function fetchAndSyncAllData(force: boolean = false): Promise<void> {
  if (isAssessmentActive()) return;
  await Promise.allSettled([
    fetchModularStudents(),
    fetchModularFaculty(),
    fetchModularClasses(),
    fetchModularDepartments(),
    fetchModularInstitutions(),
    fetchModularAssessments(),
  ]);
}

/**
 * Bi-directional Reconciliation: Pushes local client cache + pulls server & Supabase state
 * Guarantees zero data loss between development and production environments
 */
export async function reconcileAllData(): Promise<{ success: boolean; message: string; data?: any }> {
  try {
    const payload = {
      users: localUsers,
      assessments: localAssessments,
      questions: localQuestions,
      attempts: localSessions,
      submissions: localSubmissions,
      classes: localClasses,
      departments: localDepartments,
      institutions: localInstitutions,
      systemSettings: localSystemSettings,
      facultySettings: localFacultySettings,
      studentSettings: localStudentSettings,
    };

    const res = await fetch(`${API_BASE}/api/sync/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data) {
        const d = json.data;
        if (d.users) {
          const incomingUsers = (Array.isArray(d.users) ? d.users : [d.users])
            .map(normalizeUserFields)
            .filter((u) => !isUserTombstonedOrDeleted(u));
          localUsers = mergeArraySmart(
            localUsers.filter((u) => !isUserTombstonedOrDeleted(u)),
            incomingUsers
          ).filter((u) => !isUserTombstonedOrDeleted(u));
          saveStorage(STORAGE_KEYS.USERS, localUsers);
          notify(listeners.users, localUsers);
        }
        if (d.assessments) {
          const rawAsms = Array.isArray(d.assessments) ? d.assessments : [d.assessments];
          const normalized = rawAsms.map(normalizeAssessmentFields);
          localAssessments = mergeArraySmart(localAssessments, normalized);
          saveStorage(STORAGE_KEYS.ASSESSMENTS, localAssessments);
          notify(listeners.assessments, localAssessments);
        }
        if (d.questions) { localQuestions = mergeArraySmart(localQuestions, d.questions); saveStorage(STORAGE_KEYS.QUESTIONS, localQuestions); notify(listeners.questions, localQuestions); }
        if (d.attempts || d.sessions) {
          const rawSess = d.attempts || d.sessions;
          const normalizedSess = (Array.isArray(rawSess) ? rawSess : [rawSess])
            .map(normalizeSessionFields)
            .filter(isValidFrontendSession);
          localSessions = mergeArraySmart(localSessions.filter(isValidFrontendSession), normalizedSess);
          saveStorage(STORAGE_KEYS.SESSIONS, localSessions);
          notify(listeners.sessions, localSessions);
          notify(listeners.attempts, localSessions as any);
        }
        if (d.submissions) { localSubmissions = mergeArraySmart(localSubmissions, d.submissions); saveStorage(STORAGE_KEYS.SUBMISSIONS, localSubmissions); notify(listeners.submissions, localSubmissions); }
        if (d.classes) { localClasses = mergeArraySmart(localClasses, d.classes); saveStorage(STORAGE_KEYS.CLASSES, localClasses); notify(listeners.classes, localClasses); }
        if (d.departments) { localDepartments = mergeArraySmart(localDepartments, d.departments); saveStorage(STORAGE_KEYS.DEPARTMENTS, localDepartments); notify(listeners.departments, localDepartments); }
        if (d.institutions) { localInstitutions = mergeArraySmart(localInstitutions, d.institutions); saveStorage(STORAGE_KEYS.INSTITUTIONS, localInstitutions); notify(listeners.institutions, localInstitutions); }
        if (d.systemSettings) { localSystemSettings = cleanObject(d.systemSettings); saveStorage(STORAGE_KEYS.SYSTEM_SETTINGS, localSystemSettings); notify(listeners.systemSettings, localSystemSettings); }
        if (d.facultySettings) { localFacultySettings = cleanObject(d.facultySettings); saveStorage(STORAGE_KEYS.FACULTY_SETTINGS, localFacultySettings); notify(listeners.facultySettings, localFacultySettings); }
        if (d.studentSettings) { localStudentSettings = cleanObject(d.studentSettings); saveStorage(STORAGE_KEYS.STUDENT_SETTINGS, localStudentSettings); notify(listeners.studentSettings, localStudentSettings); }
        
        return { success: true, message: json.message || 'Database synchronized successfully', data: json.data };
      }
    }
    return { success: false, message: 'Server returned error status during sync reconciliation' };
  } catch (err: any) {
    console.warn('[Reconcile Error]:', err);
    return { success: false, message: err?.message || 'Network error while reconciling database' };
  }
}

// Initial on-demand bootstrap (no periodic polling storm)
if (typeof window !== 'undefined') {
  // Perform a single initial load when application initializes
  fetchAndSyncAllData().catch(() => {});
}

// Backward-compatible error types
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errMsg = error instanceof Error ? error.message : String(error);
  console.warn(`[Supabase Service ${operationType} on ${path}]:`, errMsg);
}

// Connection test
export async function testConnection(): Promise<boolean> {
  return true;
}

// Export default Settings objects
export const DEFAULT_SYSTEM_SETTINGS: SystemSettings = {
  cameraRequired: true,
  microphoneRequired: true,
  liveFacultyMonitoring: true,
  showCameraPreviewToStudent: true,
  detectMultiplePersons: true,
  detectNoPerson: true,
  detectCameraObstruction: true,
  detectVideoFreeze: true,
  detectTabSwitch: true,
  detectWindowBlur: true,
  requireFullscreen: true,
  allowPageRefresh: true,
  allowReconnect: true,
  allowPauseAssessment: true,
  maxPauseDurationMinutes: 15,
  maxPausesAllowedPerCandidate: 3,
  maxWarnings: 5,
  autoSubmitOnWarningLimit: true,
  allowedLanguages: ['python', 'javascript', 'java', 'cpp', 'c'],
  assessmentDuration: 60,
  questionNavigation: true,
  randomizeQuestions: false,
  videoRetentionDays: 30,
  autoPurgeExpiredVideos: true,
  codeExecutionTimeoutSec: 10,
  strictIpLock: false,
  watermarkStudentId: true,
  sessionTimeoutMinutes: 60,
  showResultsToStudents: false,
  recordScreenRecording: true,
  updatedAt: new Date().toISOString(),
  updatedBy: 'SYSTEM_INIT',
};

export const DEFAULT_FACULTY_SETTINGS: FacultySettings = {
  defaultEnableCamera: true,
  defaultEnableMicrophone: true,
  defaultDurationMinutes: 60,
  defaultPassingScore: 50,
  defaultRandomizeQuestions: false,
  defaultQuestionNavigation: true,
  allowPartialMarking: true,
  defaultShowSolutionsImmediately: false,
  defaultShowResultsToStudents: false,
  defaultAllowPauseAssessment: true,
  defaultMaxPauseDurationMinutes: 15,
  liveGridDensity: 'comfortable',
  alertSoundOnWarning: true,
  highRiskThresholdScore: 70,
  liveFeedRefreshRateSec: 5,
  diffViewMode: 'split',
  plagiarismThresholdPercent: 80,
  aiFeedbackEnabled: true,
  emailReportOnCompletion: false,
  updatedAt: new Date().toISOString(),
  updatedBy: 'SYSTEM_INIT',
};

export const DEFAULT_STUDENT_SETTINGS: StudentSettings = {
  editorTheme: 'vs-dark',
  fontSize: 14,
  tabSize: 2,
  keybindings: 'standard',
  enableAutocomplete: true,
  showLineNumbers: true,
  wordWrap: true,
  autoSaveIntervalSec: 30,
  cameraPipPosition: 'bottom-right',
  cameraPipSize: 'small',
  enableAudioWarningBeep: true,
  highContrastMode: false,
  fontFamily: 'monospace',
  bandwidthSaverMode: false,
  preferredLanguage: 'python',
  updatedAt: new Date().toISOString(),
  updatedBy: 'SYSTEM_INIT',
};

// Authentication state & local user session helpers
export function getLocalStoredUser(): User | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.CURRENT_USER);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function setLocalStoredUser(user: User | null): void {
  try {
    const prev = getLocalStoredUser();
    if (user) {
      localStorage.setItem(STORAGE_KEYS.CURRENT_USER, JSON.stringify(user));
      if (prev && prev.id !== user.id) {
        localSessions = [];
        localSubmissions = [];
        localResults = [];
        saveStorage(STORAGE_KEYS.SESSIONS, []);
        saveStorage(STORAGE_KEYS.SUBMISSIONS, []);
        saveStorage(STORAGE_KEYS.RESULTS, []);
        notify(listeners.sessions, []);
        notify(listeners.submissions, []);
        notify(listeners.results, []);
      }
    } else {
      localStorage.removeItem(STORAGE_KEYS.CURRENT_USER);
      localStorage.removeItem('codeguard_auth_token');
      localSessions = [];
      localSubmissions = [];
      localResults = [];
      saveStorage(STORAGE_KEYS.SESSIONS, []);
      saveStorage(STORAGE_KEYS.SUBMISSIONS, []);
      saveStorage(STORAGE_KEYS.RESULTS, []);
      notify(listeners.sessions, []);
      notify(listeners.submissions, []);
      notify(listeners.results, []);
    }
  } catch {}
}

export async function ensureAuth(): Promise<User | null> {
  return getLocalStoredUser();
}

// Authentication Implementation (Supabase Auth + Database Profile Sync)
export async function loginWithEmailPassword(identifier: string, pass: string): Promise<User> {
  const rawIdentifier = identifier.trim();
  const trimmed = rawIdentifier.toLowerCase();
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
  let supabaseAuthError: (Error & SupabaseAuthError) | null = null;

  // Attempt backend login first to obtain JWT token and authoritative user profile
  let backendResponded = false;
  try {
    const res = await fetch(`${API_BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: rawIdentifier, email: trimmed, password: pass }),
    });
    backendResponded = true;
    if (res.ok) {
      const json = await res.json();
      if (json.success && json.data?.user) {
        if (json.data.token) {
          localStorage.setItem('codeguard_auth_token', json.data.token);
        }
        const { password: _p, rawPassword: _rp, tempPassword: _tp, ...cleanUser } = json.data.user;
        const userToReturn = { ...cleanUser, lastLoginAt: new Date().toISOString() };
        setLocalStoredUser(userToReturn);
        fetchAndSyncAllData(true).catch(() => {});
        fetchModularSessions().catch(() => {});
        fetchModularSubmissions().catch(() => {});
        return userToReturn;
      }
      throw new Error('The authentication service returned an invalid response.');
    }
    const errJson = await res.json().catch(() => ({}));
    const errorCode = errJson.errorCode || errJson.error?.code;
    const message = errJson.message ||
      errJson.error?.message ||
      (typeof errJson.error === 'string' ? errJson.error : '') ||
      `The authentication service returned HTTP ${res.status}.`;
    const backendError = new Error(message);
    (backendError as Error & { code?: string; status?: number }).code = errorCode;
    (backendError as Error & { code?: string; status?: number }).status = res.status;
    throw backendError;
  } catch (backendLoginErr) {
    if (backendResponded) throw backendLoginErr;
    console.warn('[Backend Auth Login Skipped/Failed]:', backendLoginErr);
  }

  // Resolve email if user logged in with a register number or user ID
  let resolvedEmail = isEmail ? trimmed : '';
  let resolvedProfile: User | undefined = localUsers.find(
    (u) =>
      u.email?.toLowerCase() === trimmed ||
      u.id?.toLowerCase() === trimmed ||
      (u as any).registerNumber?.toLowerCase() === trimmed ||
      (u as any).username?.toLowerCase() === trimmed
  );
  if (!resolvedEmail && resolvedProfile?.email) {
    resolvedEmail = resolvedProfile.email.toLowerCase();
  }

  // Fallback: direct Supabase Auth only when the backend login endpoint is unavailable
  if (resolvedEmail && supabase) {
    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: resolvedEmail,
        password: pass,
      });
      if (error) {
        supabaseAuthError = getSupabaseAuthError(error);
      }
      if (!error && data?.user) {
        const userFromAuth: User = {
          ...(resolvedProfile || {}),
          id: resolvedProfile?.id || data.user.id,
          name: resolvedProfile?.name || data.user.user_metadata?.name || data.user.email?.split('@')[0] || 'User',
          email: data.user.email || resolvedEmail,
          role: (resolvedProfile?.role || data.user.app_metadata?.role || 'CANDIDATE') as UserRole,
          department: resolvedProfile?.department || 'Computer Science & Engineering',
          institutionId: resolvedProfile?.institutionId || 'inst-1',
          createdAt: resolvedProfile?.createdAt || data.user.created_at || new Date().toISOString(),
          status: 'ACTIVE',
        };
        const { password: _p, rawPassword: _rp, tempPassword: _tp, ...cleanAuthUser } = userFromAuth as any;
        const userWithTimestamp = { ...cleanAuthUser, lastLoginAt: new Date().toISOString() };
        localUsers = mergeArraySmart(localUsers, [userWithTimestamp]);
        saveStorage(STORAGE_KEYS.USERS, localUsers);
        setLocalStoredUser(userWithTimestamp);

        if (data.session?.access_token) {
          localStorage.setItem('codeguard_auth_token', data.session.access_token);
        }
        try {
          const tRes = await fetch(`${API_BASE}/api/auth/token`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(data.session?.access_token ? { Authorization: `Bearer ${data.session.access_token}` } : {}),
            },
            body: JSON.stringify({
              userId: userWithTimestamp.id,
              email: userWithTimestamp.email,
              supabaseAccessToken: data.session?.access_token,
            }),
          });
          if (tRes.ok) {
            const tJson = await tRes.json();
            if (tJson.data?.token) {
              localStorage.setItem('codeguard_auth_token', tJson.data.token);
            }
          }
        } catch {}

        return userWithTimestamp;
      }
    } catch (error) {
      supabaseAuthError = error instanceof Error
        ? (error as Error & SupabaseAuthError)
        : getSupabaseAuthError({ message: String(error) });
    }
  }

  if (supabaseAuthError) {
    throw supabaseAuthError;
  }
  throw new Error('Authentication failed. Please verify your email/ID and password.');
}

export async function registerWithEmailPassword(
  email: string,
  pass: string,
  name: string,
  role: UserRole = 'CANDIDATE',
  extraFields: Record<string, any> = {}
): Promise<User> {
  const trimmedEmail = email.trim().toLowerCase();

  const userId = `usr-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

  let avatar = '';
  if (extraFields.avatarBase64) {
    try {
      avatar = await compressAvatarImage(extraFields.avatarBase64);
    } catch {
      avatar = extraFields.avatarBase64;
    }
  }

  const {
    password: _ignorePass,
    rawPassword: _ignoreRawPass,
    tempPassword: _ignoreTempPass,
    ...cleanExtraFields
  } = extraFields || {};

  let registeredUser: User = {
    id: userId,
    name: name.trim(),
    email: trimmedEmail,
    role,
    avatar: avatar || cleanExtraFields.avatar || '',
    institutionId: cleanExtraFields.institutionId || 'inst-1',
    department: cleanExtraFields.department || 'Computer Science & Engineering',
    registerNumber: cleanExtraFields.registerNumber || '',
    batch: cleanExtraFields.batch || '2022-2026',
    section: cleanExtraFields.section || 'A',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...cleanExtraFields,
  };

  // The backend provisions the password hash and authoritative Supabase records.
  let registrationResponseReceived = false;
  try {
    const regRes = await fetch(`${API_BASE}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: name.trim(),
        email: trimmedEmail,
        password: pass,
        role,
        register_number: registeredUser.registerNumber,
        department: registeredUser.department,
        institution_id: registeredUser.institutionId,
      }),
    });
    registrationResponseReceived = true;
    const regJson = await regRes.json().catch(() => ({}));
    if (!regRes.ok || !regJson.success || !regJson.data?.user) {
      const errorCode = regJson.errorCode || regJson.error?.code;
      const message = regJson.message ||
        regJson.error?.message ||
        `The registration service returned HTTP ${regRes.status}.`;
      const registrationError = new Error(message);
      (registrationError as Error & { code?: string; status?: number }).code = errorCode;
      (registrationError as Error & { code?: string; status?: number }).status = regRes.status;
      throw registrationError;
    }
    if (regJson.data.token) {
      localStorage.setItem('codeguard_auth_token', regJson.data.token);
    }
    const { password: _p, rawPassword: _rp, tempPassword: _tp, ...cleanServerUser } = regJson.data.user;
    registeredUser = { ...registeredUser, ...cleanServerUser };
  } catch (err) {
    if (registrationResponseReceived) throw err;
    throw new Error('Registration service is unavailable. Please try again later.');
  }

  await saveUserToFirestore(registeredUser);
  setLocalStoredUser(registeredUser);
  return registeredUser;
}

export async function logoutUser(): Promise<void> {
  const headers = getAuthHeaders();
  setLocalStoredUser(null);
  if (typeof window !== "undefined") {
    localStorage.removeItem("codeguard_auth_token");
  }
  if (supabase) {
    try {
      await supabase.auth.signOut();
    } catch {}
  }
  try {
    await fetch(`${API_BASE}/api/auth/logout`, { method: "POST", headers }).catch(() => {});
  } catch {}
}


export async function sendPasswordResetLink(email: string): Promise<void> {
  if (supabase) {
    try {
      await supabase.auth.resetPasswordForEmail(email);
    } catch {}
  }
  console.log(`[Password Reset] Link dispatched for ${email}`);
}

export async function updateUserPassword(userId: string, newPassword: string): Promise<void> {
  if (supabase) {
    try {
      await supabase.auth.updateUser({ password: newPassword });
    } catch {}
  }

  const now = new Date().toISOString();
  let found = false;

  localUsers = localUsers.map((u) => {
    if (u.id === userId) {
      found = true;
      const { password: _p, rawPassword: _rp, tempPassword: _tp, ...rest } = u as any;
      return {
        ...rest,
        mustChangePassword: false,
        updatedAt: now,
      };
    }
    return u;
  });

  const updatedTarget = localUsers.find((u) => u.id === userId);
  if (updatedTarget) {
    saveStorage(STORAGE_KEYS.USERS, localUsers);
    notify(listeners.users, localUsers);
  }

  // Update current stored user if this is the active session
  const storedUser = getLocalStoredUser();
  if (storedUser && (storedUser.id === userId || storedUser.email?.toLowerCase() === updatedTarget?.email?.toLowerCase())) {
    const { password: _p, rawPassword: _rp, tempPassword: _tp, ...restCur } = storedUser as any;
    const updatedCur = {
      ...restCur,
      mustChangePassword: false,
      updatedAt: now,
    };
    setLocalStoredUser(updatedCur);
    if (!found) {
      localUsers = deduplicateById([updatedCur, ...localUsers]);
      saveStorage(STORAGE_KEYS.USERS, localUsers);
      notify(listeners.users, localUsers);
    }
  }

  // Sync hashed password update securely to server backend and fail loudly if rejected
  const res = await fetch(`${API_BASE}/api/users/${encodeURIComponent(userId)}/update-password`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...getAuthHeaders(),
    },
    body: JSON.stringify({ password: newPassword, newPassword }),
  });
  if (!res.ok) {
    const errJson = await res.json().catch(() => ({}));
    throw new Error(errJson.message || errJson.error?.message || `Password update failed (HTTP ${res.status}).`);
  }
}

// USERS SUBSCRIPTION & PERSISTENCE
export type Unsubscribe = () => void;

export function subscribeUsers(callback: (users: User[]) => void): Unsubscribe {
  listeners.users.add(callback);
  setTimeout(() => {
    if (listeners.users.has(callback)) callback(localUsers);
  }, 0);

  // Modular fetch for users (students & faculty)
  fetchModularStudents().catch(() => {});
  fetchModularFaculty().catch(() => {});

  return () => {
    listeners.users.delete(callback);
  };
}

export async function saveUserToFirestore(user: User): Promise<void> {
  if (isUserTombstonedOrDeleted(user)) {
    return;
  }
  const cleanedRaw = cleanObject(user) as any;
  const { password: _p, rawPassword: _rp, tempPassword: _tp, ...cleaned } = cleanedRaw;
  try {
    await persistToBackend('users', user.id, cleaned, true);
    localUsers = deduplicateById([cleaned as User, ...localUsers.filter((u) => u.id !== user.id && !isUserTombstonedOrDeleted(u))]);
    saveStorage(STORAGE_KEYS.USERS, localUsers);
    notify(listeners.users, localUsers);
    if (isStudentUser(cleaned)) {
      await Promise.all([fetchModularClasses(), fetchModularDepartments()]);
    }
  } catch (err) {
    await Promise.allSettled([fetchModularStudents(), fetchModularFaculty(), fetchModularClasses(), fetchModularDepartments()]);
    throw err;
  }
}

export async function deleteUserFromFirestore(userId: string): Promise<void> {
  const targetUser = localUsers.find((user) => user.id === userId);
  const wasStudent = Boolean(targetUser && isStudentUser(targetUser));
  const resource: DeletableResource = wasStudent ? 'students' : 'users';
  const previousUsers = [...localUsers];
  const previousClasses = [...localClasses];
  const previousAssessments = [...localAssessments];

  clientWriteQueue.cancelWrites(['users', 'students', 'faculty'], userId);
  markUserDeletedLocally(userId);

  try {
    await deleteFromBackend(resource, userId, true);
    clientWriteQueue.cancelWrites(['users', 'students', 'faculty'], userId);

    localUsers = localUsers.filter((u) => String(u.id).trim() !== String(userId).trim() && !isUserTombstonedOrDeleted(u));
    saveStorage(STORAGE_KEYS.USERS, localUsers);
    notify(listeners.users, localUsers);

    localClasses = localClasses.map((cls) => ({
      ...cls,
      studentIds: (cls.studentIds || []).filter((id) => id !== userId),
      staffIds: (cls.staffIds || []).filter((id) => id !== userId),
      facultyIds: (cls.facultyIds || []).filter((id) => id !== userId),
    }));
    saveStorage(STORAGE_KEYS.CLASSES, localClasses);
    notify(listeners.classes, localClasses);

    localAssessments = localAssessments.map((asm: any) => ({
      ...asm,
      ...(Array.isArray(asm.candidateIds) ? { candidateIds: asm.candidateIds.filter((id: string) => id !== userId) } : {}),
      ...(Array.isArray(asm.candidate_ids) ? { candidate_ids: asm.candidate_ids.filter((id: string) => id !== userId) } : {}),
    }));
    saveStorage(STORAGE_KEYS.ASSESSMENTS, localAssessments);
    notify(listeners.assessments, localAssessments);

    await Promise.allSettled([
      fetchModularStudents(),
      fetchModularFaculty(),
      fetchModularClasses(),
      fetchModularDepartments(),
      fetchModularAssessments(),
    ]);
  } catch (err) {
    unmarkUserDeletedLocally(userId);
    localUsers = previousUsers;
    localClasses = previousClasses;
    localAssessments = previousAssessments;
    saveStorage(STORAGE_KEYS.USERS, localUsers);
    saveStorage(STORAGE_KEYS.CLASSES, localClasses);
    saveStorage(STORAGE_KEYS.ASSESSMENTS, localAssessments);
    notify(listeners.users, localUsers);
    notify(listeners.classes, localClasses);
    notify(listeners.assessments, localAssessments);
    await Promise.allSettled([fetchModularStudents(), fetchModularFaculty(), fetchModularClasses(), fetchModularDepartments()]);
    throw err;
  }
}

// CLASSES SUBSCRIPTION & PERSISTENCE
export function subscribeClasses(callback: (classes: Classroom[]) => void): Unsubscribe {
  listeners.classes.add(callback);
  setTimeout(() => {
    if (listeners.classes.has(callback)) callback(localClasses);
  }, 0);

  // Modular fetch for classes
  fetchModularClasses().catch(() => {});

  return () => {
    listeners.classes.delete(callback);
  };
}

export async function saveClassToFirestore(cls: Classroom): Promise<void> {
  const cleaned = cleanObject(cls);
  localClasses = deduplicateById([cleaned, ...localClasses.filter((c) => c.id !== cls.id)]);
  saveStorage(STORAGE_KEYS.CLASSES, localClasses);
  notify(listeners.classes, localClasses);
  try {
    await persistToBackend('classes', cls.id, cleaned, true);
    await fetchModularClasses();
  } catch (err) {
    await fetchModularClasses();
    throw err;
  }
}

export async function deleteClassFromFirestore(classId: string): Promise<void> {
  localClasses = localClasses.filter((c) => c.id !== classId);
  saveStorage(STORAGE_KEYS.CLASSES, localClasses);
  notify(listeners.classes, localClasses);

  const previousUsers = localUsers;
  localUsers = localUsers.map((u) => ({
    ...u,
    classIds: (u.classIds || []).filter((id) => id !== classId),
  }));
  saveStorage(STORAGE_KEYS.USERS, localUsers);
  notify(listeners.users, localUsers);
  try {
    await deleteFromBackend('classes', classId, true);
  } catch (err) {
    localUsers = previousUsers;
    saveStorage(STORAGE_KEYS.USERS, localUsers);
    notify(listeners.users, localUsers);
    await fetchModularClasses();
    throw err;
  }
}

// DEPARTMENTS SUBSCRIPTION & PERSISTENCE
export function subscribeDepartments(callback: (depts: Department[]) => void): Unsubscribe {
  listeners.departments.add(callback);
  setTimeout(() => {
    if (listeners.departments.has(callback)) callback(localDepartments);
  }, 0);

  // Modular fetch for departments
  fetchModularDepartments().catch(() => {});

  return () => {
    listeners.departments.delete(callback);
  };
}

export async function saveDepartmentToFirestore(dept: Department): Promise<void> {
  const cleaned = cleanObject(dept);
  localDepartments = deduplicateById([cleaned, ...localDepartments.filter((d) => d.id !== dept.id)]);
  saveStorage(STORAGE_KEYS.DEPARTMENTS, localDepartments);
  notify(listeners.departments, localDepartments);
  try {
    await persistToBackend('departments', dept.id, cleaned, true);
    await fetchModularDepartments();
  } catch (err) {
    await fetchModularDepartments();
    throw err;
  }
}

export async function deleteDepartmentFromFirestore(deptId: string): Promise<void> {
  localDepartments = localDepartments.filter((d) => d.id !== deptId);
  saveStorage(STORAGE_KEYS.DEPARTMENTS, localDepartments);
  notify(listeners.departments, localDepartments);
  try {
    await deleteFromBackend('departments', deptId, true);
  } catch (err) {
    await fetchModularDepartments();
    throw err;
  }
}

// ASSESSMENTS SUBSCRIPTION & PERSISTENCE
export function subscribeAssessments(callback: (assessments: Assessment[]) => void): Unsubscribe {
  listeners.assessments.add(callback);
  setTimeout(() => {
    if (listeners.assessments.has(callback)) callback(localAssessments);
  }, 0);

  // Modular fetch for assessments
  fetchModularAssessments().catch(() => {});

  return () => {
    listeners.assessments.delete(callback);
  };
}

export async function saveAssessmentToFirestore(asm: Assessment): Promise<void> {
  const normalized = normalizeAssessmentFields(asm);
  const cleaned = cleanObject(normalized);
  await ensureAuthToken().catch(() => null);
  await persistToBackend('assessments', asm.id, cleaned, true);
  localAssessments = deduplicateById([cleaned, ...localAssessments.filter((a) => a.id !== asm.id)]);
  saveStorage(STORAGE_KEYS.ASSESSMENTS, localAssessments);
  notify(listeners.assessments, localAssessments);
}

export async function deleteAssessmentFromFirestore(asmId: string): Promise<void> {
  localAssessments = localAssessments.filter((a) => a.id !== asmId);
  saveStorage(STORAGE_KEYS.ASSESSMENTS, localAssessments);
  notify(listeners.assessments, localAssessments);

  await deleteFromBackend('assessments', asmId);
}

export async function clearAllAssessmentsAndHistory(): Promise<boolean> {
  try {
    const token = localStorage.getItem('codeguard_token');
    const response = await fetch(`${API_BASE}/api/admin/clear-assessments-history`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!response.ok) return false;

    localAssessments = [];
    localSessions = [];
    localSubmissions = [];
    localResults = [];
    localFacultyReviews = [];
    localProctorEvents = [];
    saveStorage(STORAGE_KEYS.ASSESSMENTS, []);
    saveStorage(STORAGE_KEYS.SESSIONS, []);
    saveStorage(STORAGE_KEYS.SUBMISSIONS, []);
    saveStorage(STORAGE_KEYS.RESULTS, []);
    saveStorage(STORAGE_KEYS.FACULTY_REVIEWS, []);
    saveStorage(STORAGE_KEYS.PROCTOR_EVENTS, []);
    notify(listeners.assessments, []);
    notify(listeners.sessions, []);
    notify(listeners.submissions, []);
    notify(listeners.results, []);
    notify(listeners.facultyReviews, []);
    notify(listeners.proctorEvents, []);
    return true;
  } catch {
    return false;
  }
}

// QUESTIONS SUBSCRIPTION & PERSISTENCE
export function subscribeQuestions(callback: (questions: Question[]) => void): Unsubscribe {
  listeners.questions.add(callback);
  setTimeout(() => {
    if (listeners.questions.has(callback)) callback(localQuestions);
  }, 0);

  // Modular fetch for questions
  fetchModularQuestions().catch(() => {});

  return () => {
    listeners.questions.delete(callback);
  };
}

export async function saveQuestionToFirestore(q: Question): Promise<void> {
  const cleaned = cleanObject(q);
  await ensureAuthToken().catch(() => null);
  await persistToBackend('questions', q.id, cleaned, true);
  localQuestions = deduplicateById([cleaned, ...localQuestions.filter((item) => item.id !== q.id)]);
  saveStorage(STORAGE_KEYS.QUESTIONS, localQuestions);
  notify(listeners.questions, localQuestions);
}

export async function deleteQuestionFromFirestore(qId: string): Promise<void> {
  await ensureAuthToken().catch(() => null);
  await deleteFromBackend('questions', qId, true);
  localQuestions = localQuestions.filter((q) => q.id !== qId);
  saveStorage(STORAGE_KEYS.QUESTIONS, localQuestions);
  notify(listeners.questions, localQuestions);
}

export async function bulkDeleteQuestionsFromFirestore(
  questionIds: string[]
): Promise<BulkDeleteQuestionsResult> {
  if (!Array.isArray(questionIds) || questionIds.length === 0) {
    throw new Error('Select at least one question to delete.');
  }
  await ensureAuthToken().catch(() => null);
  const result = await bulkDeleteQuestionsApi(questionIds);
  const removedIds = new Set([...result.deletedIds, ...result.notFoundIds]);
  if (removedIds.size > 0) {
    localQuestions = localQuestions.filter((q) => !removedIds.has(String(q.id)));
    saveStorage(STORAGE_KEYS.QUESTIONS, localQuestions);
    notify(listeners.questions, localQuestions);
  }
  return result;
}

// SESSIONS & ATTEMPTS SUBSCRIPTION & PERSISTENCE
export function subscribeSessions(callback: (sessions: CandidateSession[]) => void): Unsubscribe {
  listeners.sessions.add(callback);
  setTimeout(() => {
    if (listeners.sessions.has(callback)) callback(localSessions);
  }, 0);

  // Modular fetch for sessions
  fetchModularSessions().catch(() => {});

  return () => {
    listeners.sessions.delete(callback);
  };
}

export function subscribeAttempts(callback: (attempts: TestAttempt[]) => void): Unsubscribe {
  listeners.attempts.add(callback);
  setTimeout(() => {
    if (listeners.attempts.has(callback)) callback(localSessions as unknown as TestAttempt[]);
  }, 0);

  // Modular fetch for sessions
  fetchModularSessions().catch(() => {});

  return () => {
    listeners.attempts.delete(callback);
  };
}

export async function getAttemptFromFirestore(attemptId: string): Promise<TestAttempt | null> {
  const found = localSessions.find((s) => s.id === attemptId);
  return (found as unknown as TestAttempt) || null;
}

export function syncLocalSessionCache(sess: CandidateSession): CandidateSession {
  const cleaned = normalizeSessionFields(cleanObject(sess)) as CandidateSession;
  if (!isValidFrontendSession(cleaned)) return cleaned;
  localSessions = deduplicateById([cleaned, ...localSessions.filter((s) => s.id !== cleaned.id)]);
  saveStorage(STORAGE_KEYS.SESSIONS, localSessions);
  notify(listeners.sessions, localSessions);
  notify(listeners.attempts, localSessions as unknown as TestAttempt[]);
  return cleaned;
}

export function syncLocalSubmissionCache(sub: Submission): Submission {
  const cleaned = cleanObject(sub);
  localSubmissions = deduplicateById([cleaned, ...localSubmissions.filter((s) => s.id !== cleaned.id)]);
  saveStorage(STORAGE_KEYS.SUBMISSIONS, localSubmissions);
  notify(listeners.submissions, localSubmissions);
  return cleaned;
}

export async function saveAttemptToFirestore(attempt: TestAttempt | CandidateSession): Promise<void> {
  const cleaned = normalizeSessionFields(cleanObject(attempt)) as CandidateSession;
  if (!isValidFrontendSession(cleaned)) {
    console.warn('[saveAttemptToFirestore] Blocked non-session record write:', attempt?.id);
    return;
  }
  const existing = localSessions.find((s) => s.id === attempt.id);
  const isReset = (attempt as any).isReset || (attempt as any).warningType === 'FALSE_ALARM_CLEARED';

  if (existing) {
    if (existing.warningsCount !== undefined && !isReset) {
      cleaned.warningsCount = Math.max(existing.warningsCount || 0, Number(cleaned.warningsCount || 0));
    }
    if (cleaned.questionStatuses || existing.questionStatuses) {
      cleaned.questionStatuses = { ...(existing.questionStatuses || {}), ...(cleaned.questionStatuses || {}) };
      const qsSum = Object.values(cleaned.questionStatuses).reduce<number>((acc: number, qs: any) => acc + Number(qs?.score || 0), 0);
      if (qsSum > 0) {
        cleaned.score = qsSum;
      }
    } else if (cleaned.score === undefined && existing.score !== undefined) {
      cleaned.score = existing.score;
    } else if (cleaned.score !== undefined && existing.score !== undefined && !isReset) {
      cleaned.score = Math.max(Number(existing.score), Number(cleaned.score));
    }
    if (cleaned.totalPoints === undefined && existing.totalPoints !== undefined) {
      cleaned.totalPoints = existing.totalPoints;
    }
    if (isCandidateSessionCompleted(existing) && !isCandidateSessionCompleted(cleaned)) {
      cleaned.state = existing.state as any;
      (cleaned as any).status = (existing as any).status || existing.state;
      (cleaned as any).attempt_status = (existing as any).attempt_status || existing.state;
      cleaned.submissionStatus = (existing.submissionStatus || existing.state) as any;
      (cleaned as any).canonical_status = (existing as any).canonical_status || 'completed';
      cleaned.completedAt = existing.completedAt || (existing as any).completed_at;
      (cleaned as any).completed_at = (existing as any).completed_at || existing.completedAt;
      (cleaned as any).submitted_at = (existing as any).submitted_at || existing.completedAt;
    }
    cleaned.codeMap = { ...(existing.codeMap || {}), ...(cleaned.codeMap || {}) };
    cleaned.selectedAnswers = { ...((existing as any).selectedAnswers || {}), ...((cleaned as any).selectedAnswers || {}) };
  }

  localSessions = deduplicateById([cleaned, ...localSessions.filter((s) => s.id !== attempt.id)]);
  saveStorage(STORAGE_KEYS.SESSIONS, localSessions);
  notify(listeners.sessions, localSessions);
  notify(listeners.attempts, localSessions as unknown as TestAttempt[]);

  const requirePersistence = isCandidateSessionCompleted(cleaned);
  await persistToBackend('attempts', attempt.id, cleaned, requirePersistence);
}

export async function saveSessionToFirestore(sess: CandidateSession): Promise<void> {
  return saveAttemptToFirestore(sess);
}

export function getSessionsFromFirestore(): CandidateSession[] {
  return [...localSessions];
}

// SUBMISSIONS
export function subscribeSubmissions(callback: (submissions: Submission[]) => void): Unsubscribe {
  listeners.submissions.add(callback);
  setTimeout(() => {
    if (listeners.submissions.has(callback)) callback(localSubmissions);
  }, 0);

  // Modular fetch for submissions
  fetchModularSubmissions().catch(() => {});

  return () => {
    listeners.submissions.delete(callback);
  };
}

export function getSubmissionsFromFirestore(): Submission[] {
  return [...localSubmissions];
}

export async function saveSubmissionToFirestore(sub: Submission): Promise<void> {
  const cleaned = cleanObject(sub);
  localSubmissions = deduplicateById([cleaned, ...localSubmissions.filter((s) => s.id !== sub.id)]);
  saveStorage(STORAGE_KEYS.SUBMISSIONS, localSubmissions);
  notify(listeners.submissions, localSubmissions);

  persistToBackend('submissions', sub.id, cleaned);
}

// RESULTS
export function subscribeResults(callback: (results: Result[]) => void): Unsubscribe {
  listeners.results.add(callback);
  setTimeout(() => {
    if (listeners.results.has(callback)) callback(localResults);
  }, 0);

  return () => {
    listeners.results.delete(callback);
  };
}

export function getResultsFromFirestore(): Result[] {
  return [...localResults];
}

export async function saveResultToFirestore(res: Result): Promise<void> {
  // Authoritative assessment results are computed and persisted strictly on the backend.
  // Never enqueue direct frontend writes to /api/db/save for the results table.
  const cleaned = cleanObject(res);
  localResults = deduplicateById([cleaned, ...localResults.filter((r) => r.id !== res.id)]);
  saveStorage(STORAGE_KEYS.RESULTS, localResults);
  notify(listeners.results, localResults);
}

// PROCTORING EVENTS
export function subscribeProctoringEvents(callback: (events: ProctoringEvent[]) => void): Unsubscribe {
  listeners.proctorEvents.add(callback);
  setTimeout(() => {
    if (listeners.proctorEvents.has(callback)) callback(localProctorEvents);
  }, 0);

  return () => {
    listeners.proctorEvents.delete(callback);
  };
}

export async function saveProctoringEventToFirestore(evt: ProctoringEvent): Promise<void> {
  const cleaned = cleanObject(evt);
  const existingIdx = localProctorEvents.findIndex((e) => e.id === evt.id);
  if (existingIdx >= 0) {
    localProctorEvents[existingIdx] = cleaned;
  } else {
    localProctorEvents.push(cleaned);
  }
  saveStorage(STORAGE_KEYS.PROCTOR_EVENTS, localProctorEvents);
  notify(listeners.proctorEvents, localProctorEvents);

  persistToBackend('proctoring_events', evt.id, cleaned);
}

export async function clearAllAssessmentAnalyticsFromFirestore(): Promise<void> {
  localSessions = [];
  localSubmissions = [];
  localResults = [];
  localProctorEvents = [];
  localAuditLogs = [];
  saveStorage(STORAGE_KEYS.SESSIONS, []);
  saveStorage(STORAGE_KEYS.SUBMISSIONS, []);
  saveStorage(STORAGE_KEYS.RESULTS, []);
  saveStorage(STORAGE_KEYS.PROCTOR_EVENTS, []);
  saveStorage(STORAGE_KEYS.AUDIT_LOGS, []);
  notify(listeners.sessions, []);
  notify(listeners.attempts, []);
  notify(listeners.submissions, []);
  notify(listeners.results, []);
  notify(listeners.proctorEvents, []);
  notify(listeners.auditLogs, []);
}

export async function restartTestForStudentInFirestore(
  assessmentId: string,
  candidateId: string,
  sessionId?: string,
  _options?: any
): Promise<void> {
  localSessions = localSessions.filter(
    (s) => {
      if (sessionId && s.id === sessionId) return false;
      return !(s.candidateId === candidateId && s.assessmentId === assessmentId);
    }
  );
  localSubmissions = localSubmissions.filter(
    (s) => !(s.candidateId === candidateId && s.assessmentId === assessmentId)
  );
  saveStorage(STORAGE_KEYS.SESSIONS, localSessions);
  saveStorage(STORAGE_KEYS.SUBMISSIONS, localSubmissions);
  notify(listeners.sessions, localSessions);
  notify(listeners.attempts, localSessions as unknown as TestAttempt[]);
  notify(listeners.submissions, localSubmissions);
}

// FACULTY REVIEWS
export function subscribeFacultyReviews(callback: (reviews: FacultyReview[]) => void): Unsubscribe {
  listeners.facultyReviews.add(callback);
  setTimeout(() => {
    if (listeners.facultyReviews.has(callback)) callback(localFacultyReviews);
  }, 0);

  return () => {
    listeners.facultyReviews.delete(callback);
  };
}

export async function saveFacultyReviewToFirestore(rev: FacultyReview): Promise<void> {
  const cleaned = cleanObject(rev);
  const index = localFacultyReviews.findIndex((r) => r.id === rev.id);
  if (index >= 0) {
    localFacultyReviews[index] = cleaned;
  } else {
    localFacultyReviews.unshift(cleaned);
  }
  saveStorage(STORAGE_KEYS.FACULTY_REVIEWS, localFacultyReviews);
  notify(listeners.facultyReviews, localFacultyReviews);
}

// AUDIT LOGS
export function subscribeAuditLogs(callback: (logs: AuditLog[]) => void): Unsubscribe {
  listeners.auditLogs.add(callback);
  setTimeout(() => {
    if (listeners.auditLogs.has(callback)) callback(localAuditLogs);
  }, 0);

  return () => {
    listeners.auditLogs.delete(callback);
  };
}

export async function logAuditEntry(entry: Omit<AuditLog, 'id'>): Promise<void> {
  const log: AuditLog = {
    id: `log-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    ...entry,
  };
  localAuditLogs.unshift(log);
  saveStorage(STORAGE_KEYS.AUDIT_LOGS, localAuditLogs);
  notify(listeners.auditLogs, localAuditLogs);

  persistToBackend('audit_logs', log.id, log);
}

// SYSTEM SETTINGS
let localSystemSettings: SystemSettings = loadStorage(STORAGE_KEYS.SYSTEM_SETTINGS, DEFAULT_SYSTEM_SETTINGS);

export function subscribeSystemSettings(callback: (settings: SystemSettings) => void): Unsubscribe {
  listeners.systemSettings.add(callback);
  setTimeout(() => {
    if (listeners.systemSettings.has(callback)) callback(localSystemSettings);
  }, 0);

  return () => {
    listeners.systemSettings.delete(callback);
  };
}

export async function saveSystemSettingsToFirestore(settings: SystemSettings): Promise<void> {
  localSystemSettings = cleanObject(settings);
  saveStorage(STORAGE_KEYS.SYSTEM_SETTINGS, localSystemSettings);
  notify(listeners.systemSettings, localSystemSettings);
  persistToBackend('system_settings', 'default', localSystemSettings);
}

// FACULTY SETTINGS
let localFacultySettings: FacultySettings = loadStorage(STORAGE_KEYS.FACULTY_SETTINGS, DEFAULT_FACULTY_SETTINGS);

export function subscribeFacultySettings(
  callback: (settings: FacultySettings) => void,
  _userId?: string
): Unsubscribe {
  listeners.facultySettings.add(callback);
  setTimeout(() => {
    if (listeners.facultySettings.has(callback)) callback(localFacultySettings);
  }, 0);

  return () => {
    listeners.facultySettings.delete(callback);
  };
}

export async function saveFacultySettingsToFirestore(
  settings: FacultySettings,
  _userId?: string
): Promise<void> {
  localFacultySettings = cleanObject(settings);
  saveStorage(STORAGE_KEYS.FACULTY_SETTINGS, localFacultySettings);
  notify(listeners.facultySettings, localFacultySettings);
  persistToBackend('faculty_settings', 'default', localFacultySettings);
}

// STUDENT SETTINGS
let localStudentSettings: StudentSettings = loadStorage(STORAGE_KEYS.STUDENT_SETTINGS, DEFAULT_STUDENT_SETTINGS);

export function subscribeStudentSettings(
  callback: (settings: StudentSettings) => void,
  _userId?: string
): Unsubscribe {
  listeners.studentSettings.add(callback);
  setTimeout(() => {
    if (listeners.studentSettings.has(callback)) callback(localStudentSettings);
  }, 0);

  return () => {
    listeners.studentSettings.delete(callback);
  };
}

export async function saveStudentSettingsToFirestore(
  settings: StudentSettings,
  _userId?: string
): Promise<void> {
  localStudentSettings = cleanObject(settings);
  saveStorage(STORAGE_KEYS.STUDENT_SETTINGS, localStudentSettings);
  notify(listeners.studentSettings, localStudentSettings);
  persistToBackend('student_settings', 'default', localStudentSettings);
}

// INSTITUTIONS
export function subscribeInstitutions(callback: (institutions: Institution[]) => void): Unsubscribe {
  listeners.institutions.add(callback);
  setTimeout(() => {
    if (listeners.institutions.has(callback)) callback(localInstitutions);
  }, 0);

  // Modular fetch for institutions
  fetchModularInstitutions().catch(() => {});

  return () => {
    listeners.institutions.delete(callback);
  };
}

export async function saveInstitutionToFirestore(inst: Institution): Promise<void> {
  const cleaned = cleanObject(inst);
  const index = localInstitutions.findIndex((i) => i.id === inst.id);
  if (index >= 0) {
    localInstitutions[index] = cleaned;
  } else {
    localInstitutions.unshift(cleaned);
  }
  saveStorage(STORAGE_KEYS.INSTITUTIONS, localInstitutions);
  notify(listeners.institutions, localInstitutions);

  persistToBackend('institutions', inst.id, cleaned);
}

export async function deleteInstitutionFromFirestore(instId: string): Promise<void> {
  localInstitutions = localInstitutions.filter((i) => i.id !== instId);
  saveStorage(STORAGE_KEYS.INSTITUTIONS, localInstitutions);
  notify(listeners.institutions, localInstitutions);

  await deleteFromBackend('institutions', instId);
}

// Backward-compatible dummy auth and db objects for any legacy references
export const auth = {
  currentUser: null as any,
  signOut: logoutUser,
};

export const db = null as any;
