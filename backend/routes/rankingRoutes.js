import { Router } from 'express';
import { RankingController } from '../controllers/rankingController.js';
import { authenticate } from '../middleware/authMiddleware.js';
import { requireRole } from '../middleware/roleMiddleware.js';

const router = Router();

// Rankings / leaderboards are restricted strictly to Admin and Faculty roles
router.use(authenticate, requireRole('ADMIN', 'FACULTY'));

router.get('/', RankingController.getRankings);
router.get('/test/:testId', RankingController.getTestRankings);
router.get('/student/:studentId', RankingController.getStudentRank);
router.get('/:testId', RankingController.getTestRankings);

export default router;
