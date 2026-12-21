import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CORRUPT_ID_PREFIXES = ['evt-', 'res-', 'log-', 'setting-'];

export function isNonSessionRecord(record) {
  if (!record || typeof record !== 'object') return { invalid: true, reason: 'NON_OBJECT_RECORD' };
  const id = String(record.id || '').trim();
  const data = record.data && typeof record.data === 'object' ? record.data : {};

  if (!id) return { invalid: true, reason: 'MISSING_ID' };
  if (id.startsWith('evt-') || data.isProctoringEvent === true) {
    return { invalid: true, reason: 'PROCTORING_EVENT_IN_SESSION_TABLE' };
  }
  if (id.startsWith('res-') || data.isResultRecord === true) {
    return { invalid: true, reason: 'RESULT_RECORD_IN_SESSION_TABLE' };
  }
  if (id.startsWith('log-') || data.isAuditLog === true) {
    return { invalid: true, reason: 'AUDIT_LOG_IN_SESSION_TABLE' };
  }
  if (CORRUPT_ID_PREFIXES.some((prefix) => id.startsWith(prefix))) {
    return { invalid: true, reason: 'CORRUPTED_SESSION_PREFIX' };
  }

  const assessmentId = record.assessment_id || record.test_id || data.assessmentId || data.test_id;
  const studentId = record.student_id || record.candidate_id || data.studentId || data.candidateId || data.student_id;
  if (!assessmentId || !studentId) {
    return { invalid: true, reason: 'MISSING_ASSESSMENT_OR_STUDENT_LINK' };
  }
  return { invalid: false, reason: null };
}

export function auditCorruptedRecords({
  attempts = [],
  sessions = [],
  submissions = [],
  recordings = [],
  proctoringEvents = [],
} = {}) {
  const report = {
    auditedAt: new Date().toISOString(),
    nonDestructive: true,
    counts: {
      attemptsTotal: attempts.length,
      sessionsTotal: sessions.length,
      submissionsTotal: submissions.length,
      recordingsTotal: recordings.length,
      proctoringEventsTotal: proctoringEvents.length,
    },
    corruptedAttempts: [],
    corruptedSessions: [],
    duplicateAttempts: [],
    orphanedSubmissions: [],
    orphanedRecordings: [],
    invalidProctoringEvents: [],
  };

  const validSessionIds = new Set();
  const seenAttemptKeys = new Map();

  for (const row of attempts) {
    const check = isNonSessionRecord(row);
    if (check.invalid) {
      report.corruptedAttempts.push({
        id: row?.id || null,
        reason: check.reason,
        assessmentId: row?.assessment_id || row?.data?.assessmentId || null,
        studentId: row?.student_id || row?.data?.candidateId || null,
      });
    } else {
      validSessionIds.add(String(row.id));
      const d = row.data && typeof row.data === 'object' ? row.data : {};
      const key = `${row.assessment_id || row.test_id || d.assessmentId}:${row.student_id || d.candidateId}:${Number(row.attempt_number || d.attemptNumber || 1)}`;
      if (seenAttemptKeys.has(key)) {
        report.duplicateAttempts.push({
          table: 'attempts',
          key,
          primaryId: seenAttemptKeys.get(key),
          duplicateId: row.id,
        });
      } else {
        seenAttemptKeys.set(key, row.id);
      }
    }
  }

  for (const row of sessions) {
    const check = isNonSessionRecord(row);
    if (check.invalid) {
      report.corruptedSessions.push({
        id: row?.id || null,
        reason: check.reason,
        assessmentId: row?.assessment_id || row?.test_id || row?.data?.assessmentId || null,
        studentId: row?.student_id || row?.candidate_id || row?.data?.candidateId || null,
      });
    } else {
      validSessionIds.add(String(row.id));
    }
  }

  for (const sub of submissions) {
    const parentId = String(sub?.session_id || sub?.attempt_id || sub?.data?.sessionId || sub?.data?.attemptId || '').trim();
    if (!parentId || parentId.startsWith('evt-') || (validSessionIds.size > 0 && !validSessionIds.has(parentId))) {
      report.orphanedSubmissions.push({
        id: sub?.id || null,
        sessionId: parentId || null,
        questionId: sub?.question_id || sub?.data?.questionId || null,
        studentId: sub?.student_id || sub?.data?.candidateId || null,
      });
    }
  }

  for (const rec of recordings) {
    const parentId = String(rec?.session_id || rec?.attempt_id || '').trim();
    if (!parentId || parentId.startsWith('evt-')) {
      report.orphanedRecordings.push({
        id: rec?.id || null,
        sessionId: parentId || null,
        studentId: rec?.student_id || null,
      });
    }
  }

  for (const evt of proctoringEvents) {
    const parentId = String(evt?.session_id || evt?.attempt_id || evt?.data?.sessionId || '').trim();
    if (!parentId || parentId.startsWith('evt-')) {
      report.invalidProctoringEvents.push({
        id: evt?.id || null,
        sessionId: parentId || null,
        type: evt?.type || evt?.data?.type || null,
      });
    }
  }

  report.summary = {
    corruptedAttemptRows: report.corruptedAttempts.length,
    corruptedSessionRows: report.corruptedSessions.length,
    duplicateAttemptKeys: report.duplicateAttempts.length,
    orphanedSubmissions: report.orphanedSubmissions.length,
    orphanedRecordings: report.orphanedRecordings.length,
    invalidProctoringEvents: report.invalidProctoringEvents.length,
    hasIssues:
      report.corruptedAttempts.length > 0 ||
      report.corruptedSessions.length > 0 ||
      report.duplicateAttempts.length > 0 ||
      report.orphanedSubmissions.length > 0 ||
      report.orphanedRecordings.length > 0 ||
      report.invalidProctoringEvents.length > 0,
  };

  return report;
}

async function fetchAllRows(client, tableName) {
  const rows = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await client
      .from(tableName)
      .select('*')
      .range(offset, offset + pageSize - 1);
    if (error) {
      if (error.code === 'PGRST205') return [];
      throw new Error(`Failed querying ${tableName}: ${error.message}`);
    }
    if (!Array.isArray(data) || data.length === 0) break;
    rows.push(...data);
    if (data.length < pageSize) break;
  }
  return rows;
}

async function runAuditCli() {
  const url = process.env.SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || '';
  let dataset = null;

  if (url && key) {
    const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const [attempts, sessions, submissions, recordings, proctoringEvents] = await Promise.all([
      fetchAllRows(client, 'attempts'),
      fetchAllRows(client, 'sessions'),
      fetchAllRows(client, 'submissions'),
      fetchAllRows(client, 'recordings'),
      fetchAllRows(client, 'proctoring_events'),
    ]);
    dataset = { attempts, sessions, submissions, recordings, proctoringEvents };
  } else {
    const storePath = path.resolve(__dirname, '../data/db_store.json');
    if (!fs.existsSync(storePath)) {
      console.log(JSON.stringify({ source: 'none', message: 'No Supabase credentials or local db_store.json found.' }, null, 2));
      return;
    }
    const raw = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
    dataset = {
      attempts: Array.isArray(raw.sessions) ? raw.sessions : [],
      sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
      submissions: Array.isArray(raw.submissions) ? raw.submissions : [],
      recordings: Array.isArray(raw.recordings) ? raw.recordings : [],
      proctoringEvents: Array.isArray(raw.proctoring_events) ? raw.proctoring_events : [],
    };
  }

  const report = auditCorruptedRecords(dataset);
  console.log(JSON.stringify(report, null, 2));
}

const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectExecution) {
  runAuditCli().catch((err) => {
    console.error('[AuditCorruptedSessions] Failed:', err.message);
    process.exit(1);
  });
}
