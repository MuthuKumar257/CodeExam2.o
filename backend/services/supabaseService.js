import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';
import { isProduction, assertProductionDatabaseIdentity, logDatabaseStartup } from './databaseSafety.js';
import { isNonSessionRecord } from '../scripts/audit-corrupted-sessions.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STORE_FILE_PATH = path.resolve(__dirname, '../data/db_store.json');

const production = process.env.NODE_ENV === 'production';
const testing = process.env.NODE_ENV === 'test';
// Production must use the explicit backend URL and a server-only key. Public
// frontend configuration is useful for local development, but must never make
// a production server appear database-backed when its real credentials are absent.
const supabaseUrl = production
  ? (process.env.SUPABASE_URL || '')
  : (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '');
const supabaseKey = production
  ? (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '')
  : (
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_SECRET_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_SECRET_KEY ||
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      process.env.SUPABASE_ANON_KEY ||
      ''
    );

export const isSupabaseConfigured = !testing && Boolean(
  supabaseUrl &&
  supabaseUrl.startsWith('http') &&
  supabaseKey &&
  supabaseKey.length > 10
);

if (production) assertProductionDatabaseIdentity(supabaseUrl);

let supabaseClient = null;
if (isSupabaseConfigured) {
  try {
    supabaseClient = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const projectRef = new URL(supabaseUrl).hostname.split('.')[0];
    logger.info(`[DB] Supabase client initialized for project ${projectRef}.`);
  } catch (err) {
    logger.warn('Failed to initialize Supabase client:', err.message);
  }
} else {
  logger.warn(`[DB] Supabase is not configured; local-only mode is enabled only outside production (Environment: ${process.env.NODE_ENV || 'development'}).`);
}

export const supabase = supabaseClient;

logDatabaseStartup({ configured: isSupabaseConfigured, url: supabaseUrl });

// Initial seed data for out-of-the-box readiness
export const defaultUsers = [
  {
    id: 'usr-admin-cse-drngp',
    name: 'CSE Administrator',
    email: 'cse.admin@drngp.ac.in',
    password: '$2a$10$CQSSpupAtyPZZUxWYOw2uOJ.aR5jd3zZtgx802BRQmVXf5aJr9bC.', // Admin@123
    role: 'ADMIN',
    department: 'Computer Science and Engineering',
    institution_id: 'inst-01',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  },
];


export const defaultQuestions = [];
export const defaultTestcases = [];
export const defaultClasses = [];
export const defaultDepartments = [];
export const defaultInstitutions = [];
export const defaultTests = [];


function loadPersistentStore() {
  // Host-local files are not a durable production database and can be stale.
  if (production || testing) return null;
  try {
    if (fs.existsSync(STORE_FILE_PATH)) {
      const raw = fs.readFileSync(STORE_FILE_PATH, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        logger.info(`[Persistence] Loaded database state from ${STORE_FILE_PATH} (${parsed.users?.length || 0} users)`);
        return parsed;
      }
    }
  } catch (err) {
    logger.warn('[Persistence] Error loading db_store.json:', err.message);
  }
  return null;
}

const loadedStore = loadPersistentStore();

const initialUsers = loadedStore?.users && Array.isArray(loadedStore.users) && loadedStore.users.length > 0
  ? [...loadedStore.users]
  : (production ? [] : [...defaultUsers]);

// Ensure essential default users exist in initialUsers if not present
if (!production) {
  for (const defUser of defaultUsers) {
    if (!initialUsers.some((u) => u.email === defUser.email || u.id === defUser.id)) {
      initialUsers.push(defUser);
    }
  }
}

export const memoryStore = {
  users: initialUsers,
  questions: Array.isArray(loadedStore?.questions) ? loadedStore.questions : [],
  testcases: Array.isArray(loadedStore?.testcases) ? loadedStore.testcases : [],
  tests: Array.isArray(loadedStore?.tests) ? loadedStore.tests : [],
  classes: Array.isArray(loadedStore?.classes) ? loadedStore.classes : [],
  departments: Array.isArray(loadedStore?.departments) ? loadedStore.departments : [],
  institutions: Array.isArray(loadedStore?.institutions) ? loadedStore.institutions : [],
  sessions: Array.isArray(loadedStore?.sessions) ? loadedStore.sessions.filter((s) => !isNonSessionRecord(s).invalid) : [],
  submissions: Array.isArray(loadedStore?.submissions) ? loadedStore.submissions : [],
  proctoring_events: Array.isArray(loadedStore?.proctoring_events) ? loadedStore.proctoring_events : [],
  allocations: Array.isArray(loadedStore?.allocations) ? loadedStore.allocations : [],
  recordings: Array.isArray(loadedStore?.recordings) ? loadedStore.recordings : [],
  deletedUserIds: new Set(loadedStore?.deletedUserIds || []),
  settings: loadedStore?.settings || {
    institution_name: 'Dr. N.G.P. Institute of Technology',
    allow_registrations: true,
    maintenance_mode: false,
    session_timeout_minutes: 120,
    max_concurrent_sessions: 1000,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  },
};

let saveTimeout = null;
let lastPersistedSnapshot = null;
export function savePersistentStore(immediate = false) {
  // Never present ephemeral host storage as successful production persistence.
  if (production || testing) return;
  const doSave = () => {
    try {
      const dataDir = path.dirname(STORE_FILE_PATH);
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }
      const snapshotObj = {
        users: memoryStore.users,
        questions: memoryStore.questions,
        testcases: memoryStore.testcases,
        tests: memoryStore.tests,
        classes: memoryStore.classes,
        departments: memoryStore.departments,
        institutions: memoryStore.institutions,
        sessions: memoryStore.sessions,
        submissions: memoryStore.submissions,
        proctoring_events: memoryStore.proctoring_events,
        allocations: memoryStore.allocations,
        recordings: memoryStore.recordings,
        deletedUserIds: Array.from(memoryStore.deletedUserIds || []),
        settings: memoryStore.settings,
      };
      const snapshotKey = JSON.stringify(snapshotObj);
      if (snapshotKey === lastPersistedSnapshot && fs.existsSync(STORE_FILE_PATH)) {
        return;
      }
      const dataToSave = {
        ...snapshotObj,
        saved_at: new Date().toISOString(),
      };
      const tmpPath = `${STORE_FILE_PATH}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(dataToSave, null, 2), 'utf-8');
      fs.renameSync(tmpPath, STORE_FILE_PATH);
      lastPersistedSnapshot = snapshotKey;
    } catch (err) {
      logger.warn('[Persistence] Error writing db_store.json:', err.message);
    }
  };

  if (immediate) {
    if (saveTimeout) clearTimeout(saveTimeout);
    saveTimeout = null;
    doSave();
  } else {
    if (!saveTimeout) {
      saveTimeout = setTimeout(() => {
        saveTimeout = null;
        doSave();
      }, 500);
    }
  }
}

export async function syncFromSupabaseOnStartup() {
  if (!isSupabaseConfigured || !supabase) {
    if (production) throw new Error('[DB] Production startup requires explicit Supabase server credentials.');
    return;
  }
  try {
    const loadTablePages = async (table) => {
      const rows = [];
      const pageSize = 1000;
      for (let offset = 0; ; offset += pageSize) {
        const { data: page, error: tableError } = await supabase
          .from(table)
          .select('*')
          .range(offset, offset + pageSize - 1);
        if (tableError) return { rows, error: tableError };
        if (!Array.isArray(page) || page.length === 0) break;
        rows.push(...page);
        if (page.length < pageSize) break;
      }
      return { rows, error: null };
    };

    const mergeById = (...lists) => {
      const mergedMap = new Map();
      for (const list of lists) {
        for (const item of list) {
          if (!item || item.id === undefined || item.id === null) continue;
          const key = String(item.id);
          if (!mergedMap.has(key)) {
            mergedMap.set(key, item);
          } else {
            mergedMap.set(key, { ...mergedMap.get(key), ...item });
          }
        }
      }
      return Array.from(mergedMap.values());
    };

    const [
      initialUserLoad,
      sessRes,
      attRes,
      subRes,
      asmtRes,
      legacyTestRes,
      qRes,
      tcRes,
      legacyTcRes,
    ] = await Promise.all([
      loadTablePages('users'),
      loadTablePages('sessions'),
      loadTablePages('attempts'),
      loadTablePages('submissions'),
      loadTablePages('assessments'),
      loadTablePages('tests'),
      loadTablePages('questions'),
      loadTablePages('testcases'),
      loadTablePages('test_cases'),
    ]);

    let userLoad = initialUserLoad;
    if (userLoad.error?.code === 'PGRST205') {
      userLoad = await loadTablePages('profiles');
    }

    if (userLoad.error) {
      logger.error(`[StartupSync] Could not load users from Supabase: ${userLoad.error.message}`);
      if (production) throw userLoad.error;
    } else {
      memoryStore.users = userLoad.rows.map(unpackSupabaseRow);
      // Rebuild deleted tombstones strictly from the authoritative Supabase rows
      // so stale local db_store.json tombstones never shadow active database records.
      memoryStore.deletedUserIds = new Set();
      for (const u of memoryStore.users) {
        if (
          u.is_deleted === true ||
          u.isDeleted === true ||
          u.deleted_at ||
          u.deletedAt ||
          String(u.status || '').toUpperCase() === 'DELETED'
        ) {
          memoryStore.deletedUserIds.add(u.id);
        }
      }
      logger.info(`[StartupSync] Successfully synced ${memoryStore.users.length} users from Supabase PostgreSQL.`);
    }

    if (sessRes.error && attRes.error) {
      logger.error(`[StartupSync] Could not load sessions/attempts from Supabase: ${sessRes.error.message}`);
      if (production) throw sessRes.error;
    } else {
      const mergedSessions = mergeById(
        (attRes.rows || []).map(unpackSupabaseRow),
        (sessRes.rows || []).map(unpackSupabaseRow)
      ).filter((row) => !isNonSessionRecord(row).invalid);
      if (mergedSessions.length > 0 || !sessRes.error) {
        memoryStore.sessions = mergedSessions;
        logger.info(`[StartupSync] Restored ${mergedSessions.length} valid sessions/attempts from Supabase.`);
      }
    }

    if (subRes.error) {
      logger.error(`[StartupSync] Could not load submissions from Supabase: ${subRes.error.message}`);
      if (production) throw subRes.error;
    } else {
      memoryStore.submissions = subRes.rows.map(unpackSupabaseRow);
      logger.info(`[StartupSync] Restored ${memoryStore.submissions.length} submissions from Supabase.`);
    }

    if (asmtRes.error && legacyTestRes.error) {
      logger.error(`[StartupSync] Could not load assessments from Supabase: ${asmtRes.error.message}`);
      if (production) throw asmtRes.error;
    } else {
      const mergedAssessments = mergeById(
        (legacyTestRes.rows || []).map(unpackSupabaseRow),
        (asmtRes.rows || []).map(unpackSupabaseRow)
      );
      memoryStore.tests = mergedAssessments;
      logger.info(`[StartupSync] Restored ${mergedAssessments.length} assessments from Supabase.`);
    }

    if (qRes.error) {
      logger.error(`[StartupSync] Could not load questions from Supabase: ${qRes.error.message}`);
      if (production) throw qRes.error;
    } else {
      memoryStore.questions = qRes.rows.map(unpackSupabaseRow);
      logger.info(`[StartupSync] Restored ${memoryStore.questions.length} questions from Supabase.`);
    }

    if (tcRes.error && legacyTcRes.error) {
      logger.error(`[StartupSync] Could not load testcases from Supabase: ${tcRes.error.message}`);
      if (production) throw tcRes.error;
    } else {
      const mergedCases = mergeById(
        (legacyTcRes.rows || []).map(unpackSupabaseRow),
        (tcRes.rows || []).map(unpackSupabaseRow)
      );
      memoryStore.testcases = mergedCases;
      logger.info(`[StartupSync] Restored ${mergedCases.length} testcases from Supabase.`);
    }

    await Promise.all([
      ...[
        ['student_question_allocations', 'allocations'],
        ['proctoring_events', 'proctoring_events'],
        ['classes', 'classes'],
        ['departments', 'departments'],
        ['institutions', 'institutions'],
        ['recordings', 'recordings'],
      ].map(async ([table, memoryKey]) => {
        try {
          const res = await loadTablePages(table);
          if (!res.error) {
            memoryStore[memoryKey] = res.rows.map(unpackSupabaseRow);
            logger.info(`[StartupSync] Restored ${memoryStore[memoryKey].length} ${table} from Supabase.`);
          } else {
            logger.warn(`[StartupSync] Could not load ${table} from Supabase: ${res.error.message}`);
          }
        } catch (tableErr) {
          logger.warn(`[StartupSync] Failed to load ${table} from Supabase: ${tableErr.message}`);
        }
      }),
      (async () => {
        try {
          const { data: sData } = await supabase.from('settings').select('*').limit(1).maybeSingle();
          if (sData) {
            memoryStore.settings = { ...memoryStore.settings, ...unpackSupabaseRow(sData) };
            logger.info('[StartupSync] Restored system settings from Supabase.');
          }
        } catch (sErr) {
          logger.warn('[StartupSync] Could not load settings from Supabase:', sErr.message);
        }
      })(),
    ]);

    savePersistentStore(true);
  } catch (err) {
    logger.error('[StartupSync] Supabase initial sync failed:', err.message);
    if (production) throw err;
  }
}

/**
 * Cleanly unpacks a Supabase row, merging `row.data` JSONB without letting null/empty
 * relational column defaults overwrite richer nested payload fields or nest `data` recursively.
 */
export function unpackSupabaseRow(row) {
  if (!row || typeof row !== 'object') return row;
  const nested = row.data && typeof row.data === 'object' && !Array.isArray(row.data) ? row.data : {};
  const { data: _rawNested, ...topCols } = row;

  const merged = { ...nested };
  for (const [key, val] of Object.entries(topCols)) {
    if (val === undefined || val === null) continue;
    // Do not let an empty array column clobber non-empty array already preserved in `row.data`
    if (Array.isArray(val) && val.length === 0 && Array.isArray(nested[key]) && nested[key].length > 0) {
      continue;
    }
    merged[key] = val;
  }

  // Normalize canonical camelCase <-> snake_case fields
  if (merged.faculty_id !== undefined && merged.facultyId === undefined) merged.facultyId = merged.faculty_id;
  if (merged.facultyId !== undefined && merged.faculty_id === undefined) merged.faculty_id = merged.facultyId;
  if (merged.class_id !== undefined && merged.classId === undefined) merged.classId = merged.class_id;
  if (merged.classId !== undefined && merged.class_id === undefined) merged.class_id = merged.classId;
  if (merged.duration_minutes !== undefined && merged.durationMinutes === undefined) merged.durationMinutes = merged.duration_minutes;
  if (merged.durationMinutes !== undefined && merged.duration_minutes === undefined) merged.duration_minutes = merged.durationMinutes;
  if (merged.start_time !== undefined && merged.startTime === undefined) merged.startTime = merged.start_time;
  if (merged.startTime !== undefined && merged.start_time === undefined) merged.start_time = merged.startTime;
  if (merged.end_time !== undefined && merged.endTime === undefined) merged.endTime = merged.end_time;
  if (merged.endTime !== undefined && merged.end_time === undefined) merged.end_time = merged.endTime;
  if (merged.maximum_marks !== undefined && merged.totalMarks === undefined && merged.total_marks === undefined) {
    merged.totalMarks = Number(merged.maximum_marks);
    merged.total_marks = Number(merged.maximum_marks);
  }
  if (merged.results_published !== undefined && merged.resultsPublished === undefined) {
    merged.resultsPublished = Boolean(merged.results_published);
  }
  if (merged.resultsPublished !== undefined && merged.results_published === undefined) {
    merged.results_published = Boolean(merged.resultsPublished);
  }
  if (merged.question_pool_ids !== undefined && merged.questionPoolIds === undefined) {
    merged.questionPoolIds = merged.question_pool_ids;
  }
  if (merged.questionPoolIds !== undefined && merged.question_pool_ids === undefined) {
    merged.question_pool_ids = merged.questionPoolIds;
  }

  return merged;
}

/**
 * Durably upserts a row into Supabase PostgreSQL, explicitly verifying `{ error }`
 * (since supabase-js does not throw on PostgREST failures) and safely stripping
 * missing additive schema columns on PGRST204 / 42703 rather than losing the entire record.
 */
export async function persistRecordToSupabase(table, row, options = {}, client = supabase) {
  if (!client || (!isSupabaseConfigured && client === supabase)) {
    return { skipped: true };
  }

  const {
    onConflict = 'id',
    fallbackTable = null,
    mode = 'upsert',
    allowEmailUpdateOnConflict = false,
  } = options;
  let currentTable = table;
  let currentRow = { ...row };
  let stripAttempts = 0;

  while (true) {
    const query = mode === 'insert'
      ? client.from(currentTable).insert(currentRow)
      : client.from(currentTable).upsert(currentRow, { onConflict });
    const { data, error } = await query;

    if (!error) {
      return { data, table: currentTable };
    }

    const maxStripAttempts = Math.max(30, Object.keys(currentRow || {}).length);
    if (['PGRST204', '42703'].includes(error.code) && stripAttempts < maxStripAttempts) {
      stripAttempts += 1;
      const msg = String(error.message || '');
      const colMatch =
        msg.match(/Could not find the '([^']+)' column/i) ||
        msg.match(/column "([^"]+)" of relation/i);
      const missingCol = colMatch?.[1];
      if (missingCol && missingCol in currentRow && !['id', 'data'].includes(missingCol)) {
        const nextRow = { ...currentRow };
        delete nextRow[missingCol];
        currentRow = nextRow;
        continue;
      }
    }

    if (error.code === 'PGRST205' && fallbackTable && currentTable !== fallbackTable) {
      currentTable = fallbackTable;
      stripAttempts = 0;
      continue;
    }

    if (allowEmailUpdateOnConflict && currentTable === 'users' && error.code === '23505' && currentRow.email) {
      const { id: _id, ...updatePayload } = currentRow;
      const emailRetry = await client.from('users').update(updatePayload).eq('email', currentRow.email);
      if (!emailRetry.error) {
        return { data: emailRetry.data, table: currentTable };
      }
      const errObj = new Error(emailRetry.error.message || error.message);
      errObj.code = emailRetry.error.code || error.code;
      throw errObj;
    }

    const dbErr = new Error(`Supabase ${mode} on "${currentTable}" failed (${error.code || 'DB_ERROR'}): ${error.message}`);
    dbErr.code = error.code || 'SUPABASE_UPSERT_FAILED';
    dbErr.statusCode = error.code === '23505' ? 409 : 500;
    throw dbErr;
  }
}

export async function persistRecordsToSupabase(table, rows, options = {}, client = supabase) {
  if (!client || (!isSupabaseConfigured && client === supabase) || !Array.isArray(rows) || rows.length === 0) {
    return { skipped: true };
  }

  const { onConflict = 'id', fallbackTable = null, mode = 'upsert' } = options;
  let currentTable = table;
  let currentRows = rows.map((r) => ({ ...r }));
  let stripAttempts = 0;

  while (true) {
    const query = mode === 'insert'
      ? client.from(currentTable).insert(currentRows)
      : client.from(currentTable).upsert(currentRows, { onConflict });
    const { data, error } = await query;

    if (!error) {
      return { data, table: currentTable };
    }

    const maxStripAttempts = Math.max(30, Object.keys(currentRow || {}).length);
    if (['PGRST204', '42703'].includes(error.code) && stripAttempts < maxStripAttempts) {
      stripAttempts += 1;
      const msg = String(error.message || '');
      const colMatch =
        msg.match(/Could not find the '([^']+)' column/i) ||
        msg.match(/column "([^"]+)" of relation/i);
      const missingCol = colMatch?.[1];
      if (missingCol && !['id', 'data'].includes(missingCol) && currentRows.some((r) => missingCol in r)) {
        currentRows = currentRows.map((r) => {
          const next = { ...r };
          delete next[missingCol];
          return next;
        });
        continue;
      }
    }

    if (error.code === 'PGRST205' && fallbackTable && currentTable !== fallbackTable) {
      currentTable = fallbackTable;
      stripAttempts = 0;
      continue;
    }

    const dbErr = new Error(`Supabase batch ${mode} on "${currentTable}" failed (${error.code || 'DB_ERROR'}): ${error.message}`);
    dbErr.code = error.code || 'SUPABASE_UPSERT_FAILED';
    dbErr.statusCode = error.code === '23505' ? 409 : 500;
    throw dbErr;
  }
}
