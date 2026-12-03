import { Router } from 'express';
import { SubmissionController } from '../controllers/submissionController.js';
import { authenticate } from '../middleware/authMiddleware.js';

const router = Router();

router.post('/run', authenticate, SubmissionController.runCode);
router.post('/submit', authenticate, SubmissionController.submitCode);
router.get('/compilers', SubmissionController.getCompilerStatus);

export default router;
