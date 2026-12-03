import { Router } from 'express';
import { QuestionController } from '../controllers/questionController.js';
import { authenticate, optionalAuthenticate } from '../middleware/authMiddleware.js';
import { requireRole } from '../middleware/roleMiddleware.js';

const router = Router();

router.get('/', authenticate, QuestionController.getQuestions);
router.post('/bulk-delete', authenticate, requireRole('ADMIN', 'FACULTY'), QuestionController.bulkDeleteQuestions);
router.delete('/bulk', authenticate, requireRole('ADMIN', 'FACULTY'), QuestionController.bulkDeleteQuestions);
router.get('/:id', authenticate, QuestionController.getQuestionById);
router.post('/', authenticate, requireRole('ADMIN', 'FACULTY'), QuestionController.createQuestion);
router.put('/:id', authenticate, requireRole('ADMIN', 'FACULTY'), QuestionController.updateQuestion);
router.delete('/:id', authenticate, requireRole('ADMIN', 'FACULTY'), QuestionController.deleteQuestion);

// Testcases management under questions
router.get('/:id/testcases', authenticate, QuestionController.getTestcases);
router.post('/:id/testcases', authenticate, requireRole('ADMIN', 'FACULTY'), QuestionController.addTestcase);
router.put('/testcases/:id', authenticate, requireRole('ADMIN', 'FACULTY'), QuestionController.updateTestcase);
router.delete('/testcases/:id', authenticate, requireRole('ADMIN', 'FACULTY'), QuestionController.deleteTestcase);

export default router;
