import { memoryStore } from './supabaseService.js';
import { roundMarks, getAuthoritativeAssessmentMaxMarks } from './scoringService.js';

export class RankingService {
  /**
   * Get finalized rankings across all tests or for a specific test.
   * Excludes deleted tests!
   */
  static async getRankings(testId = null) {
    const validTestIds = new Set(
      memoryStore.tests
        .filter((t) => !t.is_deleted && t.status !== 'DELETED')
        .map((t) => t.id)
    );

    let candidateSessions = memoryStore.sessions.filter((s) => {
      // Must belong to a valid non-deleted test
      if (!validTestIds.has(s.test_id)) return false;
      // Filter by testId if provided
      if (testId && s.test_id !== testId) return false;
      // Must be finalized or completed
      return s.status === 'SUBMITTED' || s.status === 'EXPIRED';
    });

    const studentMap = new Map();

    for (const session of candidateSessions) {
      const studentId = session.student_id;
      const test = memoryStore.tests.find((t) => t.id === session.test_id);
      const allocatedIds = session.allocated_question_ids || session.questionOrder || null;
      const testMaxMarks = Number(
        session.total_marks ||
        (test ? getAuthoritativeAssessmentMaxMarks(test, memoryStore.questions, memoryStore.testcases, allocatedIds) : 100)
      );

      if (!studentMap.has(studentId)) {
        studentMap.set(studentId, {
          student_id: studentId,
          student_name: session.student_name || 'Student',
          total_score: 0,
          total_max_marks: 0,
          tests_completed: 0,
        });
      }

      const rec = studentMap.get(studentId);
      rec.total_score += Number(session.score || 0);
      rec.total_max_marks += testMaxMarks;
      rec.tests_completed += 1;
    }

    const rankings = Array.from(studentMap.values()).map((item) => {
      const roundedScore = roundMarks(item.total_score);
      const roundedMax = roundMarks(item.total_max_marks);
      const percentage = roundedMax > 0
        ? roundMarks((roundedScore / roundedMax) * 100)
        : 0;
      return {
        ...item,
        total_score: roundedScore,
        total_max_marks: roundedMax,
        score: roundedScore,
        percentage,
      };
    });


    rankings.sort((a, b) => b.percentage - a.percentage || b.total_score - a.total_score);

    return rankings.map((r, index) => ({
      rank: index + 1,
      ...r,
    }));
  }

  static async getStudentRank(studentId) {
    const allRanks = await this.getRankings();
    return allRanks.find((r) => r.student_id === studentId) || null;
  }
}
