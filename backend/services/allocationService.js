import crypto from 'crypto';
import { memoryStore, supabase, isSupabaseConfigured, savePersistentStore } from './supabaseService.js';
import { getAuthoritativeAssessmentMaxMarks, roundMarks } from './scoringService.js';
import { logger } from '../utils/logger.js';

export const VALID_DIFFICULTIES = ['EASY', 'MEDIUM', 'HARD'];

const allocationMutexes = new Map();

async function withAllocationLock(lockKey, fn) {
  const previous = allocationMutexes.get(lockKey) || Promise.resolve();
  let releaseCurrent;
  const current = new Promise((resolve) => {
    releaseCurrent = resolve;
  });
  const chained = previous.then(() => current);
  allocationMutexes.set(lockKey, chained);

  try {
    await previous;
    return await fn();
  } finally {
    releaseCurrent();
    if (allocationMutexes.get(lockKey) === chained) {
      allocationMutexes.delete(lockKey);
    }
  }
}

export function normalizeDifficulty(value, { strict = false, fallback = 'EASY' } = {}) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const normalized = String(value).trim().toUpperCase();
  if (VALID_DIFFICULTIES.includes(normalized)) {
    return normalized;
  }
  if (strict) {
    const err = new Error(`Invalid question difficulty "${value}". Expected Easy, Medium, or Hard.`);
    err.statusCode = 400;
    err.errorCode = 'INVALID_DIFFICULTY';
    throw err;
  }
  return fallback;
}

export function normalizeQuestionRecord(q) {
  if (!q || typeof q !== 'object') return q;
  const unpacked = q.data && typeof q.data === 'object' ? { ...q.data, ...q } : { ...q };
  return {
    ...unpacked,
    id: String(unpacked.id),
    difficulty: normalizeDifficulty(unpacked.difficulty, { fallback: 'EASY' }),
  };
}

export function getAssessmentAllocationConfig(test) {
  if (!test || typeof test !== 'object') {
    return {
      randomizeQuestions: false,
      easyCount: 0,
      mediumCount: 0,
      hardCount: 0,
      hasDifficultyCounts: false,
      totalCount: 0,
      poolMode: 'BANK',
      poolIds: [],
    };
  }

  const unpacked = test.data && typeof test.data === 'object' ? { ...test.data, ...test } : test;
  const dist = unpacked.difficultyDistribution || unpacked.difficulty_distribution || unpacked.difficultyCounts || unpacked.difficulty_counts || {};

  const randomizeQuestions = Boolean(
    unpacked.randomize_questions ?? unpacked.randomizeQuestions ?? false
  );

  const rawEasy = unpacked.easy_count ?? unpacked.easyCount ?? unpacked.easyQuestionCount ?? dist.easy ?? dist.EASY;
  const rawMedium = unpacked.medium_count ?? unpacked.mediumCount ?? unpacked.mediumQuestionCount ?? dist.medium ?? dist.MEDIUM;
  const rawHard = unpacked.hard_count ?? unpacked.hardCount ?? unpacked.hardQuestionCount ?? dist.hard ?? dist.HARD;

  const hasExplicitDifficultyFields =
    rawEasy !== undefined ||
    rawMedium !== undefined ||
    rawHard !== undefined;

  const easyCount = rawEasy !== undefined && rawEasy !== null && rawEasy !== '' ? Number(rawEasy) : 0;
  const mediumCount = rawMedium !== undefined && rawMedium !== null && rawMedium !== '' ? Number(rawMedium) : 0;
  const hardCount = rawHard !== undefined && rawHard !== null && rawHard !== '' ? Number(rawHard) : 0;

  const hasDifficultyCounts =
    hasExplicitDifficultyFields &&
    (easyCount > 0 || mediumCount > 0 || hardCount > 0 || Boolean(unpacked.randomizeByDifficulty ?? unpacked.randomize_by_difficulty));

  const rawPoolIds =
    unpacked.question_pool_ids ??
    unpacked.questionPoolIds ??
    unpacked.question_ids ??
    unpacked.questionIds ??
    (Array.isArray(unpacked.questions)
      ? unpacked.questions.map((q) => (typeof q === 'string' ? q : q?.id)).filter(Boolean)
      : []);

  const poolIds = Array.isArray(rawPoolIds)
    ? Array.from(new Set(rawPoolIds.filter(Boolean).map(String)))
    : [];

  const declaredPoolMode = String(unpacked.question_pool_mode || unpacked.questionPoolMode || '').toUpperCase();
  const poolMode =
    declaredPoolMode === 'BANK'
      ? 'BANK'
      : declaredPoolMode === 'CUSTOM'
      ? 'CUSTOM'
      : poolIds.length > 0
      ? 'CUSTOM'
      : 'BANK';

  const totalCount = hasDifficultyCounts
    ? easyCount + mediumCount + hardCount
    : Math.max(0, Number(unpacked.total_questions_count ?? unpacked.totalQuestionsCount ?? unpacked.questions_per_candidate ?? unpacked.questionsPerCandidate ?? poolIds.length ?? 0) || 0);

  return {
    randomizeQuestions,
    easyCount,
    mediumCount,
    hardCount,
    hasDifficultyCounts,
    totalCount,
    poolMode,
    poolIds,
  };
}

export function getEligibleQuestionsForAssessment(test, allQuestions = memoryStore.questions) {
  const config = getAssessmentAllocationConfig(test);
  const bankQuestions = Array.isArray(allQuestions)
    ? allQuestions.filter((q) => q && q.id && !q.deleted && !q.is_deleted).map(normalizeQuestionRecord)
    : [];

  const bankById = new Map();
  for (const q of bankQuestions) {
    if (!bankById.has(q.id)) {
      bankById.set(q.id, q);
    }
  }

  // Fallback inline questions from test.questions if they exist outside bankQuestions
  const inlineQuestions = Array.isArray(test?.questions)
    ? test.questions.filter((q) => q && typeof q === 'object' && q.id).map(normalizeQuestionRecord)
    : [];
  for (const q of inlineQuestions) {
    if (!bankById.has(q.id)) {
      bankById.set(q.id, q);
    }
  }

  if (config.poolMode === 'CUSTOM' && config.poolIds.length > 0) {
    return config.poolIds.map((id) => bankById.get(id)).filter(Boolean);
  }

  if (!config.randomizeQuestions && config.poolIds.length > 0) {
    return config.poolIds.map((id) => bankById.get(id)).filter(Boolean);
  }

  return Array.from(bankById.values());
}

export function getDifficultyCountsBreakdown(questions = []) {
  const counts = { EASY: 0, MEDIUM: 0, HARD: 0, total: 0 };
  const seen = new Set();
  for (const q of questions || []) {
    if (!q || !q.id) continue;
    const id = String(q.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const diff = normalizeDifficulty(q.difficulty, { fallback: 'EASY' });
    counts[diff] += 1;
    counts.total += 1;
  }
  return counts;
}

export function validateAssessmentAllocationConfig(test, allQuestions = memoryStore.questions) {
  const config = getAssessmentAllocationConfig(test);

  for (const [label, count] of [
    ['Easy', config.easyCount],
    ['Medium', config.mediumCount],
    ['Hard', config.hardCount],
  ]) {
    if (!Number.isInteger(count) || count < 0) {
      const err = new Error(`${label} question count must be a non-negative whole number.`);
      err.statusCode = 400;
      err.errorCode = 'INVALID_DIFFICULTY_COUNT';
      throw err;
    }
  }

  const eligible = getEligibleQuestionsForAssessment(test, allQuestions);
  const available = getDifficultyCountsBreakdown(eligible);

  if (config.randomizeQuestions && config.hasDifficultyCounts) {
    if (config.easyCount + config.mediumCount + config.hardCount <= 0) {
      const err = new Error('Total question count (Easy + Medium + Hard) must be at least 1 when randomized questions is enabled.');
      err.statusCode = 400;
      err.errorCode = 'INVALID_TOTAL_QUESTIONS';
      throw err;
    }

    if (config.easyCount > available.EASY) {
      const err = new Error(
        `Insufficient Easy questions available: requested ${config.easyCount}, available ${available.EASY}.`
      );
      err.statusCode = 400;
      err.errorCode = 'INSUFFICIENT_EASY_QUESTIONS';
      throw err;
    }
    if (config.mediumCount > available.MEDIUM) {
      const err = new Error(
        `Insufficient Medium questions available: requested ${config.mediumCount}, available ${available.MEDIUM}.`
      );
      err.statusCode = 400;
      err.errorCode = 'INSUFFICIENT_MEDIUM_QUESTIONS';
      throw err;
    }
    if (config.hardCount > available.HARD) {
      const err = new Error(
        `Insufficient Hard questions available: requested ${config.hardCount}, available ${available.HARD}.`
      );
      err.statusCode = 400;
      err.errorCode = 'INSUFFICIENT_HARD_QUESTIONS';
      throw err;
    }
  }

  return {
    valid: true,
    config,
    available,
    eligibleCount: eligible.length,
  };
}

export function cryptoShuffle(items) {
  const arr = [...(items || [])];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function selectUniqueSubsetByUsage(pool, count, usageMap) {
  if (!count || count <= 0) return [];
  if (!Array.isArray(pool) || pool.length < count) {
    const err = new Error(`Insufficient questions in pool: needed ${count}, found ${pool?.length || 0}.`);
    err.statusCode = 400;
    err.errorCode = 'INSUFFICIENT_QUESTIONS';
    throw err;
  }

  // Group into buckets by usage count, shuffle inside each bucket, take least-used first
  const buckets = new Map();
  for (const item of pool) {
    const usage = usageMap.get(String(item.id)) || 0;
    if (!buckets.has(usage)) buckets.set(usage, []);
    buckets.get(usage).push(item);
  }

  const sortedUsages = Array.from(buckets.keys()).sort((a, b) => a - b);
  const ordered = [];
  for (const usage of sortedUsages) {
    ordered.push(...cryptoShuffle(buckets.get(usage)));
  }
  return ordered.slice(0, count);
}

function buildCanonicalSignature(ids) {
  return [...ids].map(String).sort().join('|');
}

function countAllocationsByDifficulty(selectedQuestions) {
  const counts = { easy: 0, medium: 0, hard: 0 };
  for (const q of selectedQuestions) {
    const diff = normalizeDifficulty(q?.difficulty, { fallback: 'EASY' });
    if (diff === 'EASY') counts.easy += 1;
    else if (diff === 'MEDIUM') counts.medium += 1;
    else if (diff === 'HARD') counts.hard += 1;
  }
  return counts;
}

async function findPersistedAllocation({ assessmentId, studentId, attemptNumber = 1 }) {
  if (!Array.isArray(memoryStore.allocations)) memoryStore.allocations = [];

  const inMemory = memoryStore.allocations.find(
    (a) =>
      String(a.assessment_id) === String(assessmentId) &&
      String(a.student_id) === String(studentId) &&
      Number(a.attempt_number || 1) === Number(attemptNumber || 1)
  );
  if (inMemory) return inMemory;

  // Check matching session in memoryStore (in case session already stores allocation)
  const matchingSess = memoryStore.sessions.find(
    (s) =>
      String(s.test_id || s.assessmentId) === String(assessmentId) &&
      String(s.student_id || s.candidateId) === String(studentId) &&
      Number(s.attempt_number || s.attemptNumber || 1) === Number(attemptNumber || 1) &&
      Array.isArray(s.allocated_question_ids || s.questionOrder) &&
      (s.allocated_question_ids || s.questionOrder).length > 0
  );
  if (matchingSess) {
    const ids = (matchingSess.allocated_question_ids || matchingSess.questionOrder).map(String);
    return {
      id: `alloc-${assessmentId}-${studentId}-${attemptNumber}`,
      assessment_id: String(assessmentId),
      student_id: String(studentId),
      student_email: matchingSess.student_email || matchingSess.candidateEmail || null,
      session_id: matchingSess.id,
      attempt_number: Number(attemptNumber || 1),
      allocated_question_ids: ids,
      easy_count: Number(matchingSess.allocated_easy_count ?? 0),
      medium_count: Number(matchingSess.allocated_medium_count ?? 0),
      hard_count: Number(matchingSess.allocated_hard_count ?? 0),
      total_marks: Number(matchingSess.total_marks || matchingSess.totalPoints || 0),
      allocation_status: matchingSess.allocation_status || 'ALLOCATED',
      allocated_at: matchingSess.allocated_at || matchingSess.started_at || new Date().toISOString(),
    };
  }

  if (isSupabaseConfigured && supabase) {
    try {
      const { data, error } = await supabase
        .from('student_question_allocations')
        .select('*')
        .eq('assessment_id', String(assessmentId))
        .eq('student_id', String(studentId))
        .eq('attempt_number', Number(attemptNumber || 1))
        .maybeSingle();
      if (!error && data && Array.isArray(data.allocated_question_ids)) {
        memoryStore.allocations.push(data);
        return data;
      }
    } catch (err) {
      logger.warn('[AllocationService] Supabase lookup fallback:', err.message);
    }
  }

  return null;
}

async function listAssessmentAllocationsFromStore(assessmentId) {
  if (!Array.isArray(memoryStore.allocations)) memoryStore.allocations = [];
  const results = new Map();

  for (const alloc of memoryStore.allocations) {
    if (String(alloc.assessment_id) === String(assessmentId)) {
      results.set(`${alloc.student_id}:${alloc.attempt_number || 1}`, alloc);
    }
  }

  if (isSupabaseConfigured && supabase) {
    try {
      const { data, error } = await supabase
        .from('student_question_allocations')
        .select('*')
        .eq('assessment_id', String(assessmentId));
      if (!error && Array.isArray(data)) {
        for (const row of data) {
          const key = `${row.student_id}:${row.attempt_number || 1}`;
          if (!results.has(key)) {
            results.set(key, row);
            memoryStore.allocations.push(row);
          }
        }
      }
    } catch (err) {
      logger.warn('[AllocationService] Supabase assessment allocations lookup fallback:', err.message);
    }
  }

  return Array.from(results.values());
}

async function persistAllocationAtomically(record) {
  if (!Array.isArray(memoryStore.allocations)) memoryStore.allocations = [];
  let authoritative = record;

  if (isSupabaseConfigured && supabase) {
    try {
      const { data: rpcData, error: rpcError } = await supabase.rpc(
        'persist_student_question_allocation',
        {
          p_id: record.id,
          p_assessment_id: record.assessment_id,
          p_student_id: record.student_id,
          p_student_email: record.student_email || null,
          p_session_id: record.session_id || null,
          p_attempt_number: record.attempt_number || 1,
          p_allocated_question_ids: record.allocated_question_ids,
          p_easy_count: record.easy_count || 0,
          p_medium_count: record.medium_count || 0,
          p_hard_count: record.hard_count || 0,
          p_total_marks: record.total_marks || 0,
          p_allocation_status: record.allocation_status || 'ALLOCATED',
        }
      );
      if (!rpcError && Array.isArray(rpcData) && rpcData[0]) {
        authoritative = rpcData[0];
      } else {
        // Fallback transactional insert/select if RPC isn't yet deployed in DB
        await supabase
          .from('student_question_allocations')
          .upsert(record, { onConflict: 'assessment_id,student_id,attempt_number', ignoreDuplicates: true });
        const { data: selected } = await supabase
          .from('student_question_allocations')
          .select('*')
          .eq('assessment_id', record.assessment_id)
          .eq('student_id', record.student_id)
          .eq('attempt_number', record.attempt_number || 1)
          .maybeSingle();
        if (selected) {
          authoritative = selected;
        }
      }
    } catch (err) {
      logger.warn('[AllocationService] Supabase atomic allocation persist fallback:', err.message);
      if (process.env.NODE_ENV === 'production') throw err;
    }
  }

  const existingIdx = memoryStore.allocations.findIndex(
    (a) =>
      String(a.assessment_id) === String(authoritative.assessment_id) &&
      String(a.student_id) === String(authoritative.student_id) &&
      Number(a.attempt_number || 1) === Number(authoritative.attempt_number || 1)
  );
  if (existingIdx === -1) {
    memoryStore.allocations.push(authoritative);
  } else {
    authoritative = memoryStore.allocations[existingIdx];
  }
  savePersistentStore();
  return authoritative;
}

export async function allocateQuestionsForStudent({
  test,
  studentId,
  studentEmail = null,
  sessionId = null,
  attemptNumber = 1,
  questions = memoryStore.questions,
  testcases = memoryStore.testcases,
} = {}) {
  if (!test || !test.id || !studentId) {
    const err = new Error('Assessment and student ID are required for question allocation.');
    err.statusCode = 400;
    err.errorCode = 'INVALID_ALLOCATION_REQUEST';
    throw err;
  }

  const lockKey = `${test.id}:${studentId}:${attemptNumber}`;
  return withAllocationLock(lockKey, async () => {
    const eligibleQuestions = getEligibleQuestionsForAssessment(test, questions);
    const eligibleById = new Map(eligibleQuestions.map((q) => [String(q.id), q]));

    // 1. Check persisted allocation first (guarantees reuse on refresh/reconnect/resume & race safety)
    const existing = await findPersistedAllocation({
      assessmentId: test.id,
      studentId,
      attemptNumber,
    });
    if (existing && Array.isArray(existing.allocated_question_ids) && existing.allocated_question_ids.length > 0) {
      const uniqueIds = Array.from(new Set(existing.allocated_question_ids.map(String)));
      const hydrated = uniqueIds.map((id) => eligibleById.get(id) || questions.find((q) => String(q.id) === id)).filter(Boolean);
      const breakdown = countAllocationsByDifficulty(hydrated);
      const totalMarks = getAuthoritativeAssessmentMaxMarks(test, questions, testcases, uniqueIds);
      return {
        allocation: {
          ...existing,
          allocated_question_ids: uniqueIds,
          easy_count: breakdown.easy,
          medium_count: breakdown.medium,
          hard_count: breakdown.hard,
          total_marks: totalMarks,
        },
        allocatedQuestions: hydrated,
        allocatedQuestionIds: uniqueIds,
        counts: breakdown,
        totalMarks,
        isReused: true,
      };
    }

    const config = getAssessmentAllocationConfig(test);
    const allAssessmentAllocations = await listAssessmentAllocationsFromStore(test.id);
    const otherAllocations = allAssessmentAllocations.filter(
      (a) => !(String(a.student_id) === String(studentId) && Number(a.attempt_number || 1) === Number(attemptNumber || 1))
    );

    const usageMap = new Map();
    const existingSignatures = new Set();
    for (const alloc of otherAllocations) {
      const ids = Array.isArray(alloc.allocated_question_ids) ? alloc.allocated_question_ids.map(String) : [];
      if (ids.length > 0) {
        existingSignatures.add(buildCanonicalSignature(ids));
      }
      for (const qId of ids) {
        usageMap.set(qId, (usageMap.get(qId) || 0) + 1);
      }
    }

    let selectedQuestions = [];

    if (config.randomizeQuestions && config.hasDifficultyCounts) {
      validateAssessmentAllocationConfig(test, questions);

      const easyPool = eligibleQuestions.filter((q) => q.difficulty === 'EASY');
      const mediumPool = eligibleQuestions.filter((q) => q.difficulty === 'MEDIUM');
      const hardPool = eligibleQuestions.filter((q) => q.difficulty === 'HARD');

      const pickedEasy = selectUniqueSubsetByUsage(easyPool, config.easyCount, usageMap);
      const pickedMedium = selectUniqueSubsetByUsage(mediumPool, config.mediumCount, usageMap);
      const pickedHard = selectUniqueSubsetByUsage(hardPool, config.hardCount, usageMap);

      let combined = [...pickedEasy, ...pickedMedium, ...pickedHard];
      let candidateSig = buildCanonicalSignature(combined.map((q) => q.id));

      // If this exact combination was already assigned to another student (when cycling pool), try random resamples for uniqueness
      if (existingSignatures.has(candidateSig)) {
        for (let retry = 0; retry < 25; retry++) {
          const retryEasy = cryptoShuffle(easyPool).slice(0, config.easyCount);
          const retryMedium = cryptoShuffle(mediumPool).slice(0, config.mediumCount);
          const retryHard = cryptoShuffle(hardPool).slice(0, config.hardCount);
          const retryCombined = [...retryEasy, ...retryMedium, ...retryHard];
          const retrySig = buildCanonicalSignature(retryCombined.map((q) => q.id));
          if (!existingSignatures.has(retrySig)) {
            combined = retryCombined;
            candidateSig = retrySig;
            break;
          }
        }
      }

      selectedQuestions = cryptoShuffle(combined);
    } else if (config.randomizeQuestions) {
      const targetCount = config.totalCount > 0 ? Math.min(config.totalCount, eligibleQuestions.length) : eligibleQuestions.length;
      if (targetCount > 0) {
        let picked = selectUniqueSubsetByUsage(eligibleQuestions, targetCount, usageMap);
        let sig = buildCanonicalSignature(picked.map((q) => q.id));
        if (existingSignatures.has(sig)) {
          for (let retry = 0; retry < 25; retry++) {
            const retryPicked = cryptoShuffle(eligibleQuestions).slice(0, targetCount);
            const retrySig = buildCanonicalSignature(retryPicked.map((q) => q.id));
            if (!existingSignatures.has(retrySig)) {
              picked = retryPicked;
              break;
            }
          }
        }
        selectedQuestions = cryptoShuffle(picked);
      }
    } else {
      // Manual selection: preserve explicit question order and count (no duplicate IDs)
      const seen = new Set();
      const deduped = [];
      for (const q of eligibleQuestions) {
        if (!seen.has(q.id)) {
          seen.add(q.id);
          deduped.push(q);
        }
      }
      const targetCount = config.totalCount > 0 ? Math.min(config.totalCount, deduped.length) : deduped.length;
      selectedQuestions = deduped.slice(0, targetCount);
    }

    // Strict uniqueness invariant
    const uniqueQuestionIds = [];
    const seenIds = new Set();
    const dedupedQuestions = [];
    for (const q of selectedQuestions) {
      const qId = String(q.id);
      if (!seenIds.has(qId)) {
        seenIds.add(qId);
        uniqueQuestionIds.push(qId);
        dedupedQuestions.push(q);
      }
    }

    const counts = countAllocationsByDifficulty(dedupedQuestions);

    // Validate counts match configured difficulty targets when difficulty allocation is enabled
    if (config.randomizeQuestions && config.hasDifficultyCounts) {
      if (
        counts.easy !== config.easyCount ||
        counts.medium !== config.mediumCount ||
        counts.hard !== config.hardCount
      ) {
        const err = new Error(
          `Allocated question difficulty counts (${counts.easy}/${counts.medium}/${counts.hard}) do not match configured (${config.easyCount}/${config.mediumCount}/${config.hard}).`
        );
        err.statusCode = 500;
        err.errorCode = 'ALLOCATION_COUNT_MISMATCH';
        throw err;
      }
    }

    const totalMarks = roundMarks(
      getAuthoritativeAssessmentMaxMarks(test, questions, testcases, uniqueQuestionIds)
    );
    const nowIso = new Date().toISOString();

    const allocationRecord = {
      id: `alloc-${test.id}-${studentId}-${attemptNumber}`,
      assessment_id: String(test.id),
      student_id: String(studentId),
      student_email: studentEmail || null,
      session_id: sessionId || null,
      attempt_number: Number(attemptNumber || 1),
      allocated_question_ids: uniqueQuestionIds,
      easy_count: counts.easy,
      medium_count: counts.medium,
      hard_count: counts.hard,
      total_marks: totalMarks,
      allocation_status: uniqueQuestionIds.length > 0 ? 'ALLOCATED' : 'PENDING',
      allocated_at: nowIso,
      updated_at: nowIso,
    };

    const persisted = await persistAllocationAtomically(allocationRecord);
    const persistedIds = Array.isArray(persisted.allocated_question_ids)
      ? persisted.allocated_question_ids.map(String)
      : uniqueQuestionIds;
    const persistedQuestions = persistedIds
      .map((id) => eligibleById.get(id) || questions.find((q) => String(q.id) === id))
      .filter(Boolean);
    const persistedCounts = countAllocationsByDifficulty(persistedQuestions);
    const persistedTotalMarks = roundMarks(
      getAuthoritativeAssessmentMaxMarks(test, questions, testcases, persistedIds)
    );

    return {
      allocation: {
        ...persisted,
        easy_count: persistedCounts.easy,
        medium_count: persistedCounts.medium,
        hard_count: persistedCounts.hard,
        total_marks: persistedTotalMarks,
      },
      allocatedQuestions: persistedQuestions,
      allocatedQuestionIds: persistedIds,
      counts: persistedCounts,
      totalMarks: persistedTotalMarks,
      isReused: persisted.id !== allocationRecord.id || Boolean(memoryStore.allocations.find((a) => a === persisted && a.allocated_at !== nowIso)),
    };
  });
}

export function getStudentAllocatedQuestionIds(studentId, studentEmail = null) {
  const allocatedIds = new Set();
  const normId = studentId ? String(studentId) : '';
  const normEmail = studentEmail ? String(studentEmail).trim().toLowerCase() : '';

  const matchesStudent = (rec) => {
    const rawRecId = rec?.student_id || rec?.candidateId || rec?.studentId;
    const recId = rawRecId !== undefined && rawRecId !== null ? String(rawRecId).trim() : '';
    const recEmail = (rec?.student_email || rec?.candidateEmail || '').toLowerCase();
    if (recId) {
      if (normId && recId === normId) return true;
      // Do not match historical records belonging to a different concrete user ID
      if (!normEmail || recId.toLowerCase() !== normEmail) return false;
    }
    return Boolean(normEmail && recEmail && recEmail === normEmail);
  };

  for (const alloc of memoryStore.allocations || []) {
    if (matchesStudent(alloc) && Array.isArray(alloc.allocated_question_ids)) {
      alloc.allocated_question_ids.forEach((id) => allocatedIds.add(String(id)));
    }
  }

  for (const sess of memoryStore.sessions || []) {
    if (matchesStudent(sess)) {
      const ids = sess.allocated_question_ids || sess.questionOrder;
      if (Array.isArray(ids)) {
        ids.forEach((id) => allocatedIds.add(String(id)));
      }
    }
  }

  return allocatedIds;
}
