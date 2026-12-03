import fs from 'fs/promises';
import path from 'path';
import { randomUUID } from 'crypto';
import { uploadVideoToDrive, getDriveFileStream } from './googleDriveService.js';
import { isSupabaseConfigured, supabase, memoryStore, savePersistentStore } from './supabaseService.js';
import { logger } from '../utils/logger.js';

const RECORDINGS_DIR = path.resolve(process.env.RECORDINGS_DIR || './data/recordings');
const recordings = new Map();

async function ensureDirectory() {
  await fs.mkdir(RECORDINGS_DIR, { recursive: true });
}

function normalizeRecordingRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const nested = raw.data && typeof raw.data === 'object' ? raw.data : {};
  const recordingId = raw.recordingId || raw.id;
  if (!recordingId) return null;

  const studentId = raw.studentId || raw.student_id || raw.candidateId || nested.studentId || nested.candidateId || '';
  const assessmentId = raw.assessmentId || raw.assessment_id || nested.assessmentId || '';
  const sessionId = raw.sessionId || raw.session_id || raw.attempt_id || raw.attemptId || nested.sessionId || nested.attemptId || '';
  const recordingType = raw.recordingType || raw.recording_type || nested.recordingType || 'screen';
  const playbackUrl = raw.playbackUrl || nested.playbackUrl || `/api/recordings/stream/${encodeURIComponent(recordingId)}`;

  return {
    ...nested,
    ...raw,
    id: recordingId,
    recordingId,
    attemptId: raw.attemptId || raw.attempt_id || sessionId,
    sessionId,
    assessmentId,
    studentId,
    candidateId: studentId,
    recordingType,
    fileName: raw.fileName || raw.file_name || nested.fileName || `${recordingId}.webm`,
    mimeType: raw.mimeType || raw.mime_type || nested.mimeType || 'video/webm',
    duration: Number(raw.duration ?? raw.duration_seconds ?? nested.duration ?? 0),
    sizeBytes: Number(raw.sizeBytes ?? raw.file_size ?? nested.sizeBytes ?? 0),
    bytesUploaded: Number(raw.bytesUploaded ?? raw.bytes_uploaded ?? nested.bytesUploaded ?? raw.file_size ?? 0),
    status: raw.status || nested.status || 'PENDING',
    uploadStatus: raw.uploadStatus || raw.upload_status || nested.uploadStatus || (raw.drive_file_id ? 'COMPLETED' : 'PENDING'),
    storageProvider: raw.storageProvider || raw.storage_provider || nested.storageProvider || (raw.drive_file_id ? 'GOOGLE_DRIVE' : 'LOCAL'),
    isDriveVerified: Boolean(raw.isDriveVerified ?? raw.is_drive_verified ?? nested.isDriveVerified ?? false),
    driveFileId: raw.driveFileId ?? raw.drive_file_id ?? nested.driveFileId ?? null,
    driveFolderId: raw.driveFolderId ?? raw.drive_folder_id ?? nested.driveFolderId ?? null,
    driveFolderPath: raw.driveFolderPath ?? nested.driveFolderPath ?? null,
    driveViewUrl: raw.driveViewUrl ?? nested.driveViewUrl ?? null,
    resumableUploadUri: raw.resumableUploadUri ?? raw.resumable_upload_uri ?? null,
    startedAt: raw.startedAt || raw.started_at || raw.created_at || null,
    endedAt: raw.endedAt || raw.ended_at || null,
    uploadedAt: raw.uploadedAt || raw.uploaded_at || null,
    playbackUrl,
    uploadError: raw.uploadError ?? raw.error ?? null,
  };
}

function publicRecording(recording) {
  if (!recording) return null;
  const { chunks: _chunks, ...metadata } = recording;
  return metadata;
}

function enrichRecordingMetadata(rec) {
  const normalized = normalizeRecordingRecord(publicRecording(rec));
  if (!normalized) return null;

  const assessment = memoryStore.tests?.find((t) => String(t.id) === String(normalized.assessmentId));
  const student = memoryStore.users?.find((u) => String(u.id) === String(normalized.studentId));
  const session = memoryStore.sessions?.find(
    (s) => String(s.id) === String(normalized.sessionId) || String(s.id) === String(normalized.attemptId)
  );

  return {
    ...normalized,
    assessmentName: normalized.assessmentName || assessment?.title || assessment?.name || normalized.assessmentId || 'Assessment',
    studentName: normalized.studentName || student?.name || session?.candidateName || session?.studentName || 'Student',
    studentRegisterNo:
      normalized.studentRegisterNo ||
      student?.register_number ||
      student?.registerNumber ||
      student?.registerNo ||
      session?.registerNumber ||
      '',
  };
}

async function persistRecordingMetadata(recording) {
  const clean = enrichRecordingMetadata(recording);
  if (!clean) return clean;

  if (!Array.isArray(memoryStore.recordings)) {
    memoryStore.recordings = [];
  }
  const idx = memoryStore.recordings.findIndex(
    (item) => (item.recordingId || item.id) === clean.recordingId
  );
  if (idx >= 0) {
    memoryStore.recordings[idx] = clean;
  } else {
    memoryStore.recordings.push(clean);
  }
  savePersistentStore();

  if (isSupabaseConfigured && supabase) {
    try {
      await supabase.from('recordings').upsert({
        id: clean.recordingId,
        attempt_id: clean.attemptId || clean.sessionId || null,
        session_id: clean.sessionId || clean.attemptId || null,
        student_id: String(clean.studentId || clean.candidateId || 'student'),
        assessment_id: String(clean.assessmentId || 'unknown'),
        drive_file_id: clean.driveFileId || null,
        drive_folder_id: clean.driveFolderId || null,
        recording_type: clean.recordingType || 'screen',
        file_name: clean.fileName || `${clean.recordingId}.webm`,
        mime_type: clean.mimeType || 'video/webm',
        duration_seconds: Number(clean.duration || 0),
        upload_status: clean.uploadStatus || 'PENDING',
        storage_provider: clean.storageProvider || 'LOCAL',
        is_drive_verified: Boolean(clean.isDriveVerified),
        resumable_upload_uri: clean.resumableUploadUri || null,
        bytes_uploaded: Number(clean.bytesUploaded || clean.sizeBytes || 0),
        status: clean.status || 'PENDING',
        started_at: clean.startedAt || null,
        ended_at: clean.endedAt || null,
        uploaded_at: clean.uploadedAt || null,
        file_size: Number(clean.sizeBytes || 0),
        error: clean.uploadError || null,
        data: {
          recordingType: clean.recordingType,
          studentName: clean.studentName,
          studentRegisterNo: clean.studentRegisterNo,
          assessmentName: clean.assessmentName,
          fileName: clean.fileName,
          mimeType: clean.mimeType,
          playbackUrl: clean.playbackUrl,
          driveFolderPath: clean.driveFolderPath,
          isDriveVerified: Boolean(clean.isDriveVerified),
          uploadStatus: clean.uploadStatus,
          duration: clean.duration,
          timelineEvents: clean.timelineEvents || [],
          storageProvider: clean.storageProvider,
        },
        updated_at: new Date().toISOString(),
      });
    } catch (dbErr) {
      logger.warn('[RecordingService] Supabase recordings upsert notice:', dbErr.message);
    }
  }

  return clean;
}

function findDuplicateRecording(assessmentId, studentId, attemptId, recordingType) {
  if (!attemptId || !assessmentId) return null;
  const targetType = recordingType || 'screen';
  const matchFn = (rec) =>
    String(rec.assessmentId || '') === String(assessmentId) &&
    String(rec.studentId || rec.candidateId || '') === String(studentId) &&
    String(rec.attemptId || rec.sessionId || '') === String(attemptId) &&
    String(rec.recordingType || 'screen') === targetType &&
    rec.status !== 'FAILED';

  for (const item of recordings.values()) {
    if (matchFn(item)) return item;
  }
  const stored = (memoryStore.recordings || []).find(matchFn);
  return stored || null;
}

export async function createRecording(data) {
  await ensureDirectory();
  const studentId = String(data.studentId || data.candidateId || 'student');
  const attemptId = data.attemptId || data.sessionId || '';
  const recordingType = data.recordingType || 'screen';

  // Prevent duplicate active or verified recordings for the same attempt & stream type
  const existing = findDuplicateRecording(data.assessmentId, studentId, attemptId, recordingType);
  if (existing) {
    if (!recordings.has(existing.recordingId || existing.id)) {
      recordings.set(existing.recordingId || existing.id, {
        ...existing,
        chunks: new Map(),
      });
    }
    return {
      ...publicRecording(existing),
      deduplicated: true,
    };
  }

  const recordingId = `rec-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const fileName =
    data.fileName ||
    `ASSESSMENT_${data.assessmentId || 'ASSESSMENT'}_STUDENT_${studentId}_${recordingType}_${recordingId}.webm`;

  const recording = {
    id: recordingId,
    recordingId,
    attemptId,
    sessionId: data.sessionId || attemptId,
    assessmentId: data.assessmentId,
    studentId,
    candidateId: studentId,
    studentName: data.studentName || data.candidateName || '',
    studentRegisterNo: data.studentRegisterNo || '',
    recordingType,
    fileName,
    mimeType: data.mimeType || 'video/webm',
    status: 'RECORDING',
    uploadStatus: 'IN_PROGRESS',
    chunkCount: 0,
    lastUploadedChunk: -1,
    duration: 0,
    sizeBytes: 0,
    bytesUploaded: 0,
    timelineEvents: [],
    startedAt: new Date().toISOString(),
    chunks: new Map(),
    driveFileId: null,
    driveFolderId: null,
    driveFolderPath: null,
    driveViewUrl: null,
    isDriveVerified: false,
    storageProvider: 'LOCAL',
    playbackUrl: `/api/recordings/stream/${encodeURIComponent(recordingId)}`,
  };
  recordings.set(recordingId, recording);
  await persistRecordingMetadata(recording);
  return publicRecording(recording);
}

export async function appendChunk(recordingId, chunkIndex, buffer, duration) {
  let recording = recordings.get(recordingId);
  if (!recording) {
    const stored = (memoryStore.recordings || []).find((r) => (r.recordingId || r.id) === recordingId);
    if (!stored) return null;
    recording = { ...stored, chunks: new Map() };
    recordings.set(recordingId, recording);
  }
  const index = Number(chunkIndex);
  if (!Number.isInteger(index) || index < 0 || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Invalid recording chunk.');
  }

  // Persist chunk part reliably to disk so transient restarts don't drop uploaded video segments
  try {
    const chunkDir = path.join(RECORDINGS_DIR, '.chunks', recordingId);
    await fs.mkdir(chunkDir, { recursive: true });
    await fs.writeFile(path.join(chunkDir, `${index}.part`), buffer);
  } catch (chunkDiskErr) {
    logger.warn(`[RecordingService] Chunk disk spill warning (${recordingId}#${index}): ${chunkDiskErr.message}`);
  }

  if (!recording.chunks.has(index)) {
    recording.chunks.set(index, buffer);
    recording.sizeBytes += buffer.length;
    recording.bytesUploaded = recording.sizeBytes;
  }
  recording.chunkCount = recording.chunks.size;
  recording.lastUploadedChunk = Math.max(recording.lastUploadedChunk ?? -1, index);
  recording.duration = Math.max(recording.duration || 0, Number(duration) || 0);
  return publicRecording(recording);
}

async function performDriveUploadAndPersist(recording) {
  const filePath = recording.filePath || path.join(RECORDINGS_DIR, `${recording.recordingId}.webm`);
  const fileName =
    recording.fileName ||
    `ASSESSMENT_${recording.assessmentId || 'ASSESSMENT'}_STUDENT_${recording.studentId || recording.candidateId || 'STUDENT'}_${recording.recordingType || 'screen'}_${recording.recordingId}.webm`;

  const uploadResult = await uploadVideoToDrive({
    filePath,
    fileName,
    mimeType: recording.mimeType || 'video/webm',
    recordingId: recording.recordingId,
    assessmentId: recording.assessmentId,
    candidateId: recording.studentId || recording.candidateId,
    duration: recording.duration,
  });

  if (uploadResult.success && uploadResult.verified) {
    recording.fileName = fileName;
    recording.driveFileId = uploadResult.driveFileId;
    recording.driveFolderId = uploadResult.driveFolderId || null;
    recording.driveFolderPath = uploadResult.driveFolderPath || null;
    recording.driveViewUrl = uploadResult.driveViewUrl || null;
    recording.driveDownloadUrl = null;
    recording.isDriveVerified = true;
    recording.uploadStatus = 'COMPLETED';
    recording.storageProvider = 'GOOGLE_DRIVE';
    recording.uploadedAt = new Date().toISOString();
    recording.bytesUploaded = uploadResult.sizeBytes || recording.sizeBytes || 0;
    recording.uploadError = null;
    logger.info(
      `[RecordingService] Recording ${recording.recordingId} uploaded and verified in ${recording.driveFolderPath || 'Google Drive'} (File ID: ${uploadResult.driveFileId}).`
    );
  } else {
    recording.driveFileId = null;
    recording.driveFolderId = null;
    recording.driveViewUrl = null;
    recording.isDriveVerified = false;
    recording.uploadStatus = 'LOCAL_PRESERVED';
    recording.uploadError = uploadResult.error || null;
    recording.storageProvider = 'LOCAL';
    if (uploadResult.error) {
      logger.warn(
        `[RecordingService] Google Drive upload failed for ${recording.recordingId}: ${uploadResult.error}. Local recording safely preserved.`
      );
    }
  }

  // Link private backend stream URL to session metadata (never public Drive links)
  try {
    const session = memoryStore.sessions?.find(
      (s) => s.id === recording.sessionId || s.id === recording.attemptId
    );
    if (session) {
      if (recording.recordingType === 'camera') {
        session.proctoringVideoUrl = recording.playbackUrl;
        session.proctoring_video_url = recording.playbackUrl;
      } else {
        session.screenVideoUrl = recording.playbackUrl;
        session.screen_video_url = recording.playbackUrl;
      }
    }
  } catch (sessErr) {
    logger.warn('[RecordingService] Error updating session with recording URL:', sessErr.message);
  }

  await persistRecordingMetadata(recording);
  return publicRecording(recording);
}

export async function finalizeRecording(recordingId, duration, events = []) {
  let recording = recordings.get(recordingId);
  if (!recording) {
    const stored = (memoryStore.recordings || []).find((r) => (r.recordingId || r.id) === recordingId);
    if (!stored) return null;
    recording = { ...stored, chunks: new Map() };
    recordings.set(recordingId, recording);
  }
  await ensureDirectory();

  // Recover any spilled chunks from disk if memory map was emptied
  const chunkDir = path.join(RECORDINGS_DIR, '.chunks', recordingId);
  if (recording.chunks.size === 0) {
    try {
      const partFiles = await fs.readdir(chunkDir);
      for (const file of partFiles) {
        const idx = Number(path.basename(file, '.part'));
        if (Number.isInteger(idx) && idx >= 0) {
          const partBuf = await fs.readFile(path.join(chunkDir, file));
          recording.chunks.set(idx, partBuf);
        }
      }
    } catch {}
  }

  const orderedChunks = [...recording.chunks.keys()].sort((a, b) => a - b).map((index) => recording.chunks.get(index));
  const fileBuffer = Buffer.concat(orderedChunks);
  const filePath = path.join(RECORDINGS_DIR, `${recordingId}.webm`);
  await fs.writeFile(filePath, fileBuffer);

  // Cleanup spilled temporary chunk files now that consolidated .webm exists
  fs.rm(chunkDir, { recursive: true, force: true }).catch(() => {});

  recording.filePath = filePath;
  recording.sizeBytes = fileBuffer.length;
  recording.mimeType = recording.mimeType || 'video/webm';
  recording.duration = Math.max(recording.duration || 0, Number(duration) || 0);
  recording.timelineEvents = Array.isArray(events) ? events : [];
  recording.endedAt = new Date().toISOString();
  recording.playbackUrl = `/api/recordings/stream/${encodeURIComponent(recordingId)}`;
  recording.status = 'COMPLETED';
  recording.uploadStatus = 'UPLOADING';
  await persistRecordingMetadata(recording);

  return performDriveUploadAndPersist(recording);
}

export async function getRecording(recordingId) {
  if (recordings.has(recordingId)) {
    return enrichRecordingMetadata(recordings.get(recordingId));
  }
  const mem = (memoryStore.recordings || []).find((r) => (r.recordingId || r.id) === recordingId);
  if (mem) {
    return enrichRecordingMetadata(mem);
  }
  if (isSupabaseConfigured && supabase) {
    try {
      const { data } = await supabase.from('recordings').select('*').eq('id', recordingId).maybeSingle();
      if (data) {
        return enrichRecordingMetadata(data);
      }
    } catch {}
  }
  return null;
}

export async function listAllRecordings({ assessmentId, studentId } = {}) {
  const merged = new Map();
  for (const item of memoryStore.recordings || []) {
    const enriched = enrichRecordingMetadata(item);
    if (enriched) merged.set(enriched.recordingId, enriched);
  }
  for (const item of recordings.values()) {
    const enriched = enrichRecordingMetadata(item);
    if (enriched) merged.set(enriched.recordingId, enriched);
  }
  if (isSupabaseConfigured && supabase) {
    try {
      let query = supabase.from('recordings').select('*').order('created_at', { ascending: false }).limit(500);
      if (assessmentId) query = query.eq('assessment_id', String(assessmentId));
      if (studentId) query = query.eq('student_id', String(studentId));
      const { data, error } = await query;
      if (!error && Array.isArray(data)) {
        for (const row of data) {
          const enriched = enrichRecordingMetadata(row);
          if (enriched && !merged.has(enriched.recordingId)) {
            merged.set(enriched.recordingId, enriched);
          }
        }
      }
    } catch {}
  }

  let result = [...merged.values()];
  if (assessmentId) {
    result = result.filter((r) => String(r.assessmentId || '') === String(assessmentId));
  }
  if (studentId) {
    result = result.filter((r) => String(r.studentId || r.candidateId || '') === String(studentId));
  }
  return result.sort((a, b) => new Date(b.startedAt || b.created_at || 0).getTime() - new Date(a.startedAt || a.created_at || 0).getTime());
}

export function getRecordingsForAssessment(assessmentId) {
  const merged = new Map();
  for (const r of memoryStore.recordings || []) {
    const enriched = enrichRecordingMetadata(r);
    if (enriched && String(enriched.assessmentId || '') === String(assessmentId)) {
      merged.set(enriched.recordingId, enriched);
    }
  }
  for (const r of recordings.values()) {
    const enriched = enrichRecordingMetadata(r);
    if (enriched && String(enriched.assessmentId || '') === String(assessmentId)) {
      merged.set(enriched.recordingId, enriched);
    }
  }
  return [...merged.values()];
}

export function getRecordingForSession(sessionId, recordingType = 'screen') {
  const all = [
    ...(memoryStore.recordings || []).map(enrichRecordingMetadata),
    ...[...recordings.values()].map(enrichRecordingMetadata),
  ].filter(Boolean);
  const recording = all.reverse().find(
    (item) => (item.sessionId === sessionId || item.attemptId === sessionId) && item.recordingType === recordingType
  );
  return recording || null;
}

export async function readRecordingRange(recordingId, start, end) {
  const recording = await getRecording(recordingId);
  const candidatePath = recording?.filePath || path.join(RECORDINGS_DIR, `${recordingId}.webm`);
  try {
    const stat = await fs.stat(candidatePath);
    const safeStart = Math.max(0, start);
    const safeEnd = Math.min(end, stat.size - 1);
    if (safeStart > safeEnd) return null;
    return {
      source: 'local',
      stream: (await import('fs')).createReadStream(candidatePath, { start: safeStart, end: safeEnd }),
      size: stat.size,
      start: safeStart,
      end: safeEnd,
    };
  } catch {
    return null;
  }
}

export async function openRecordingStream(recordingId, rangeHeader) {
  const recording = await getRecording(recordingId);
  if (!recording) return null;

  const fullEnd = Math.max(0, (recording.sizeBytes || 1) - 1);
  const match = rangeHeader?.match(/bytes=(\d*)-(\d*)/);
  const start = match?.[1] ? Number(match[1]) : 0;
  const end = match?.[2] ? Number(match[2]) : fullEnd;

  const localResult = await readRecordingRange(recordingId, start, end);
  if (localResult) {
    return { recording, ...localResult, hasRange: Boolean(match) };
  }

  if (recording.driveFileId) {
    const driveStream = await getDriveFileStream({ driveFileId: recording.driveFileId, range: rangeHeader });
    if (driveStream) {
      return {
        recording,
        source: 'drive',
        stream: driveStream.stream,
        size: driveStream.size,
        contentRange: driveStream.contentRange,
        contentLength: driveStream.contentLength,
        mimeType: driveStream.mimeType,
        hasRange: driveStream.isPartial,
      };
    }
  }

  return null;
}

export async function retryRecordingUpload(recordingId) {
  const existing = await getRecording(recordingId);
  if (!existing) return null;

  const target = recordings.get(recordingId) || { ...existing, chunks: new Map() };
  target.filePath = target.filePath || path.join(RECORDINGS_DIR, `${recordingId}.webm`);
  target.uploadStatus = 'UPLOADING';
  recordings.set(recordingId, target);
  await persistRecordingMetadata(target);
  return performDriveUploadAndPersist(target);
}

export async function resumePendingUploads() {
  const all = await listAllRecordings();
  const pending = all.filter(
    (rec) =>
      rec.status === 'COMPLETED' &&
      !rec.isDriveVerified &&
      rec.uploadStatus !== 'COMPLETED'
  );
  const results = [];
  for (const rec of pending) {
    const filePath = rec.filePath || path.join(RECORDINGS_DIR, `${rec.recordingId}.webm`);
    try {
      await fs.access(filePath);
      const updated = await retryRecordingUpload(rec.recordingId);
      if (updated) results.push(updated);
    } catch {
      // No local file available to retry
    }
  }
  return results;
}

export async function storeUploadedRecording(buffer, metadata) {
  const recording = await createRecording({ ...metadata, recordingType: metadata.recordingType || 'camera' });
  await appendChunk(recording.recordingId, 0, buffer, metadata.duration);
  return finalizeRecording(recording.recordingId, metadata.duration);
}
