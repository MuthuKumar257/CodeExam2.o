import { ReportService } from '../services/reportService.js';
import { isStudentUser } from '../middleware/authMiddleware.js';
import { memoryStore } from '../services/supabaseService.js';
import { isAssessmentResultsPublished } from '../services/resultPrivacyService.js';
import { sendSuccess, sendPaginated, sendError } from '../utils/response.js';

function isPrivilegedViewer(user) {
  return ['ADMIN', 'FACULTY'].includes(String(user?.role || '').toUpperCase());
}

export class ReportController {
  static async getReports(req, res, next) {
    try {
      if (!isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied. Reports are restricted to faculty and administrators.', 403, 'FORBIDDEN', req.requestId);
      }
      const { page = 1, limit = 50 } = req.query;
      const p = Math.max(1, Number(page));
      const l = Math.max(1, Number(limit));
      const activeTests = (await import('../services/supabaseService.js')).memoryStore.tests.filter(
        (t) => !t.is_deleted && t.status !== 'DELETED'
      );
      const total = activeTests.length;
      const paginatedTests = activeTests.slice((p - 1) * l, (p - 1) * l + l);
      const reportsList = await Promise.all(
        paginatedTests.map(async (t) => {
          const report = await ReportService.getTestReport(t.id);
          return report || { test: t, summary: {} };
        })
      );
      return sendPaginated(res, reportsList, { page: p, limit: l, total, hasMore: p * l < total }, 'Reports retrieved successfully.');
    } catch (err) {
      return sendError(res, 'Unable to fetch data from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  static async getOverviewReport(req, res, next) {
    try {
      if (!isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied. Overview reports are restricted to faculty and administrators.', 403, 'FORBIDDEN', req.requestId);
      }
      const overview = await ReportService.getOverviewReport();
      return sendSuccess(res, overview);
    } catch (err) {
      return sendError(res, 'Unable to fetch data from the database.', 500, 'DATABASE_FETCH_FAILED', req.requestId);
    }
  }

  static async getTestReport(req, res, next) {
    try {
      if (!isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied. Class-wide assessment reports are restricted to faculty and administrators.', 403, 'FORBIDDEN', req.requestId);
      }
      const report = await ReportService.getTestReport(req.params.testId);
      if (!report) {
        return sendError(res, 'Test not found or has been deleted.', 404, 'NOT_FOUND');
      }
      return sendSuccess(res, report);
    } catch (err) {
      next(err);
    }
  }

  static async getStudentReport(req, res, next) {
    try {
      const isStudent = isStudentUser(req.user);
      if (!isStudent && !isPrivilegedViewer(req.user)) {
        return sendError(res, 'Access denied.', 403, 'FORBIDDEN', req.requestId);
      }
      if (isStudent && req.params.studentId !== req.user.id && req.params.studentId !== req.user.email) {
        return sendError(res, 'Access denied. You can only view your own report.', 403, 'FORBIDDEN', req.requestId);
      }
      const report = await ReportService.getStudentReport(req.params.studentId);
      if (!report) {
        return sendError(res, 'Student not found.', 404, 'NOT_FOUND');
      }
      if (isStudent && Array.isArray(report.history)) {
        const sanitizedHistory = report.history.map((item) => {
          const test = memoryStore.tests.find((t) => String(t.id) === String(item.test_id));
          if (isAssessmentResultsPublished(test)) {
            return { ...item, resultsPublished: true };
          }
          return {
            ...item,
            score: null,
            total_marks: null,
            percentage: null,
            status: 'PENDING_PUBLICATION',
            resultsPublished: false,
          };
        });
        const publishedTotal = sanitizedHistory.reduce((acc, h) => acc + (h.resultsPublished ? Number(h.score || 0) : 0), 0);
        return sendSuccess(res, {
          ...report,
          stats: {
            ...report.stats,
            total_score: publishedTotal,
          },
          history: sanitizedHistory,
        });
      }
      return sendSuccess(res, report);
    } catch (err) {
      next(err);
    }
  }
}
