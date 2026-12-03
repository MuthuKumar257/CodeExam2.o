import { Router } from 'express';
import { MonitoringController } from '../controllers/monitoringController.js';
import { authenticate, optionalAuthenticate } from '../middleware/authMiddleware.js';
import { requireRole } from '../middleware/roleMiddleware.js';

const router = Router();

router.get('/active', authenticate, requireRole('ADMIN', 'FACULTY'), MonitoringController.getActiveMonitoring);
router.get('/session/:sessionId', authenticate, requireRole('ADMIN', 'FACULTY'), MonitoringController.getSessionMonitoringDetails);
router.get('/allocations/:assessmentId', authenticate, requireRole('ADMIN', 'FACULTY'), MonitoringController.getAssessmentAllocations);
router.post('/:sessionId/status', optionalAuthenticate, MonitoringController.updateMonitoringStatus);
router.get('/:assessmentId', authenticate, requireRole('ADMIN', 'FACULTY'), MonitoringController.getAssessmentMonitoring);

export default router;
