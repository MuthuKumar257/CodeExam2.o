import { Router } from 'express';
import { SubmissionController } from '../controllers/submissionController.js';
import { authenticate } from '../middleware/authMiddleware.js';
import { executionRateLimit } from '../middleware/security.js';

const router = Router();

router.post('/run', authenticate, executionRateLimit, SubmissionController.runCode);
router.post('/submit', authenticate, executionRateLimit, SubmissionController.submitCode);
router.get('/compilers', authenticate, SubmissionController.getCompilerStatus);

export default router;
