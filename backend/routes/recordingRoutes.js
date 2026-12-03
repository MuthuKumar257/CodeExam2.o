import { Router } from 'express';
import multer from 'multer';
import {
  appendChunk,
  createRecording,
  finalizeRecording,
  getRecording,
  getRecordingsForAssessment,
  getRecordingForSession,
  listAllRecordings,
  openRecordingStream,
  resumePendingUploads,
  retryRecordingUpload,
  storeUploadedRecording,
} from '../services/recordingService.js';
import { memoryStore } from '../services/supabaseService.js';
import { sendError, sendSuccess } from '../utils/response.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { authenticate } from '../middleware/authMiddleware.js';
import { requireRole } from '../middleware/roleMiddleware.js';

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 250 * 1024 * 1024 },
});

function isAdminUser(user) {
  return String(user?.role || '').toUpperCase() === 'ADMIN';
}

function validateStudentRecordingPermission(req, res, { studentId, assessmentId, attemptId, recording } = {}) {
  const user = req.user;
  if (!user) {
    sendError(res, 'Authentication required.', 401, 'UNAUTHORIZED');
    return false;
  }
  if (isAdminUser(user)) {
    return true;
  }

  const effectiveStudentId = studentId || recording?.studentId || recording?.candidateId || user.id;
  const userIdentifiers = new Set(
    [user.id, user.supabase_uid, user.auth_user_id].filter(Boolean).map((v) => String(v))
  );
  if (effectiveStudentId && !userIdentifiers.has(String(effectiveStudentId))) {
    sendError(res, 'You can only manage recordings for your own exam session.', 403, 'FORBIDDEN');
    return false;
  }

  // Validate session & assessment permission when attempt/session exists
  if (attemptId && Array.isArray(memoryStore.sessions)) {
    const session = memoryStore.sessions.find((s) => String(s.id) === String(attemptId));
    if (session) {
      const ownerId = String(session.candidateId || session.studentId || session.student_id || '');
      if (ownerId && !userIdentifiers.has(ownerId)) {
        sendError(res, 'Session ownership verification failed for recording.', 403, 'FORBIDDEN');
        return false;
      }
      if (assessmentId && session.testId && String(session.testId) !== String(assessmentId)) {
        sendError(res, 'Assessment ID does not match active exam session.', 403, 'FORBIDDEN');
        return false;
      }
    }
  }

  if (assessmentId && Array.isArray(memoryStore.tests)) {
    const assessment = memoryStore.tests.find((t) => String(t.id) === String(assessmentId));
    if (assessment && Array.isArray(assessment.allowedStudents) && assessment.allowedStudents.length > 0) {
      const allowed = assessment.allowedStudents.some((id) => userIdentifiers.has(String(id)));
      if (!allowed) {
        sendError(res, 'You do not have permission to access this assessment recording.', 403, 'FORBIDDEN');
        return false;
      }
    }
  }

  return true;
}

function sanitizeStudentFacingRecording(recording) {
  if (!recording) return recording;
  const { driveViewUrl: _dv, driveDownloadUrl: _dd, ...safe } = recording;
  return safe;
}

router.post('/start', authenticate, async (req, res, next) => {
  try {
    if (!req.body?.assessmentId || !req.body?.attemptId) {
      return sendError(res, 'assessmentId and attemptId are required.', 400, 'INVALID_RECORDING');
    }
    const targetStudentId = req.body.studentId || req.body.candidateId || req.user.id;
    if (!validateStudentRecordingPermission(req, res, {
      studentId: targetStudentId,
      assessmentId: req.body.assessmentId,
      attemptId: req.body.attemptId,
    })) {
      return;
    }

    const recording = await createRecording({
      ...req.body,
      studentId: targetStudentId,
      candidateId: targetStudentId,
    });
    return sendSuccess(
      res,
      { recordingId: recording.recordingId, recording: sanitizeStudentFacingRecording(recording) },
      'Recording started.',
      201
    );
  } catch (error) {
    return next(error);
  }
});

router.post('/:recordingId/chunk', authenticate, upload.single('chunk'), async (req, res, next) => {
  try {
    if (!req.file) return sendError(res, 'A recording chunk is required.', 400, 'MISSING_CHUNK');
    const existing = await getRecording(req.params.recordingId);
    if (!existing) return sendError(res, 'Recording not found.', 404, 'RECORDING_NOT_FOUND');
    if (!validateStudentRecordingPermission(req, res, { recording: existing, assessmentId: existing.assessmentId, attemptId: existing.attemptId })) {
      return;
    }
    const recording = await appendChunk(req.params.recordingId, req.body.chunkIndex, req.file.buffer, req.body.duration);
    if (!recording) return sendError(res, 'Recording not found.', 404, 'RECORDING_NOT_FOUND');
    return sendSuccess(res, {
      recordingId: recording.recordingId,
      chunkIndex: Number(req.body.chunkIndex),
      totalChunks: recording.chunkCount,
      lastUploadedChunk: recording.lastUploadedChunk,
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/:recordingId/finalize', authenticate, async (req, res, next) => {
  try {
    const existing = await getRecording(req.params.recordingId);
    if (!existing) return sendError(res, 'Recording not found.', 404, 'RECORDING_NOT_FOUND');
    if (!validateStudentRecordingPermission(req, res, { recording: existing, assessmentId: existing.assessmentId, attemptId: existing.attemptId })) {
      return;
    }
    const recording = await finalizeRecording(req.params.recordingId, req.body?.duration, req.body?.events);
    if (!recording) return sendError(res, 'Recording not found.', 404, 'RECORDING_NOT_FOUND');
    return sendSuccess(res, {
      recordingId: recording.recordingId,
      status: recording.status,
      duration: recording.duration,
      playbackUrl: recording.playbackUrl,
      chunkCount: recording.chunkCount,
      isDriveVerified: Boolean(recording.isDriveVerified),
      uploadStatus: recording.uploadStatus,
    });
  } catch (error) {
    return next(error);
  }
});

router.post('/upload', authenticate, upload.single('recording'), async (req, res, next) => {
  try {
    if (!req.file) return sendError(res, 'A recording file is required.', 400, 'MISSING_RECORDING');
    const targetStudentId = req.body.studentId || req.body.candidateId || req.user.id;
    if (!validateStudentRecordingPermission(req, res, {
      studentId: targetStudentId,
      assessmentId: req.body.assessmentId,
      attemptId: req.body.attemptId || req.body.sessionId,
    })) {
      return;
    }
    const recording = await storeUploadedRecording(req.file.buffer, {
      ...req.body,
      studentId: targetStudentId,
      candidateId: targetStudentId,
    });
    return sendSuccess(res, {
      recording: sanitizeStudentFacingRecording(recording),
      streamUrl: recording.playbackUrl,
      isDriveVerified: Boolean(recording.isDriveVerified),
      uploadStatus: recording.uploadStatus,
    }, 'Recording uploaded.', 201);
  } catch (error) {
    return next(error);
  }
});

// Admin-only listing, monitoring, playback, download, and upload retry routes
router.get('/admin/all', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const { assessmentId, studentId } = req.query;
  const list = await listAllRecordings({ assessmentId, studentId });
  return sendSuccess(res, { recordings: list });
}));

router.post('/resume-pending', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const resumed = await resumePendingUploads();
  return sendSuccess(res, { resumedCount: resumed.length, recordings: resumed });
}));

router.post('/:recordingId/retry', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const updated = await retryRecordingUpload(req.params.recordingId);
  if (!updated) return sendError(res, 'Recording not found.', 404, 'RECORDING_NOT_FOUND');
  return sendSuccess(res, { recording: updated });
}));

router.get('/assessment/:assessmentId', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  return sendSuccess(res, { recordings: getRecordingsForAssessment(req.params.assessmentId) });
}));

router.get('/stream/:recordingId', authenticate, requireRole('ADMIN'), async (req, res, next) => {
  try {
    const streamResult = await openRecordingStream(req.params.recordingId, req.headers.range);
    if (!streamResult) {
      return sendError(res, 'Recording file is unavailable.', 404, 'RECORDING_FILE_NOT_FOUND');
    }
    const { recording, source, stream, size, start, end, contentRange, contentLength, mimeType, hasRange } = streamResult;

    if (source === 'drive') {
      res.status(hasRange ? 206 : 200);
      res.set({
        'Content-Type': mimeType || recording.mimeType || 'video/webm',
        'Accept-Ranges': 'bytes',
        ...(contentLength ? { 'Content-Length': String(contentLength) } : {}),
        ...(contentRange ? { 'Content-Range': contentRange } : {}),
        'Cache-Control': 'private, no-store',
      });
      return stream.pipe(res);
    }

    res.status(hasRange ? 206 : 200);
    res.set({
      'Content-Type': recording.mimeType || 'video/webm',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(end - start + 1),
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Cache-Control': 'private, no-store',
    });
    return stream.pipe(res);
  } catch (error) {
    return next(error);
  }
});

router.get('/:recordingId/download', authenticate, requireRole('ADMIN'), async (req, res, next) => {
  try {
    const streamResult = await openRecordingStream(req.params.recordingId, null);
    if (!streamResult) {
      return sendError(res, 'Recording file is unavailable for download.', 404, 'RECORDING_FILE_NOT_FOUND');
    }
    const { recording, stream, mimeType, size } = streamResult;
    const downloadName = recording.fileName || `${recording.recordingId}.webm`;
    res.status(200);
    res.set({
      'Content-Type': mimeType || recording.mimeType || 'video/webm',
      'Content-Disposition': `attachment; filename="${downloadName.replace(/"/g, '')}"`,
      ...(size ? { 'Content-Length': String(size) } : {}),
      'Cache-Control': 'private, no-store',
    });
    return stream.pipe(res);
  } catch (error) {
    return next(error);
  }
});

router.get('/:recordingId', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
  const recording = await getRecording(req.params.recordingId);
  if (!recording) return sendError(res, 'Recording not found.', 404, 'RECORDING_NOT_FOUND');
  return sendSuccess(res, { recording });
}));

export function registerRecordingLookups(app) {
  app.get('/api/sessions/:sessionId/screen-video', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
    const recording = getRecordingForSession(req.params.sessionId, 'screen');
    return sendSuccess(res, recording ? {
      url: recording.playbackUrl,
      isStored: true,
      ...recording,
    } : { url: null, isStored: false });
  }));
  app.get('/api/assessments/:assessmentId/recordings', authenticate, requireRole('ADMIN'), asyncHandler(async (req, res) => {
    return sendSuccess(res, { recordings: getRecordingsForAssessment(req.params.assessmentId) });
  }));
}

export default router;
