import { memoryStore, supabase, isSupabaseConfigured, persistRecordToSupabase, unpackSupabaseRow, savePersistentStore } from './supabaseService.js';
import { QuestionService, sanitizeQuestionForRole } from './questionService.js';
import { getAuthoritativeAssessmentMaxMarks, roundMarks } from './scoringService.js';
import {
  getAssessmentAllocationConfig,
  getEligibleQuestionsForAssessment,
  validateAssessmentAllocationConfig,
  normalizeQuestionRecord,
} from './allocationService.js';
import { logger } from '../utils/logger.js';

function isPrivileged(role) {
  const upper = String(role || 'STUDENT').toUpperCase();
  return upper === 'ADMIN' || upper === 'FACULTY';
}

const STUDENT_RESULT_FIELDS = [
  'candidateResults',
  'candidate_results',
  'studentResults',
  'student_results',
  'results',
  'leaderboard',
  'rankings',
  'studentRankings',
  'student_rankings',
  'topPerformers',
  'top_performers',
  'statistics',
  'aggregateStatistics',
  'aggregate_statistics',
  'performance',
  'performanceData',
];

function removeStudentResultFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const sanitized = { ...value };
  for (const key of STUDENT_RESULT_FIELDS) {
    delete sanitized[key];
  }
  return sanitized;
}

function findStudentAllocationIdsForTest(testId, user) {
  if (!user) return [];
  const uid = user.id ? String(user.id) : '';
  const email = user.email ? String(user.email).trim().toLowerCase() : '';

  const matches = (rec) => {
    const rId = rec?.student_id || rec?.candidateId || rec?.studentId;
    const rEmail = (rec?.student_email || rec?.candidateEmail || '').toLowerCase();
    return Boolean(
      (uid && rId && String(rId) === uid) ||
      (email && rEmail && rEmail === email) ||
      (email && rId && String(rId).toLowerCase() === email)
    );
  };

  const alloc = (memoryStore.allocations || []).find(
    (a) => String(a.assessment_id) === String(testId) && matches(a) && Array.isArray(a.allocated_question_ids)
  );
  if (alloc) return alloc.allocated_question_ids.map(String);

  const sess = (memoryStore.sessions || []).find(
    (s) =>
      String(s.test_id || s.assessmentId) === String(testId) &&
      matches(s) &&
      Array.isArray(s.allocated_question_ids || s.questionOrder)
  );
  return sess ? (sess.allocated_question_ids || sess.questionOrder).map(String) : [];
}

export class TestService {
  static async listTests(filter = {}) {
    const page = Math.max(1, Number(filter.page || 1));
    const limit = Math.max(1, Number(filter.limit || 50));

    let tests = memoryStore.tests.filter((t) => !t.is_deleted && t.status !== 'DELETED');

    if (filter.facultyId) {
      tests = tests.filter((t) => t.faculty_id === filter.facultyId);
    }
    if (filter.status) {
      tests = tests.filter((t) => t.status?.toUpperCase() === filter.status?.toUpperCase());
    }

    if (isSupabaseConfigured && supabase) {
      try {
        let query = supabase.from('assessments').select('*', { count: 'exact' }).eq('is_deleted', false);
        if (filter.facultyId) query = query.eq('faculty_id', filter.facultyId);
        if (filter.status) query = query.eq('status', filter.status.toUpperCase());
        const from = (page - 1) * limit;
        const to = from + limit - 1;
        const { data, count, error } = await query.range(from, to);
        if (!error && Array.isArray(data) && data.length > 0) {
          const total = count ?? data.length;
          const unpackedData = data.map(unpackSupabaseRow);
          return {
            data: unpackedData,
            pagination: {
              page,
              limit,
              total,
              hasMore: page * limit < total,
            },
          };
        }
      } catch (err) {
        logger.warn('Supabase list tests fallback:', err.message);
      }
    }

    const total = tests.length;
    const startIndex = (page - 1) * limit;
    const paginated = tests.slice(startIndex, startIndex + limit).map(unpackSupabaseRow);

    return {
      data: paginated,
      pagination: {
        page,
        limit,
        total,
        hasMore: page * limit < total,
      },
    };
  }

  static async getTestById(id, role = 'STUDENT', user = null) {
    let test = memoryStore.tests.find((t) => t.id === id && !t.is_deleted);
    if (!test && isSupabaseConfigured && supabase) {
      try {
        const { data } = await supabase.from('assessments').select('*').eq('id', id).maybeSingle();
        if (data) {
          test = unpackSupabaseRow(data);
          memoryStore.tests.push(test);
        }
      } catch {}
    }
    if (!test) return null;

    if (!isPrivileged(role)) {
      const allocatedIds = findStudentAllocationIdsForTest(id, user);
      const allocatedQuestions = [];
      for (const qId of allocatedIds) {
        const found = await QuestionService.getQuestionById(qId, role);
        if (found) allocatedQuestions.push(found);
      }
      return this.sanitizeTestForRole(
        {
          ...test,
          questions: allocatedQuestions,
        },
        role,
        user
      );
    }

    // Privileged users get the full eligible question pool
    const allQuestionsRes = await QuestionService.listQuestions('FACULTY', { limit: 1000 });
    const allQuestions = Array.isArray(allQuestionsRes?.data) ? allQuestionsRes.data : [];
    const eligible = getEligibleQuestionsForAssessment(test, allQuestions);

    return {
      ...test,
      questions: eligible,
    };
  }

  static sanitizeTestForRole(test, role = 'STUDENT', user = null) {
    if (!test || typeof test !== 'object') return test;
    if (isPrivileged(role)) return test;

    const allocatedIds = findStudentAllocationIdsForTest(test.id, user);
    const allocatedSet = new Set(allocatedIds);
    const bankQuestions = (memoryStore.questions || []).map(normalizeQuestionRecord);
    const sourceQuestions = [
      ...(Array.isArray(test.questions) ? test.questions.filter((q) => q && typeof q === 'object') : []),
      ...bankQuestions,
    ];
    const sourceById = new Map(sourceQuestions.map((q) => [String(q.id), q]));
    const studentQuestions = allocatedIds
      .map((qId) => sourceById.get(String(qId)))
      .filter(Boolean)
      .map((q) => sanitizeQuestionForRole(q, role));

    const sanitized = removeStudentResultFields({
      ...test,
      questions: studentQuestions,
      question_ids: allocatedIds,
      questionIds: allocatedIds,
      allocated_question_ids: allocatedIds,
    });
    delete sanitized.question_pool_ids;
    delete sanitized.questionPoolIds;

    if (sanitized.data && typeof sanitized.data === 'object') {
      const {
        questions: _dq,
        questionIds: _dqids,
        question_ids: _dq_ids,
        questionPoolIds: _dqpids,
        question_pool_ids: _dqp_ids,
        ...remainingData
      } = sanitized.data;
      sanitized.data = {
        ...removeStudentResultFields(remainingData),
        questions: Array.isArray(test.data?.questions)
          ? test.data.questions
              .filter((q) => typeof q === 'object' && allocatedSet.has(String(q.id)))
              .map((q) => sanitizeQuestionForRole(q, role))
          : studentQuestions,
      };
    }
    return sanitized;
  }

  static async createTest(data, facultyId = 'usr-faculty-01', facultyName = 'Faculty Member') {
    const id = data.id || `test-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const questionIds = Array.isArray(data.question_ids)
      ? data.question_ids
      : Array.isArray(data.questionIds)
      ? data.questionIds
      : Array.isArray(data.questions)
      ? data.questions.map((q) => (typeof q === 'string' ? q : q.id)).filter(Boolean)
      : [];

    const allocCfg = getAssessmentAllocationConfig({ ...data, question_ids: questionIds });
    const statusUpper = String(data.status || 'ACTIVE').toUpperCase();
    if (statusUpper !== 'DRAFT') {
      validateAssessmentAllocationConfig({ ...data, question_ids: questionIds }, memoryStore.questions);
    }

    const explicitEqual = data.is_equal_marks ?? data.isEqualMarks;
    const isEqualMarks =
      explicitEqual !== undefined
        ? Boolean(explicitEqual)
        : !(allocCfg.randomizeQuestions && allocCfg.hasDifficultyCounts);
    const marksPerQuestion = data.marks_per_question ?? data.marksPerQuestion ?? (isEqualMarks ? 20 : null);

    let totalMarks = 0;
    if (isEqualMarks && marksPerQuestion) {
      const count = allocCfg.totalCount || questionIds.length || 1;
      totalMarks = roundMarks(count * Number(marksPerQuestion));
    } else if (questionIds.length > 0 && !allocCfg.randomizeQuestions) {
      totalMarks = getAuthoritativeAssessmentMaxMarks(
        { is_equal_marks: isEqualMarks, marks_per_question: marksPerQuestion, question_ids: questionIds },
        memoryStore.questions,
        memoryStore.testcases
      );
    } else if (allocCfg.randomizeQuestions && allocCfg.hasDifficultyCounts) {
      const eligible = getEligibleQuestionsForAssessment({ ...data, question_ids: questionIds }, memoryStore.questions);
      const avgMarks = (diff) => {
        const list = eligible.filter((q) => q.difficulty === diff);
        if (list.length === 0) return 0;
        const sum = list.reduce((acc, q) => acc + Number(q.marks ?? q.points ?? 20), 0);
        return sum / list.length;
      };
      totalMarks = roundMarks(
        allocCfg.easyCount * avgMarks('EASY') +
        allocCfg.mediumCount * avgMarks('MEDIUM') +
        allocCfg.hardCount * avgMarks('HARD')
      );
    }
    if (totalMarks <= 0) totalMarks = Number(data.total_marks || data.totalMarks || 100);

    const durationMinutes = Number(data.duration_minutes || data.durationMinutes || data.duration || 60);
    const startTime = data.start_time || data.startTime || new Date().toISOString();
    const endTime = data.end_time || data.endTime || new Date(Date.now() + 7 * 86400000).toISOString();

    const resultsPublished = Boolean(
      data.resultsPublished ??
      data.results_published ??
      data.showResultsToStudents ??
      data.securitySettings?.showResultsToStudents ??
      false
    );

    const { data: _ignoreNestedData, ...cleanInputData } = data || {};
    const assignedClassIds = Array.isArray(data.assignedClassIds ?? data.assigned_class_ids)
      ? (data.assignedClassIds ?? data.assigned_class_ids)
      : (data.classId || data.class_id ? [data.classId || data.class_id] : []);
    const candidateIds = Array.isArray(data.candidateIds ?? data.candidate_ids)
      ? (data.candidateIds ?? data.candidate_ids)
      : [];
    const negativeMarking = Number(data.negativeMarking ?? data.negative_marking ?? 0) || 0;

    const newTest = {
      ...cleanInputData,
      id,
      title: data.title || 'Untitled Assessment',
      description: data.description || '',
      instructions: data.instructions || 'Read all instructions carefully before starting.',
      duration_minutes: durationMinutes,
      durationMinutes,
      start_time: startTime,
      startTime,
      end_time: endTime,
      endTime,
      assignedClassIds,
      assigned_class_ids: assignedClassIds,
      candidateIds,
      candidate_ids: candidateIds,
      ...(data.classId || data.class_id ? { classId: data.classId || data.class_id, class_id: data.classId || data.class_id } : {}),
      negativeMarking,
      negative_marking: negativeMarking,
      randomize_questions: allocCfg.randomizeQuestions,
      randomizeQuestions: allocCfg.randomizeQuestions,
      easy_count: allocCfg.easyCount,
      easyCount: allocCfg.easyCount,
      medium_count: allocCfg.mediumCount,
      mediumCount: allocCfg.mediumCount,
      hard_count: allocCfg.hardCount,
      hardCount: allocCfg.hardCount,
      total_questions_count: allocCfg.totalCount,
      totalQuestionsCount: allocCfg.totalCount,
      questions_per_candidate: allocCfg.totalCount || Number(data.questions_per_candidate ?? data.questionsPerCandidate ?? questionIds.length) || 0,
      questionsPerCandidate: allocCfg.totalCount || Number(data.questions_per_candidate ?? data.questionsPerCandidate ?? questionIds.length) || 0,
      question_pool_mode: allocCfg.poolMode,
      questionPoolMode: allocCfg.poolMode,
      question_pool_ids: allocCfg.poolMode === 'CUSTOM' ? questionIds : [],
      questionPoolIds: allocCfg.poolMode === 'CUSTOM' ? questionIds : [],
      difficulty_distribution: {
        easy: allocCfg.easyCount,
        medium: allocCfg.mediumCount,
        hard: allocCfg.hardCount,
        total: allocCfg.totalCount,
      },
      is_equal_marks: isEqualMarks,
      isEqualMarks,
      marks_per_question: marksPerQuestion,
      marksPerQuestion,
      total_marks: totalMarks,
      totalMarks,
      passing_marks: Number(data.passing_marks || Math.round(totalMarks * 0.4)),
      resultsPublished,
      results_published: resultsPublished,
      showResultsToStudents: resultsPublished,
      securitySettings: {
        ...(data.securitySettings || {}),
        showResultsToStudents: resultsPublished,
      },
      faculty_id: facultyId,
      facultyId,
      faculty_name: data.faculty_name || facultyName,
      status: statusUpper,
      question_ids: questionIds,
      questions: questionIds,
      allowed_languages: data.allowed_languages || ['javascript', 'python', 'cpp', 'java'],
      is_deleted: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    // Guard against duplicate creation when an explicit ID already exists
    if (data.id) {
      const existingIdx = memoryStore.tests.findIndex((t) => String(t.id) === String(data.id) && !t.is_deleted);
      if (existingIdx !== -1) {
        return this.updateTest(data.id, data);
      }
    }

    const dbRow = {
      id: newTest.id,
      title: newTest.title,
      description: newTest.description || '',
      instructions: newTest.instructions || '',
      duration_minutes: Number(newTest.duration_minutes || newTest.durationMinutes || 60),
      start_time: newTest.start_time || newTest.startTime || new Date().toISOString(),
      end_time: newTest.end_time || newTest.endTime || null,
      maximum_marks: Number(newTest.total_marks || newTest.totalMarks || 100),
      status: newTest.status || 'ACTIVE',
      faculty_id: newTest.faculty_id || 'usr-faculty-01',
      results_published: resultsPublished,
      randomize_questions: newTest.randomize_questions,
      easy_count: newTest.easy_count,
      medium_count: newTest.medium_count,
      hard_count: newTest.hard_count,
      total_questions_count: newTest.total_questions_count,
      question_pool_ids: newTest.question_pool_ids,
      questions_per_candidate: newTest.questions_per_candidate,
      allowed_languages: newTest.allowed_languages || ['javascript', 'python', 'cpp', 'java'],
      data: newTest,
      is_deleted: false,
      updated_at: new Date().toISOString(),
    };

    if (isSupabaseConfigured && supabase) {
      await persistRecordToSupabase('assessments', dbRow, { onConflict: 'id', fallbackTable: 'tests' });
      // Best-effort mirror to legacy `tests` table if provisioned
      try {
        await persistRecordToSupabase('tests', dbRow, { onConflict: 'id' });
      } catch {}
    }

    memoryStore.tests.unshift(newTest);
    savePersistentStore(true);

    return newTest;
  }

  static async updateTest(id, data) {
    let index = memoryStore.tests.findIndex((t) => String(t.id) === String(id) && !t.is_deleted);
    if (index === -1 && isSupabaseConfigured && supabase) {
      const { data: sbRow } = await supabase.from('assessments').select('*').eq('id', id).maybeSingle();
      if (sbRow && !sbRow.is_deleted) {
        memoryStore.tests.push(unpackSupabaseRow(sbRow));
        index = memoryStore.tests.length - 1;
      }
    }
    if (index === -1) return null;

    const current = memoryStore.tests[index];
    const { data: _nestedData, ...cleanPatch } = data || {};
    const mergedCandidate = { ...current, ...cleanPatch, id };
    const statusUpper = String(mergedCandidate.status || 'ACTIVE').toUpperCase();
    const allocCfg = getAssessmentAllocationConfig(mergedCandidate);
    if (statusUpper !== 'DRAFT') {
      validateAssessmentAllocationConfig(mergedCandidate, memoryStore.questions);
    }

    const startTime = data.start_time || data.startTime || current.start_time || current.startTime;
    const endTime = data.end_time || data.endTime || current.end_time || current.endTime;
    const isEqualMarks = Boolean(data.is_equal_marks ?? data.isEqualMarks ?? current.is_equal_marks ?? current.isEqualMarks ?? false);
    const marksPerQuestion = data.marks_per_question ?? data.marksPerQuestion ?? current.marks_per_question ?? current.marksPerQuestion;

    const nextResultsPublished =
      data.resultsPublished !== undefined
        ? Boolean(data.resultsPublished)
        : data.results_published !== undefined
        ? Boolean(data.results_published)
        : data.showResultsToStudents !== undefined
        ? Boolean(data.showResultsToStudents)
        : data.securitySettings?.showResultsToStudents !== undefined
        ? Boolean(data.securitySettings.showResultsToStudents)
        : Boolean(current.resultsPublished ?? current.results_published ?? current.showResultsToStudents ?? false);

    const updated = {
      ...current,
      ...data,
      id,
      start_time: startTime,
      startTime,
      end_time: endTime,
      endTime,
      resultsPublished: nextResultsPublished,
      results_published: nextResultsPublished,
      showResultsToStudents: nextResultsPublished,
      securitySettings: {
        ...(current.securitySettings || {}),
        ...(data.securitySettings || {}),
        showResultsToStudents: nextResultsPublished,
      },
      randomize_questions: allocCfg.randomizeQuestions,
      randomizeQuestions: allocCfg.randomizeQuestions,
      easy_count: allocCfg.easyCount,
      easyCount: allocCfg.easyCount,
      medium_count: allocCfg.mediumCount,
      mediumCount: allocCfg.mediumCount,
      hard_count: allocCfg.hardCount,
      hardCount: allocCfg.hardCount,
      total_questions_count: allocCfg.totalCount,
      totalQuestionsCount: allocCfg.totalCount,
      questions_per_candidate: allocCfg.totalCount || Number(mergedCandidate.questions_per_candidate ?? mergedCandidate.questionsPerCandidate ?? 0),
      questionsPerCandidate: allocCfg.totalCount || Number(mergedCandidate.questions_per_candidate ?? mergedCandidate.questionsPerCandidate ?? 0),
      question_pool_mode: allocCfg.poolMode,
      questionPoolMode: allocCfg.poolMode,
      is_equal_marks: isEqualMarks,
      isEqualMarks,
      marks_per_question: marksPerQuestion,
      marksPerQuestion,
      updated_at: new Date().toISOString(),
    };
    memoryStore.tests[index] = updated;

    if (isSupabaseConfigured && supabase) {
      const dbRow = {
        id,
        title: updated.title,
        description: updated.description || '',
        instructions: updated.instructions || '',
        duration_minutes: Number(updated.duration_minutes || updated.durationMinutes || 60),
        start_time: updated.start_time || updated.startTime || null,
        end_time: updated.end_time || updated.endTime || null,
        maximum_marks: Number(updated.total_marks || updated.totalMarks || 100),
        status: updated.status || 'ACTIVE',
        faculty_id: updated.faculty_id || 'usr-faculty-01',
        results_published: nextResultsPublished,
        randomize_questions: updated.randomize_questions,
        easy_count: updated.easy_count,
        medium_count: updated.medium_count,
        hard_count: updated.hard_count,
        total_questions_count: updated.total_questions_count,
        question_pool_ids: updated.question_pool_ids || [],
        questions_per_candidate: updated.questions_per_candidate,
        allowed_languages: updated.allowed_languages || ['javascript', 'python', 'cpp', 'java'],
        data: updated,
        is_deleted: Boolean(updated.is_deleted),
        updated_at: new Date().toISOString(),
      };
      try {
        await persistRecordToSupabase('assessments', dbRow, { onConflict: 'id', fallbackTable: 'tests' });
        try {
          await persistRecordToSupabase('tests', dbRow, { onConflict: 'id' });
        } catch {}
      } catch (err) {
        // Roll back memoryStore so RAM never diverges from persistent DB on failure
        memoryStore.tests[index] = current;
        throw err;
      }
    }

    savePersistentStore(true);
    return updated;
  }

  static async deleteTest(id) {
    if (!memoryStore.deletedAssessmentIds) memoryStore.deletedAssessmentIds = new Set();
    if (memoryStore.deletedAssessmentIds.has(id)) return true;
    memoryStore.deletedAssessmentIds.add(id);

    const index = memoryStore.tests.findIndex((t) => t.id === id);
    if (index !== -1) {
      memoryStore.tests.splice(index, 1);
    }

    if (isSupabaseConfigured && supabase) {
      try {
        await supabase.from('assessments').delete().eq('id', id);
        await supabase.from('tests').delete().eq('id', id);
      } catch (err) {
        logger.warn('Supabase delete test fallback:', err.message);
      }
    }

    return true;
  }
}
