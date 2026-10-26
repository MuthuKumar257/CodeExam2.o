import { Router } from 'express';
import { StudentController } from '../controllers/studentController.js';
import { SessionController } from '../controllers/sessionController.js';
import { SubmissionController } from '../controllers/submissionController.js';
import { authenticate, optionalAuthenticate } from '../middleware/authMiddleware.js';
import { requireRole } from '../middleware/roleMiddleware.js';

const router = Router();

router.get('/', optionalAuthenticate, StudentController.getStudents);
router.get('/stats', optionalAuthenticate, StudentController.getStudentStats);
router.get('/count', optionalAuthenticate, StudentController.getStudentStats);
router.post('/bulk-import', authenticate, requireRole('ADMIN', 'FACULTY'), StudentController.bulkImport);
router.post('/import', authenticate, requireRole('ADMIN', 'FACULTY'), StudentController.bulkImport);
router.post('/', authenticate, requireRole('ADMIN', 'FACULTY'), StudentController.createStudent);
router.get('/:id', optionalAuthenticate, StudentController.getStudentById);
router.put('/:id', authenticate, requireRole('ADMIN', 'FACULTY'), StudentController.updateStudent);
router.delete('/:id', authenticate, requireRole('ADMIN', 'FACULTY'), StudentController.deleteStudent);

// Student sessions and submissions subroutes
router.get('/:studentId/sessions', authenticate, SessionController.getStudentSessions);
router.get('/:studentId/submissions', authenticate, SubmissionController.getStudentSubmissions);

export default router;
