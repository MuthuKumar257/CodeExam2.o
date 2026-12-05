import { memoryStore, supabase, isSupabaseConfigured, savePersistentStore, persistRecordToSupabase, unpackSupabaseRow } from './supabaseService.js';
import { logger } from '../utils/logger.js';
import { validateQuestionTestCaseMarks, isHiddenTestCase, hasConfiguredMark } from './scoringService.js';
import { normalizeDifficulty, getStudentAllocatedQuestionIds } from './allocationService.js';

const QUESTION_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const BULK_DELETE_CHUNK_SIZE = 100;

function isPrivilegedRole(role) {
  const upper = String(role || 'STUDENT').toUpperCase();
  return upper === 'ADMIN' || upper === 'FACULTY';
}

function stripTestcaseSecrets(tc) {
  if (!tc || typeof tc !== 'object') return tc;
  const { marks: _m, points: _p, weight: _w, ...rest } = tc;
  return rest;
}

export function sanitizeQuestionForRole(rawQuestion, role = 'STUDENT') {
  const question = normalizeQuestionRow(rawQuestion);
  if (!question || typeof question !== 'object') return question;
  if (isPrivilegedRole(role)) return question;

  const publicTestCases = Array.isArray(question.testCases)
    ? question.testCases
        .filter((tc) => !isHiddenTestCase(tc))
        .map(stripTestcaseSecrets)
    : undefined;

  const publicLowerTestcases = Array.isArray(question.testcases)
    ? question.testcases
        .filter((tc) => !isHiddenTestCase(tc))
        .map(stripTestcaseSecrets)
    : undefined;

  const publicOnlySummary = Array.isArray(question.public_testcases)
    ? question.public_testcases.filter((tc) => !isHiddenTestCase(tc)).map(stripTestcaseSecrets)
    : undefined;

  const sanitized = { ...question };
  delete sanitized.data;
  delete sanitized.pointsPerHiddenTestCase;
  delete sanitized.points_per_hidden_testcase;
  sanitized.hiddenTestCases = [];
  if (publicTestCases !== undefined) sanitized.testCases = publicTestCases;
  if (publicLowerTestcases !== undefined) sanitized.testcases = publicLowerTestcases;
  if (publicOnlySummary !== undefined) sanitized.public_testcases = publicOnlySummary;
  return sanitized;
}

function normalizeQuestionRow(q) {
  if (!q || typeof q !== 'object') return q;
  const unpacked = q.data && typeof q.data === 'object' ? { ...q.data, ...q } : { ...q };
  return {
    ...unpacked,
    difficulty: normalizeDifficulty(unpacked.difficulty, { fallback: 'EASY' }),
  };
}

async function deleteQuestionRowsFromSupabase(ids) {
  if (!ids || ids.length === 0) return new Set();

  for (const tcTable of ['testcases', 'test_cases']) {
    const { error: tcError } = await supabase.from(tcTable).delete().in('question_id', ids);
    if (tcError && tcError.code !== 'PGRST205') {
      throw tcError;
    }
  }

  const { data, error } = await supabase
    .from('questions')
    .delete()
    .in('id', ids)
    .select('id');

  if (error) {
    throw error;
  }

  return new Set((data || []).map((row) => String(row.id)));
}

function normalizeTestcases(questionId, cases) {
  return cases.map((tc, index) => {
    const isHidden = isHiddenTestCase(tc);
    const configured = hasConfiguredMark(tc) ? Number(tc.marks ?? tc.points) : undefined;
    const normalizedMark = isHidden
      ? (configured !== undefined && Number.isFinite(configured) ? configured : undefined)
      : (configured !== undefined && Number.isFinite(configured) ? configured : undefined);
    return {
      ...tc,
      id: tc.id || `tc-${index}`,
      question_id: tc.question_id || questionId,
      input: String(tc.input ?? ''),
      expected_output: String(tc.expected_output ?? tc.expectedOutput ?? tc.output ?? ''),
      is_hidden: isHidden,
      ...(normalizedMark !== undefined ? { marks: normalizedMark, points: normalizedMark } : {}),
    };
  });
}

export class QuestionService {
  static async listQuestions(role = 'STUDENT', { page = 1, limit = 50, difficulty, user = null } = {}) {
    const p = Math.max(1, Number(page));
    const l = Math.max(1, Number(limit));
    const privileged = isPrivilegedRole(role);

    if (!privileged) {
      const allocatedIds = getStudentAllocatedQuestionIds(user?.id, user?.email);
      if (allocatedIds.size === 0) {
        return {
          data: [],
          pagination: { page: p, limit: l, total: 0, hasMore: false },
        };
      }
      let studentQuestions = memoryStore.questions.filter((q) => allocatedIds.has(String(q.id)));
      if (difficulty) {
        studentQuestions = studentQuestions.filter(
          (q) => normalizeDifficulty(q.difficulty) === normalizeDifficulty(difficulty)
        );
      }
      const total = studentQuestions.length;
      const startIndex = (p - 1) * l;
      const paginated = studentQuestions.slice(startIndex, startIndex + l).map((q) => {
        const allTestcases = memoryStore.testcases.filter((tc) => tc.question_id === q.id);
        return sanitizeQuestionForRole({
          ...q,
          total_testcases: allTestcases.length,
          public_testcases: allTestcases.filter((tc) => !tc.is_hidden),
        }, role);
      });
      return {
        data: paginated,
        pagination: { page: p, limit: l, total, hasMore: p * l < total },
      };
    }

    let questions = memoryStore.questions;
    if (difficulty) {
      questions = questions.filter((q) => normalizeDifficulty(q.difficulty) === normalizeDifficulty(difficulty));
    }

    if (isSupabaseConfigured && supabase) {
      try {
        let query = supabase.from('questions').select('*', { count: 'exact' }).order('created_at', { ascending: false });
        if (difficulty) query = query.eq('difficulty', difficulty.toUpperCase());
        const from = (p - 1) * l;
        const to = from + l - 1;
        const { data, count, error } = await query.range(from, to);
        if (!error && Array.isArray(data)) {
          const total = count ?? data.length;
          const mapped = data.map((row) => {
            const q = normalizeQuestionRow(row);
            const allTestcases = memoryStore.testcases.filter((tc) => tc.question_id === q.id);
            return sanitizeQuestionForRole({
              ...q,
              total_testcases: allTestcases.length,
              public_testcases: allTestcases.filter((tc) => !tc.is_hidden),
            }, role);
          });
          return {
            data: mapped,
            pagination: {
              page: p,
              limit: l,
              total,
              hasMore: p * l < total,
            },
          };
        }
      } catch (err) {
        logger.warn('Supabase list questions fallback:', err.message);
      }
    }

    const total = questions.length;
    const startIndex = (p - 1) * l;
    const paginated = questions.slice(startIndex, startIndex + l).map((q) => {
      const allTestcases = memoryStore.testcases.filter((tc) => tc.question_id === q.id);
      return sanitizeQuestionForRole({
        ...q,
        total_testcases: allTestcases.length,
        public_testcases: allTestcases.filter((tc) => !tc.is_hidden),
      }, role);
    });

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

  static async getQuestionById(id, role = 'STUDENT') {
    let question = memoryStore.questions.find((q) => q.id === id);

    if (!question && isSupabaseConfigured && supabase) {
      try {
        const { data, error } = await supabase.from('questions').select('*').eq('id', id).maybeSingle();
        if (!error && data) {
          question = unpackSupabaseRow(data);
        }
      } catch (err) {
        logger.warn('Supabase get question fallback:', err.message);
      }
    }

    if (!question) return null;

    const testcases = memoryStore.testcases.filter((tc) => tc.question_id === id);
    const privileged = isPrivilegedRole(role);
    const visibleTestcases = privileged
      ? testcases
      : testcases.filter((tc) => !tc.is_hidden).map(stripTestcaseSecrets);

    return sanitizeQuestionForRole({
      ...question,
      testcases: visibleTestcases,
    }, role);
  }

  static async createQuestion(data) {
    const id = data.id || `q-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const maxMarks = Number(data.marks ?? data.points ?? 20);
    const incomingCases = Array.isArray(data.testcases)
      ? data.testcases
      : Array.isArray(data.testCases)
      ? data.testCases
      : [
          ...(Array.isArray(data.sampleTestCases) ? data.sampleTestCases.map((tc) => ({ ...tc, is_hidden: false })) : []),
          ...(Array.isArray(data.hiddenTestCases) ? data.hiddenTestCases.map((tc) => ({ ...tc, is_hidden: true })) : []),
        ];

    if (incomingCases.length > 0) {
      validateQuestionTestCaseMarks({
        questionMaxMarks: maxMarks,
        testcases: incomingCases,
      });
    }

    const normalizedDifficulty = normalizeDifficulty(data.difficulty, { strict: true, fallback: 'EASY' });

    const newQuestion = {
      ...data,
      id,
      title: data.title || 'Untitled Question',
      description: data.description || data.problemStatement || '',
      input_format: data.input_format || data.inputFormat || '',
      output_format: data.output_format || data.outputFormat || '',
      constraints: data.constraints || '',
      difficulty: normalizedDifficulty,
      marks: maxMarks,
      points: maxMarks,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    memoryStore.questions.unshift(newQuestion);

    if (isSupabaseConfigured && supabase) {
      await persistRecordToSupabase('questions', {
        id: newQuestion.id,
        title: newQuestion.title,
        type: newQuestion.type || 'CODING',
        problem_statement: newQuestion.description || '',
        input_format: newQuestion.input_format || '',
        output_format: newQuestion.output_format || '',
        constraints: newQuestion.constraints || '',
        explanation: newQuestion.explanation || '',
        points: maxMarks,
        difficulty: newQuestion.difficulty,
        tags: Array.isArray(newQuestion.tags) ? newQuestion.tags : [],
        starter_code: newQuestion.starter_code || newQuestion.starterCode || '',
        function_signature: newQuestion.function_signature || newQuestion.functionSignature || {},
        data: newQuestion,
        created_at: newQuestion.created_at,
        updated_at: newQuestion.updated_at,
      });
    }

    // Save initial testcases if provided (after parent question exists cleanly)
    if (incomingCases.length > 0) {
      for (const tc of incomingCases) {
        await this.addTestcase(id, tc);
      }
    }

    savePersistentStore(true);
    return newQuestion;
  }

  static async updateQuestion(id, data) {
    const index = memoryStore.questions.findIndex((q) => q.id === id);
    if (index === -1) return null;

    const existing = memoryStore.questions[index];
    const maxMarks = Number(data.marks ?? data.points ?? existing.marks ?? existing.points ?? 20);
    const incomingCases = Array.isArray(data.testcases)
      ? data.testcases
      : Array.isArray(data.testCases)
      ? data.testCases
      : memoryStore.testcases.filter((tc) => tc.question_id === id);

    if (incomingCases.length > 0) {
      validateQuestionTestCaseMarks({
        questionMaxMarks: maxMarks,
        testcases: incomingCases,
      });
    }

    const normalizedDifficulty = data.difficulty !== undefined
      ? normalizeDifficulty(data.difficulty, { strict: true, fallback: existing.difficulty || 'EASY' })
      : normalizeDifficulty(existing.difficulty, { fallback: 'EASY' });

    const updated = {
      ...existing,
      ...data,
      id,
      difficulty: normalizedDifficulty,
      marks: maxMarks,
      points: maxMarks,
      updated_at: new Date().toISOString(),
    };
    memoryStore.questions[index] = updated;

    if (isSupabaseConfigured && supabase) {
      try {
        await persistRecordToSupabase('questions', {
          id,
          title: updated.title,
          type: updated.type || 'CODING',
          problem_statement: updated.description || updated.problemStatement || '',
          input_format: updated.input_format || updated.inputFormat || '',
          output_format: updated.output_format || updated.outputFormat || '',
          constraints: updated.constraints || '',
          explanation: updated.explanation || '',
          points: maxMarks,
          difficulty: updated.difficulty || 'MEDIUM',
          tags: Array.isArray(updated.tags) ? updated.tags : [],
          starter_code: updated.starter_code || updated.starterCode || '',
          function_signature: updated.function_signature || updated.functionSignature || {},
          data: updated,
          updated_at: updated.updated_at,
        });
      } catch (err) {
        memoryStore.questions[index] = existing;
        throw err;
      }
    }

    const hasExplicitCases =
      Array.isArray(data.testcases) ||
      Array.isArray(data.testCases) ||
      Array.isArray(data.sampleTestCases) ||
      Array.isArray(data.hiddenTestCases);
    if (hasExplicitCases) {
      const normalizedCases = Array.isArray(data.testcases)
        ? data.testcases
        : Array.isArray(data.testCases)
        ? data.testCases
        : [
            ...(Array.isArray(data.sampleTestCases) ? data.sampleTestCases.map((tc) => ({ ...tc, is_hidden: false })) : []),
            ...(Array.isArray(data.hiddenTestCases) ? data.hiddenTestCases.map((tc) => ({ ...tc, is_hidden: true })) : []),
          ];
      const existingCaseIds = memoryStore.testcases.filter((tc) => tc.question_id === id).map((tc) => String(tc.id));
      memoryStore.testcases = memoryStore.testcases.filter((tc) => tc.question_id !== id);
      const nextCaseIds = new Set();
      for (const tc of normalizedCases) {
        const added = await this.addTestcase(id, tc);
        nextCaseIds.add(String(added.id));
      }
      if (isSupabaseConfigured && supabase) {
        const obsoleteIds = existingCaseIds.filter((cid) => !nextCaseIds.has(cid));
        if (obsoleteIds.length > 0) {
          await supabase.from('testcases').delete().in('id', obsoleteIds);
        }
      }
    }

    savePersistentStore(true);
    return updated;
  }

  static async deleteQuestion(id) {
    if (!id || !QUESTION_ID_REGEX.test(String(id))) {
      const err = new Error('Invalid question ID.');
      err.statusCode = 400;
      err.errorCode = 'INVALID_QUESTION_ID';
      throw err;
    }

    if (process.env.NODE_ENV === 'production' && (!isSupabaseConfigured || !supabase)) {
      const err = new Error('Persistent database is unavailable.');
      err.statusCode = 503;
      err.errorCode = 'DATABASE_UNAVAILABLE';
      throw err;
    }

    if (!memoryStore.deletedQuestionIds) memoryStore.deletedQuestionIds = new Set();

    let existed = memoryStore.questions.some((q) => String(q.id) === String(id));

    if (isSupabaseConfigured && supabase) {
      const deletedSet = await deleteQuestionRowsFromSupabase([String(id)]);
      existed = existed || deletedSet.has(String(id));
    }

    if (!existed && !memoryStore.deletedQuestionIds.has(String(id))) {
      return false;
    }

    memoryStore.deletedQuestionIds.add(String(id));
    memoryStore.questions = memoryStore.questions.filter((q) => String(q.id) !== String(id));
    memoryStore.testcases = memoryStore.testcases.filter((tc) => String(tc.question_id) !== String(id));
    savePersistentStore(true);

    return true;
  }

  static async bulkDeleteQuestions(rawIds = []) {
    if (!Array.isArray(rawIds)) {
      const err = new Error('questionIds must be an array.');
      err.statusCode = 400;
      err.errorCode = 'INVALID_QUESTION_IDS';
      throw err;
    }

    const uniqueIds = [];
    const seen = new Set();
    for (const rawId of rawIds) {
      if (typeof rawId !== 'string' || !QUESTION_ID_REGEX.test(rawId.trim())) {
        const err = new Error('All question IDs must be valid non-empty identifiers.');
        err.statusCode = 400;
        err.errorCode = 'INVALID_QUESTION_ID';
        throw err;
      }
      const trimmed = rawId.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        uniqueIds.push(trimmed);
      }
    }

    if (uniqueIds.length === 0) {
      const err = new Error('At least one question ID must be selected for deletion.');
      err.statusCode = 400;
      err.errorCode = 'EMPTY_SELECTION';
      throw err;
    }

    if (process.env.NODE_ENV === 'production' && (!isSupabaseConfigured || !supabase)) {
      const err = new Error('Persistent database is unavailable.');
      err.statusCode = 503;
      err.errorCode = 'DATABASE_UNAVAILABLE';
      throw err;
    }

    if (!memoryStore.deletedQuestionIds) memoryStore.deletedQuestionIds = new Set();

    const deletedIds = [];
    const notFoundIds = [];
    const failed = [];

    if (isSupabaseConfigured && supabase) {
      for (let i = 0; i < uniqueIds.length; i += BULK_DELETE_CHUNK_SIZE) {
        const chunk = uniqueIds.slice(i, i + BULK_DELETE_CHUNK_SIZE);
        try {
          const deletedSet = await deleteQuestionRowsFromSupabase(chunk);
          for (const id of chunk) {
            if (deletedSet.has(id)) {
              deletedIds.push(id);
            } else {
              notFoundIds.push(id);
            }
          }
        } catch (batchErr) {
          logger.warn('Supabase bulk delete chunk failed, falling back to per-ID delete:', batchErr?.message || batchErr);
          for (const id of chunk) {
            try {
              const deletedSet = await deleteQuestionRowsFromSupabase([id]);
              if (deletedSet.has(id)) {
                deletedIds.push(id);
              } else {
                notFoundIds.push(id);
              }
            } catch (singleErr) {
              failed.push({
                id,
                error: singleErr?.message || 'Failed to delete question from database.',
              });
            }
          }
        }
      }
    } else {
      const existingIds = new Set(memoryStore.questions.map((q) => String(q.id)));
      for (const id of uniqueIds) {
        if (existingIds.has(id)) {
          deletedIds.push(id);
        } else {
          notFoundIds.push(id);
        }
      }
    }

    const removedSet = new Set([...deletedIds, ...notFoundIds]);
    if (removedSet.size > 0) {
      for (const id of deletedIds) {
        memoryStore.deletedQuestionIds.add(id);
      }
      memoryStore.questions = memoryStore.questions.filter((q) => !removedSet.has(String(q.id)));
      memoryStore.testcases = memoryStore.testcases.filter((tc) => !removedSet.has(String(tc.question_id)));
      savePersistentStore(true);
    }

    return {
      deletedIds,
      notFoundIds,
      failed,
      deletedCount: deletedIds.length,
      requestedCount: uniqueIds.length,
    };
  }

  static async getTestcases(questionId, role = 'STUDENT') {
    const cases = memoryStore.testcases.filter((tc) => tc.question_id === questionId);
    if (!isPrivilegedRole(role)) {
      return cases.filter((tc) => !tc.is_hidden).map(stripTestcaseSecrets);
    }
    return cases;
  }

  static async getAllTestcasesForEvaluation(questionId) {
    let cases = memoryStore.testcases.filter((tc) => tc.question_id === questionId);
    if (cases.length > 0) return normalizeTestcases(questionId, cases);

    // Check memoryStore question embedded testcases
    const question = memoryStore.questions.find((q) => q.id === questionId);
    if (question) {
      if (Array.isArray(question.testcases) && question.testcases.length > 0) {
        return normalizeTestcases(questionId, question.testcases);
      }
      if (Array.isArray(question.testCases) && question.testCases.length > 0) {
        return normalizeTestcases(questionId, question.testCases.map((tc, idx) => ({
          id: tc.id || `tc-${idx}`,
          question_id: questionId,
          input: String(tc.input ?? ''),
          expected_output: String(tc.expectedOutput ?? tc.expected_output ?? tc.output ?? ''),
          is_hidden: Boolean(tc.isPublic === false || tc.is_hidden),
          marks: tc.points ?? tc.marks,
          points: tc.points ?? tc.marks,
        })));
      }
      const sample = (question.sampleTestCases || []).map((tc, idx) => ({
        id: `tc-sample-${idx}`,
        question_id: questionId,
        input: String(tc.input ?? ''),
        expected_output: String(tc.output ?? tc.expectedOutput ?? ''),
        is_hidden: false,
      }));
      const hidden = (question.hiddenTestCases || []).map((tc, idx) => ({
        id: `tc-hidden-${idx}`,
        question_id: questionId,
        input: String(tc.input ?? ''),
        expected_output: String(tc.output ?? tc.expectedOutput ?? ''),
        is_hidden: true,
      }));
      if (sample.length > 0 || hidden.length > 0) {
        return normalizeTestcases(questionId, [...sample, ...hidden]);
      }
    }

    // Try fetching from Supabase if configured
    if (isSupabaseConfigured && supabase) {
      try {
        const { data: dbCases, error: tcErr } = await supabase
          .from('testcases')
          .select('*')
          .eq('question_id', questionId);
        if (!tcErr && Array.isArray(dbCases) && dbCases.length > 0) {
          return normalizeTestcases(questionId, dbCases);
        }

        const { data: qData, error: qErr } = await supabase
          .from('questions')
          .select('*')
          .eq('id', questionId)
          .maybeSingle();
        if (!qErr && qData) {
          const rawQ = qData.data && typeof qData.data === 'object' ? { ...qData.data, ...qData } : qData;
          if (Array.isArray(rawQ.testcases) && rawQ.testcases.length > 0) {
            return normalizeTestcases(questionId, rawQ.testcases);
          }
          if (Array.isArray(rawQ.testCases) && rawQ.testCases.length > 0) {
            return normalizeTestcases(questionId, rawQ.testCases.map((tc, idx) => ({
              id: tc.id || `tc-${idx}`,
              question_id: questionId,
              input: String(tc.input ?? ''),
              expected_output: String(tc.expectedOutput ?? tc.expected_output ?? tc.output ?? ''),
              is_hidden: Boolean(tc.isPublic === false || tc.is_hidden),
              marks: tc.points ?? tc.marks,
              points: tc.points ?? tc.marks,
            })));
          }
          const sample = (rawQ.sampleTestCases || []).map((tc, idx) => ({
            id: `tc-sample-${idx}`,
            question_id: questionId,
            input: String(tc.input ?? ''),
            expected_output: String(tc.output ?? tc.expectedOutput ?? ''),
            is_hidden: false,
          }));
          const hidden = (rawQ.hiddenTestCases || []).map((tc, idx) => ({
            id: `tc-hidden-${idx}`,
            question_id: questionId,
            input: String(tc.input ?? ''),
            expected_output: String(tc.output ?? tc.expectedOutput ?? ''),
            is_hidden: true,
          }));
          if (sample.length > 0 || hidden.length > 0) {
            return normalizeTestcases(questionId, [...sample, ...hidden]);
          }
        }
      } catch (err) {
        logger.warn('Supabase getAllTestcasesForEvaluation fallback error:', err.message);
      }
    }

    return [];
  }

  static async addTestcase(questionId, data) {
    const id = data.id || `tc-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const isHidden = isHiddenTestCase(data);
    const hasMark = hasConfiguredMark(data);
    const numericMark = hasMark ? Number(data.marks ?? data.points) : null;
    const newTestcase = {
      id,
      question_id: questionId,
      input: String(data.input ?? ''),
      expected_output: String(data.expected_output ?? data.expectedOutput ?? data.output ?? ''),
      is_hidden: isHidden,
      ...(numericMark !== null && Number.isFinite(numericMark)
        ? { marks: numericMark, points: numericMark, weight: numericMark }
        : {}),
      created_at: new Date().toISOString(),
    };

    if (isSupabaseConfigured && supabase) {
      await persistRecordToSupabase('testcases', {
        id: newTestcase.id,
        question_id: newTestcase.question_id,
        input: newTestcase.input,
        expected_output: newTestcase.expected_output,
        is_hidden: newTestcase.is_hidden,
        marks: numericMark,
        weight: numericMark ?? 1.0,
        data: newTestcase,
        created_at: newTestcase.created_at,
      });
    }

    memoryStore.testcases.push(newTestcase);
    savePersistentStore();
    return newTestcase;
  }

  static async updateTestcase(id, data) {
    const index = memoryStore.testcases.findIndex((tc) => tc.id === id);
    if (index === -1) return null;

    const existing = memoryStore.testcases[index];
    const hasMark = hasConfiguredMark(data);
    const numericMark = hasMark ? Number(data.marks ?? data.points) : (existing.marks ?? existing.points ?? null);

    const updated = {
      ...existing,
      ...data,
      id,
      ...(data.expectedOutput !== undefined ? { expected_output: String(data.expectedOutput) } : {}),
      ...(data.isPublic !== undefined ? { is_hidden: data.isPublic === false } : {}),
      ...(numericMark !== null && Number.isFinite(Number(numericMark))
        ? { marks: Number(numericMark), points: Number(numericMark), weight: Number(numericMark) }
        : {}),
    };

    if (isSupabaseConfigured && supabase) {
      await persistRecordToSupabase('testcases', {
        id,
        question_id: updated.question_id,
        input: updated.input,
        expected_output: updated.expected_output,
        is_hidden: Boolean(updated.is_hidden),
        marks: updated.marks ?? null,
        weight: updated.marks ?? 1.0,
        data: updated,
      });
    }

    memoryStore.testcases[index] = updated;
    savePersistentStore();
    return updated;
  }

  static async deleteTestcase(id) {
    const index = memoryStore.testcases.findIndex((tc) => tc.id === id);
    if (index === -1) return false;

    memoryStore.testcases.splice(index, 1);

    if (isSupabaseConfigured && supabase) {
      try {
        await supabase.from('testcases').delete().eq('id', id);
      } catch (err) {
        logger.warn('Supabase delete testcase fallback:', err.message);
      }
    }

    return true;
  }
}
