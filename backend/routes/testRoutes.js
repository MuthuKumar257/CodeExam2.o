import { Router } from 'express';
import { TestController } from '../controllers/testController.js';
import { QuestionController } from '../controllers/questionController.js';
import { SubmissionController } from '../controllers/submissionController.js';
import { authenticate, optionalAuthenticate } from '../middleware/authMiddleware.js';
import { requireRole } from '../middleware/roleMiddleware.js';

const router = Router();

router.get('/', optionalAuthenticate, TestController.getTests);
router.post('/validate-allocation', authenticate, requireRole('ADMIN', 'FACULTY'), TestController.validateAllocation);
router.get('/:id', optionalAuthenticate, TestController.getTestById);
router.post('/', authenticate, requireRole('ADMIN', 'FACULTY'), TestController.createTest);
router.put('/:id', authenticate, requireRole('ADMIN', 'FACULTY'), TestController.updateTest);
router.patch('/:id/publish-results', authenticate, requireRole('ADMIN', 'FACULTY'), TestController.publishResults);
router.post('/:id/publish-results', authenticate, requireRole('ADMIN', 'FACULTY'), TestController.publishResults);
router.get('/:id/my-result', authenticate, TestController.getMyResult);
router.get('/:id/statistics', authenticate, TestController.getAssessmentStatistics);
router.delete('/:id', authenticate, requireRole('ADMIN', 'FACULTY'), TestController.deleteTest);

// Active test flow
router.post('/:id/start', authenticate, TestController.startTest);
router.get('/:id/attempt', authenticate, TestController.getAttempt);
router.post('/:id/heartbeat', authenticate, TestController.heartbeat);
router.get('/:id/server-time', optionalAuthenticate, TestController.serverTime);
router.post('/:id/auto-submit', authenticate, TestController.autoSubmit);
router.post('/:id/submit', authenticate, TestController.submitTest);
router.post('/:id/terminate', authenticate, requireRole('ADMIN', 'FACULTY'), TestController.terminateTest);

// Subroutes under test
router.get('/:testId/questions', authenticate, QuestionController.getTestQuestions);
router.get('/:testId/submissions', authenticate, SubmissionController.getTestSubmissions);

export default router;
