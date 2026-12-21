import { Router } from 'express';
import { ProctoringController } from '../controllers/proctoringController.js';
import { authenticate } from '../middleware/authMiddleware.js';
import { requireRole } from '../middleware/roleMiddleware.js';

const router = Router();

router.post('/events', authenticate, ProctoringController.recordEvent);
router.get('/events', authenticate, ProctoringController.listEvents);
router.put('/events/:eventId/review', authenticate, requireRole('ADMIN', 'FACULTY'), ProctoringController.reviewEvent);

export default router;
