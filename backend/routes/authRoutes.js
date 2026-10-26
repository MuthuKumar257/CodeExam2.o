import { Router } from 'express';
import { AuthController } from '../controllers/authController.js';
import { authenticate, optionalAuthenticate } from '../middleware/authMiddleware.js';

const router = Router();

router.post('/login', AuthController.login);
router.post('/register', AuthController.register);
router.post('/token', AuthController.issueSessionToken);
router.post('/refresh', authenticate, AuthController.refreshToken);
router.post('/logout', optionalAuthenticate, AuthController.logout);
router.get('/me', authenticate, AuthController.me);

export default router;
