import { getLocalStoredUser } from './firebase';

function resolveApiBase(): string {
  const raw = (import.meta.env.VITE_API_URL || '').trim().replace(/\/$/, '');
  if (!raw || typeof window === 'undefined') return raw;
  if (
    window.location.protocol === 'https:' &&
    raw.startsWith('http://') &&
    !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(raw)
  ) {
    return raw.replace(/^http:\/\//i, 'https://');
  }
  return raw;
}

const API_BASE = resolveApiBase();
const REQUEST_TIMEOUT_MS = 30_000;

export interface RequestOptions extends RequestInit {
  timeoutMs?: number;
}

export class ApiRequestError extends Error {
  status?: number;
  errorCode?: string;
  requestId?: string;

  constructor(message: string, details: { status?: number; errorCode?: string; requestId?: string } = {}) {
    super(message);
    this.name = 'ApiRequestError';
    Object.assign(this, details);
  }
}

const inFlightRequests = new Map<string, Promise<any>>();

export function normalizeEmail(email: string): string {
  if (!email || typeof email !== 'string') return '';
  return email.trim().toLowerCase();
}

export function getApiAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const storedToken = typeof window !== 'undefined' ? localStorage.getItem('codeguard_auth_token') : null;
  if (storedToken) {
    headers['Authorization'] = `Bearer ${storedToken}`;
  }
  const localUser = getLocalStoredUser();
  if (localUser?.id) {
    headers['x-user-id'] = localUser.id;
    if (localUser.role) headers['x-user-role'] = localUser.role;
    if (localUser.institutionId) headers['x-user-institution'] = localUser.institutionId;
  }
  return headers;
}

async function request<T>(path: string, options: RequestOptions = {}, maxRetries: number = 2): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const isGet = method === 'GET';
  const isDelete = method === 'DELETE';
  const requestKey = `${method}:${path}`;

  // Deduplicate identical in-flight GET and DELETE requests (prevents duplicate requests from StrictMode, re-renders, multiple clicks)
  if ((isGet || isDelete) && !options.signal?.aborted) {
    const existing = inFlightRequests.get(requestKey);
    if (existing) {
      return existing as Promise<T>;
    }
  }

  const exec = async (): Promise<T> => {
    const storedToken = typeof window !== 'undefined' ? localStorage.getItem('codeguard_auth_token') : null;
    // The API verifies application JWTs issued by /api/auth/login. A Firebase
    // ID token has a different issuer and is not accepted by this middleware.
    const token = storedToken;
    const headers = new Headers(options.headers);
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const localUser = getLocalStoredUser();
    if (localUser?.id) {
      headers.set('x-user-id', localUser.id);
      if (localUser.role) headers.set('x-user-role', localUser.role);
      if (localUser.institutionId) headers.set('x-user-institution', localUser.institutionId);
    }
    if (options.body && !(options.body instanceof FormData)) headers.set('Content-Type', 'application/json');

    let attempt = 0;
    const retryableMethod = isGet || method === 'HEAD' || method === 'OPTIONS';
    const effectiveTimeout = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    while (true) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), effectiveTimeout);
      const abortHandler = () => controller.abort();
      options.signal?.addEventListener('abort', abortHandler, { once: true });
      try {
        const response = await fetch(`${API_BASE}${path}`, { ...options, headers, signal: controller.signal });
        if (!response.ok) {
          const isRetryable = retryableMethod &&
            (response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504);
          if (isRetryable && attempt < maxRetries) {
            attempt++;
            const retryAfter = response.headers.get('Retry-After');
            const retrySeconds = retryAfter ? Number(retryAfter) : NaN;
            const retryDate = retryAfter ? Date.parse(retryAfter) - Date.now() : NaN;
            const delay = Number.isFinite(retrySeconds)
              ? Math.max(0, retrySeconds * 1000)
              : Number.isFinite(retryDate)
                ? Math.max(0, retryDate)
                : 250 * Math.pow(2, attempt) + Math.random() * 150;
            await new Promise((resolve) => setTimeout(resolve, delay));
            continue;
          }

          const isJson = response.headers.get('content-type')?.includes('application/json');
          const body = isJson ? await response.json().catch(() => null) : null;
          const errorCode = body?.error?.code || body?.errorCode || 'REQUEST_FAILED';
          const errorMessage = body?.error?.message || body?.message || body?.error || 'The request could not be completed.';
          throw new ApiRequestError(
            errorMessage,
            { status: response.status, errorCode, requestId: body?.requestId }
          );
        }
        const isJson = response.headers.get('content-type')?.includes('application/json');
        if (isJson) return response.json() as Promise<T>;
        const text = await response.text();
        return (text ? { message: text } : {}) as Promise<T>;
      } catch (err: any) {
        if (retryableMethod && attempt < maxRetries && (err.name === 'TypeError' || err.name === 'AbortError')) {
          attempt++;
          await new Promise((resolve) => setTimeout(resolve, 300 * Math.pow(2, attempt)));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timeout);
        options.signal?.removeEventListener('abort', abortHandler);
      }
    }
  };

  if (isGet || isDelete) {
    const promise = exec().finally(() => {
      inFlightRequests.delete(requestKey);
    });
    inFlightRequests.set(requestKey, promise);
    return promise;
  }

  return exec();
}


export type DeletableResource =
  | 'users'
  | 'students'
  | 'faculty'
  | 'classes'
  | 'departments'
  | 'institutions'
  | 'questions'
  | 'assessments'
  | 'tests'
  | 'testcases';

export interface BulkDeleteQuestionsFailure {
  id: string;
  error: string;
}

export interface BulkDeleteQuestionsResult {
  deletedIds: string[];
  notFoundIds: string[];
  failed: BulkDeleteQuestionsFailure[];
  deletedCount: number;
  requestedCount: number;
  partial?: boolean;
}

export async function bulkDeleteQuestionsApi(
  questionIds: string[]
): Promise<BulkDeleteQuestionsResult> {
  if (!Array.isArray(questionIds) || questionIds.length === 0) {
    throw new Error('Select at least one question to delete.');
  }
  const uniqueIds = Array.from(new Set(questionIds.map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length === 0) {
    throw new Error('Select at least one valid question to delete.');
  }
  for (const id of uniqueIds) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id)) {
      throw new Error(`Invalid question ID: ${id}`);
    }
  }

  const response = await request<{
    success: boolean;
    partial?: boolean;
    data?: BulkDeleteQuestionsResult;
    message?: string;
  }>('/api/questions/bulk-delete', {
    method: 'POST',
    body: JSON.stringify({ questionIds: uniqueIds }),
  });

  const payload = response.data || {
    deletedIds: [],
    notFoundIds: [],
    failed: [],
    deletedCount: 0,
    requestedCount: uniqueIds.length,
  };

  return {
    deletedIds: Array.isArray(payload.deletedIds) ? payload.deletedIds : [],
    notFoundIds: Array.isArray(payload.notFoundIds) ? payload.notFoundIds : [],
    failed: Array.isArray(payload.failed) ? payload.failed : [],
    deletedCount: Number(payload.deletedCount ?? payload.deletedIds?.length ?? 0),
    requestedCount: Number(payload.requestedCount ?? uniqueIds.length),
    partial: Boolean(response.partial || (payload.failed && payload.failed.length > 0)),
  };
}

export async function deleteResource(resource: DeletableResource, id: string): Promise<{ success: boolean; id: string; alreadyDeleted?: boolean }> {
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id)) {
    throw new Error(`Invalid ${resource} ID.`);
  }
  let endpoint: string;
  if (resource === 'users') endpoint = `/api/users/${encodeURIComponent(id)}`;
  else if (resource === 'students') endpoint = `/api/students/${encodeURIComponent(id)}`;
  else if (resource === 'faculty') endpoint = `/api/faculty/${encodeURIComponent(id)}`;
  else if (resource === 'classes') endpoint = `/api/classes/${encodeURIComponent(id)}`;
  else if (resource === 'departments') endpoint = `/api/departments/${encodeURIComponent(id)}`;
  else if (resource === 'institutions') endpoint = `/api/institutions/${encodeURIComponent(id)}`;
  else if (resource === 'questions') endpoint = `/api/questions/${encodeURIComponent(id)}`;
  else if (resource === 'assessments' || resource === 'tests') endpoint = `/api/tests/${encodeURIComponent(id)}`;
  else if (resource === 'testcases') endpoint = `/api/testcases/${encodeURIComponent(id)}`;
  else endpoint = `/api/db/${resource}/${encodeURIComponent(id)}`;

  try {
    return await request<{ success: true; id: string }>(endpoint, { method: 'DELETE' });
  } catch (err: any) {
    // If resource is already gone (404), return idempotent success
    if (err?.status === 404 || err?.errorCode === 'NOT_FOUND' || err?.errorCode === 'USER_NOT_FOUND' || err?.errorCode === 'STUDENT_NOT_FOUND' || err?.errorCode === 'FACULTY_NOT_FOUND' || err?.errorCode === 'CLASS_NOT_FOUND') {
      return { success: true, id, alreadyDeleted: true };
    }
    throw err;
  }
}

export async function resetUserPasswordApi(userId: string, newPassword?: string) {
  if (!userId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(userId)) {
    throw new Error('Invalid user ID.');
  }
  return request<{ success: true; id: string; newPassword: string }>(`/api/users/${encodeURIComponent(userId)}/reset-password`, {
    method: 'POST',
    body: JSON.stringify({ password: newPassword, newPassword }),
  });
}

export async function updateUserPasswordApi(userId: string, newPassword: string) {
  if (!userId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(userId)) {
    throw new Error('Invalid user ID.');
  }
  return request<{ success: true; id: string; message: string }>(`/api/users/${encodeURIComponent(userId)}/update-password`, {
    method: 'POST',
    body: JSON.stringify({ password: newPassword, newPassword }),
  });
}

export async function generateReport(assessmentId: string, format: 'pdf' | 'csv') {
  return request<{ file: { id: string; fileName: string } }>('/api/reports/generate', {
    method: 'POST',
    body: JSON.stringify({ assessmentId, format }),
  });
}

export async function downloadFile(fileId: string): Promise<Blob> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('codeguard_auth_token') : null;
  const response = await fetch(`${API_BASE}/api/files/${fileId}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  if (!response.ok) {
    throw new ApiRequestError('The file could not be downloaded.', { status: response.status, requestId: response.headers.get('X-Request-Id') || undefined });
  }
  return response.blob();
}

export function saveBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

import { ScreenRecording, RecordingTimelineEvent, User, Classroom, Department, Institution, Assessment, Question, TestAttempt, Submission } from '../types';
export type { RecordingTimelineEvent };

export async function uploadRecordingApi(
  blob: Blob,
  metadata: {
    assessmentId?: string;
    sessionId?: string;
    candidateId?: string;
    recordingType?: 'camera' | 'screen';
    duration?: number;
  }
) {
  const formData = new FormData();
  formData.append('recording', blob, `${metadata.recordingType || 'camera'}_recording.webm`);
  if (metadata.assessmentId) formData.append('assessmentId', metadata.assessmentId);
  if (metadata.sessionId) formData.append('sessionId', metadata.sessionId);
  if (metadata.candidateId) formData.append('candidateId', metadata.candidateId);
  if (metadata.recordingType) formData.append('recordingType', metadata.recordingType);
  if (metadata.duration) formData.append('duration', String(metadata.duration || 0));

  return request<{ success: boolean; recording: any; streamUrl: string }>('/api/recordings/upload', {
    method: 'POST',
    body: formData,
  });
}

export async function fetchScreenRecordingApi(sessionId: string) {
  try {
    return await request<{ url: string | null; sizeBytes?: number; recordedAt?: string; isStored: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/screen-video`
    );
  } catch {
    return { url: null, isStored: false };
  }
}

/**
 * 1. Start a Screen Recording session
 */
export async function startScreenRecordingApi(payload: {
  assessmentId: string;
  attemptId: string;
  studentId?: string;
  studentName?: string;
  studentRegisterNo?: string;
}) {
  return request<{ success: boolean; recordingId: string; recording: ScreenRecording }>(
    '/api/recordings/start',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
}

/**
 * 2. Upload progressive chunk
 */
export async function uploadScreenChunkApi(
  recordingId: string,
  chunkBlob: Blob,
  chunkIndex: number,
  duration: number
) {
  const formData = new FormData();
  formData.append('chunk', chunkBlob, `chunk_${String(chunkIndex).padStart(5, '0')}.webm`);
  formData.append('chunkIndex', String(chunkIndex));
  formData.append('duration', String(duration));
  formData.append('chunkTimestamp', new Date().toISOString());

  return request<{
    success: boolean;
    recordingId: string;
    chunkIndex: number;
    totalChunks: number;
    duplicate?: boolean;
  }>(`/api/recordings/${encodeURIComponent(recordingId)}/chunk`, {
    method: 'POST',
    body: formData,
  });
}

/**
 * 3. Finalize screen recording
 */
export async function finalizeScreenRecordingApi(
  recordingId: string,
  payload: {
    duration: number;
    events?: RecordingTimelineEvent[];
  }
) {
  return request<{
    success: boolean;
    recordingId: string;
    status: string;
    duration: number;
    playbackUrl: string;
    chunkCount: number;
  }>(`/api/recordings/${encodeURIComponent(recordingId)}/finalize`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 4. Fetch screen recording metadata
 */
export async function fetchScreenRecordingMetadataApi(recordingId: string) {
  return request<{ success: boolean; recording: ScreenRecording }>(
    `/api/recordings/${encodeURIComponent(recordingId)}`
  );
}

/**
 * 5. Fetch all screen recordings for an assessment
 */
export async function fetchAssessmentScreenRecordingsApi(assessmentId: string) {
  return request<{ success: boolean; recordings: ScreenRecording[] }>(
    `/api/assessments/${encodeURIComponent(assessmentId)}/recordings`
  );
}

export interface AdminRecordingMetadata {
  recordingId: string;
  id?: string;
  assessmentId: string;
  assessmentName?: string;
  studentId: string;
  studentName?: string;
  studentRegisterNo?: string;
  recordingType?: 'screen' | 'camera' | string;
  fileName?: string;
  mimeType?: string;
  duration?: number;
  sizeBytes?: number;
  status: string;
  uploadStatus: string;
  storageProvider?: string;
  isDriveVerified?: boolean;
  driveFileId?: string | null;
  driveFolderId?: string | null;
  driveFolderPath?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  uploadedAt?: string | null;
  playbackUrl?: string;
  uploadError?: string | null;
}

export async function fetchAdminRecordingsApi(params: { assessmentId?: string; studentId?: string } = {}) {
  const qs = new URLSearchParams();
  if (params.assessmentId) qs.set('assessmentId', params.assessmentId);
  if (params.studentId) qs.set('studentId', params.studentId);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return request<{ success: boolean; recordings: AdminRecordingMetadata[] }>(
    `/api/recordings/admin/all${suffix}`
  );
}

export async function retryRecordingUploadApi(recordingId: string) {
  return request<{ success: boolean; recording: AdminRecordingMetadata }>(
    `/api/recordings/${encodeURIComponent(recordingId)}/retry`,
    { method: 'POST' }
  );
}

export async function resumePendingRecordingsApi() {
  return request<{ success: boolean; resumedCount: number; recordings: AdminRecordingMetadata[] }>(
    '/api/recordings/resume-pending',
    { method: 'POST' }
  );
}

export async function fetchAuthorizedRecordingBlobUrl(
  recordingIdOrUrl: string,
  mode: 'stream' | 'download' = 'stream'
): Promise<{ blobUrl: string; fileName: string; mimeType: string }> {
  const recId = recordingIdOrUrl.startsWith('/api/recordings/stream/')
    ? decodeURIComponent(recordingIdOrUrl.replace('/api/recordings/stream/', ''))
    : recordingIdOrUrl;
  const endpoint =
    mode === 'download'
      ? `${API_BASE}/api/recordings/${encodeURIComponent(recId)}/download`
      : `${API_BASE}/api/recordings/stream/${encodeURIComponent(recId)}`;

  const res = await fetch(endpoint, {
    headers: getApiAuthHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Unable to fetch recording (${res.status}).`);
  }
  const blob = await res.blob();
  const blobUrl = URL.createObjectURL(blob);
  const disp = res.headers.get('content-disposition') || '';
  const match = disp.match(/filename="([^"]+)"/i);
  const fileName = match?.[1] || `proctoring_${recId}.webm`;
  return {
    blobUrl,
    fileName,
    mimeType: blob.type || 'video/webm',
  };
}

/**
 * 6. Fetch live monitoring data for an assessment
 */
export async function fetchLiveMonitoringApi(assessmentId: string) {
  return request<{
    success: boolean;
    students: Array<{
      sessionId: string;
      attemptId: string;
      assessmentId: string;
      assessmentTitle?: string;
      studentId: string;
      studentName: string;
      studentEmail?: string;
      registerNumber?: string;
      status: string;
      streamStatus: string;
      screenActive: boolean;
      cameraActive: boolean;
      connectionStatus: string;
      warningsCount: number;
      timeSpentSeconds: number;
      recordingId?: string | null;
      chunkCount?: number;
      lastUploadedChunk?: number;
    }>;
  }>(`/api/monitoring/${encodeURIComponent(assessmentId)}`);
}

/**
 * 6b. Fetch question allocation monitoring records for an assessment (Admin / Faculty)
 */
export async function fetchAssessmentAllocationsApi(assessmentId: string) {
  return request<{
    success: boolean;
    data: {
      assessmentId: string;
      assessmentTitle: string;
      config: {
        randomizeQuestions: boolean;
        easyCount: number;
        mediumCount: number;
        hardCount: number;
        totalCount: number;
        poolMode: string;
      };
      allocations: Array<{
        sessionId: string | null;
        assessmentId: string;
        assessmentTitle: string;
        studentId: string;
        studentName: string;
        registerNumber: string;
        studentEmail?: string;
        attemptNumber: number;
        sessionStatus: string;
        allocationStatus: string;
        allocatedAt?: string | null;
        easyCount: number;
        mediumCount: number;
        hardCount: number;
        totalAllocated: number;
        totalMarks: number;
        allocatedQuestionIds: string[];
        allocatedQuestions: Array<{ id: string; title: string; difficulty: string; marks: number }>;
      }>;
    };
  }>(`/api/monitoring/allocations/${encodeURIComponent(assessmentId)}`);
}

/**
 * 7. Update monitoring status (tab switch, pause, resume, screen share interrupt)
 */
export async function updateMonitoringStatusApi(
  attemptId: string,
  payload: {
    status?: string;
    streamStatus?: string;
    screenActive?: boolean;
    cameraActive?: boolean;
    event?: {
      type: string;
      description: string;
      severity?: 'LOW' | 'MEDIUM' | 'HIGH' | 'INFO';
    };
  }
) {
  return request<{ success: boolean }>(`/api/monitoring/${encodeURIComponent(attemptId)}/status`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/**
 * 8. Fetch Google Drive storage metrics
 */
export async function fetchDriveStorageMetricsApi() {
  return request<{
    limitBytes: number;
    usageBytes: number;
    availableBytes: number;
    usagePercentage: number;
    recordingsCount: number;
    reportsCount: number;
    documentsCount: number;
    otherCount: number;
    recordingsSizeBytes: number;
    reportsSizeBytes: number;
    documentsSizeBytes: number;
    otherSizeBytes: number;
  }>('/api/drive/storage');
}

/**
 * 9. Test Google Drive Connection & Health
 */
export async function testGoogleDriveConnectionApi() {
  return request<{
    success: boolean;
    connected: boolean;
    provider: string;
    rootFolderName: string;
    rootFolderId: string;
    latencyMs: number;
    quota: {
      limit: number;
      usage: number;
      usagePercentage: number;
      available: number;
    };
    diagnosticTest: {
      folderCreated: boolean;
      fileWritten: boolean;
      fileRead: boolean;
      fileDeleted: boolean;
    };
  }>('/api/drive/test-connection');
}

/**
 * 10. Fetch Complete Storage & Video Metadata Audit Report
 */
export async function fetchStorageAuditReportApi() {
  return request<{
    success: boolean;
    auditTimestamp: string;
    overallHealth: string;
    healthScore: number;
    quota: {
      limitBytes: number;
      usageBytes: number;
      availableBytes: number;
      usagePercentage: number;
    };
    summary: {
      totalRecordings: number;
      totalUploaded: number;
      totalInProgress: number;
      totalFailed: number;
      totalSizeBytes: number;
    };
    auditChecklist: Array<{
      id: string;
      title: string;
      description: string;
      status: 'PASS' | 'WARN' | 'FAIL';
      details: string;
    }>;
    recordings: Array<{
      recordingId: string;
      attemptId: string;
      assessmentId: string;
      studentId: string;
      studentName: string;
      studentRegisterNo?: string;
      duration: number;
      chunkCount: number;
      status: string;
      uploadStatus: string;
      driveFileId?: string;
      driveFolderId?: string;
      playbackUrl?: string;
      timelineEventsCount: number;
      sizeBytes: number;
      startedAt: string;
      endedAt?: string;
      source: string;
      isDriveVerified: boolean;
      integrityStatus: 'VERIFIED' | 'IN_PROGRESS' | 'PENDING' | 'FAILED';
    }>;
  }>('/api/admin/storage/audit');
}

/**
 * 11. Run Live Storage Verification Test
 */
export async function runStorageVerificationTestApi() {
  return request<{
    success: boolean;
    testId: string;
    durationMs: number;
    allPassed: boolean;
    logs: Array<{
      step: string;
      status: 'SUCCESS' | 'FAILED';
      message: string;
    }>;
  }>('/api/admin/storage/run-verification', {
    method: 'POST',
  });
}

/**
 * 12. Fetch backend stored screen recording for candidate session
 */
export async function fetchSessionScreenVideoApi(sessionId: string) {
  return request<{
    url: string | null;
    isStored: boolean;
    recordingId?: string;
    driveFileId?: string;
    driveFolderId?: string;
    status?: string;
    uploadStatus?: string;
    duration?: number;
    chunkCount?: number;
    timelineEvents?: RecordingTimelineEvent[];
    sizeBytes?: number;
    recordedAt?: string;
  }>(`/api/sessions/${encodeURIComponent(sessionId)}/screen-video`);
}

/**
 * 13. Admin User Management APIs
 */
export async function adminCreateUserApi(data: {
  name: string;
  email: string;
  role: 'FACULTY' | 'CANDIDATE' | 'faculty' | 'student';
  registerNumber?: string;
  department?: string;
  classIds?: string[];
}) {
  return request<any>('/api/admin/users/create', {
    method: 'POST',
    body: JSON.stringify(data),
  });
}

export async function adminUpdateUserApi(
  userId: string,
  data: {
    name?: string;
    email?: string;
    registerNumber?: string;
    department?: string;
  }
) {
  return request<any>(`/api/admin/users/${encodeURIComponent(userId)}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
}

export async function adminToggleUserStatusApi(userId: string, status: 'active' | 'disabled') {
  return request<{ success: boolean; id: string; accountStatus: string }>(
    `/api/admin/users/${encodeURIComponent(userId)}/status`,
    {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }
  );
}

export async function adminForcePasswordChangeApi(userId: string) {
  return request<{ success: boolean; id: string; mustChangePassword: true }>(
    `/api/admin/users/${encodeURIComponent(userId)}/force-password-change`,
    {
      method: 'POST',
    }
  );
}

export async function adminForcePasswordResetApi(userId: string) {
  return request<{ success: boolean; id: string; message: string }>(
    `/api/admin/users/${encodeURIComponent(userId)}/force-password-reset`,
    {
      method: 'POST',
    }
  );
}

export async function adminRetryProvisioningApi(userId: string) {
  return request<any>(`/api/admin/users/${encodeURIComponent(userId)}/retry-provisioning`, {
    method: 'POST',
  });
}

/**
 * Modular Database Fetching APIs with Pagination & In-Flight Deduplication
 */
export interface PaginationInfo {
  page: number;
  limit: number;
  total: number;
  hasMore: boolean;
}

export interface PaginatedResponse<T> {
  success: boolean;
  data: T[];
  pagination: PaginationInfo;
  message?: string;
}

// 1. Students (/api/students)
export async function fetchStudentsApi(params: { page?: number; limit?: number; department?: string; signal?: AbortSignal } = {}): Promise<PaginatedResponse<User>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  if (params.department) query.set('department', params.department);
  const qStr = query.toString();
  return request<PaginatedResponse<User>>(`/api/students${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// 2. Faculty (/api/faculty)
export async function fetchFacultyApi(params: { page?: number; limit?: number; department?: string; signal?: AbortSignal } = {}): Promise<PaginatedResponse<User>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  if (params.department) query.set('department', params.department);
  const qStr = query.toString();
  return request<PaginatedResponse<User>>(`/api/faculty${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// 3. Admins (/api/admins)
export async function fetchAdminsApi(params: { page?: number; limit?: number; signal?: AbortSignal } = {}): Promise<PaginatedResponse<User>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  const qStr = query.toString();
  return request<PaginatedResponse<User>>(`/api/admins${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// 4. Classes (/api/classes)
export async function fetchClassesApi(params: { page?: number; limit?: number; department?: string; signal?: AbortSignal } = {}): Promise<PaginatedResponse<Classroom>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  if (params.department) query.set('department', params.department);
  const qStr = query.toString();
  return request<PaginatedResponse<Classroom>>(`/api/classes${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// 5. Departments (/api/departments)
export async function fetchDepartmentsApi(params: { page?: number; limit?: number; signal?: AbortSignal } = {}): Promise<PaginatedResponse<Department>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  const qStr = query.toString();
  return request<PaginatedResponse<Department>>(`/api/departments${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// 6. Institutions (/api/institutions)
export async function fetchInstitutionsApi(params: { page?: number; limit?: number; signal?: AbortSignal } = {}): Promise<PaginatedResponse<Institution>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  const qStr = query.toString();
  return request<PaginatedResponse<Institution>>(`/api/institutions${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// 7. Tests (/api/tests)
export async function fetchTestsApi(params: { page?: number; limit?: number; facultyId?: string; status?: string; signal?: AbortSignal } = {}): Promise<PaginatedResponse<Assessment>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  if (params.facultyId) query.set('facultyId', params.facultyId);
  if (params.status) query.set('status', params.status);
  const qStr = query.toString();
  return request<PaginatedResponse<Assessment>>(`/api/tests${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// 8. Questions (/api/questions)
export async function fetchQuestionsApi(params: { page?: number; limit?: number; difficulty?: string; signal?: AbortSignal } = {}): Promise<PaginatedResponse<Question>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  if (params.difficulty) query.set('difficulty', params.difficulty);
  const qStr = query.toString();
  return request<PaginatedResponse<Question>>(`/api/questions${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// 9. Attempts (/api/attempts)
export async function fetchAttemptsApi(params: { page?: number; limit?: number; testId?: string; studentId?: string; status?: string; signal?: AbortSignal } = {}): Promise<PaginatedResponse<TestAttempt>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  if (params.testId) query.set('testId', params.testId);
  if (params.studentId) query.set('studentId', params.studentId);
  if (params.status) query.set('status', params.status);
  const qStr = query.toString();
  return request<PaginatedResponse<TestAttempt>>(`/api/attempts${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// 10. Submissions (/api/submissions)
export async function fetchSubmissionsApi(params: { page?: number; limit?: number; testId?: string; studentId?: string; signal?: AbortSignal } = {}): Promise<PaginatedResponse<Submission>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  if (params.testId) query.set('testId', params.testId);
  if (params.studentId) query.set('studentId', params.studentId);
  const qStr = query.toString();
  return request<PaginatedResponse<Submission>>(`/api/submissions${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// 11. Assessment Result Publication & Privacy-Controlled Results (/api/tests/:id/*)
export interface AssessmentAggregateStatistics {
  lowestScore: number | null;
  averageScore: number | null;
  highestScore: number | null;
}

export interface StudentQuestionResultItem {
  questionId: string;
  title: string;
  difficulty: string;
  marksObtained: number;
  maxMarks: number;
  status: string;
  passedCount: number;
  totalTestCases: number;
  testCaseResults?: Array<{
    testcaseId: string;
    passed: boolean;
    isHidden: boolean;
    input?: string;
    expectedOutput?: string;
    actualOutput?: string;
    executionStatus?: string;
  }>;
}

export interface StudentAssessmentResult {
  assessmentId: string;
  title: string;
  sessionId?: string;
  resultsPublished: boolean;
  attempted?: boolean;
  eligible?: boolean;
  message?: string;
  marksObtained?: number;
  maxMarks?: number;
  percentage?: number;
  submittedAt?: string | null;
  questionResults?: StudentQuestionResultItem[];
  statistics?: AssessmentAggregateStatistics | null;
}

export async function publishAssessmentResultsApi(testId: string, resultsPublished: boolean) {
  return request<{ success: boolean; data: any; message?: string }>(
    `/api/tests/${encodeURIComponent(testId)}/publish-results`,
    {
      method: 'PATCH',
      body: JSON.stringify({ resultsPublished, showResultsToStudents: resultsPublished }),
    }
  );
}

export async function fetchMyAssessmentResultApi(testId: string, signal?: AbortSignal) {
  return request<{ success: boolean; data: StudentAssessmentResult }>(
    `/api/tests/${encodeURIComponent(testId)}/my-result`,
    { signal }
  );
}

export async function fetchAssessmentStatisticsApi(testId: string, signal?: AbortSignal) {
  return request<{ success: boolean; data: AssessmentAggregateStatistics }>(
    `/api/tests/${encodeURIComponent(testId)}/statistics`,
    { signal }
  );
}

// 12. Reports (/api/reports)
export async function fetchReportsApi(params: { page?: number; limit?: number; signal?: AbortSignal } = {}): Promise<PaginatedResponse<any>> {
  const query = new URLSearchParams();
  if (params.page) query.set('page', String(params.page));
  if (params.limit) query.set('limit', String(params.limit));
  const qStr = query.toString();
  return request<PaginatedResponse<any>>(`/api/reports${qStr ? `?${qStr}` : ''}`, { signal: params.signal });
}

// Bulk Student Import (/api/students/bulk-import or /api/students/import)
export async function bulkImportStudentsApi(
  students: Array<{
    name: string;
    email: string;
    registerNumber?: string;
    department?: string;
    password?: string;
  }>,
  options: { timeoutMs?: number } = {}
): Promise<{
  success: boolean;
  data: {
    importedCount: number;
    skippedCount: number;
    duplicatesInFile: number;
    duplicatesInDatabase: number;
    skippedEmails?: string[];
    imported?: any[];
    importedStudents?: any[];
    alreadyRegistered?: any[];
    failures?: any[];
    totalProcessed?: number;
  };
  message: string;
}> {
  return request('/api/students/bulk-import', {
    method: 'POST',
    body: JSON.stringify({ students }),
    timeoutMs: options.timeoutMs ?? 60_000,
  });
}

export const importStudentsApi = bulkImportStudentsApi;

export async function createStudentApi(student: {
  name: string;
  email: string;
  registerNumber?: string;
  department?: string;
  password?: string;
  role?: string;
  institution_id?: string;
  [key: string]: any;
}): Promise<any> {
  return request('/api/students', {
    method: 'POST',
    body: JSON.stringify(student),
  });
}

export async function createUserApi(user: {
  name: string;
  email: string;
  registerNumber?: string;
  employeeId?: string;
  department?: string;
  password?: string;
  role?: string;
  institution_id?: string;
  [key: string]: any;
}): Promise<any> {
  return request('/api/users', {
    method: 'POST',
    body: JSON.stringify(user),
  });
}

export async function updateStudentApi(
  id: string,
  updates: Record<string, any>
): Promise<any> {
  return request(`/api/students/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(updates),
  });
}

export async function updateUserApi(
  id: string,
  updates: Record<string, any>
): Promise<any> {
  return request(`/api/users/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(updates),
  });
}

