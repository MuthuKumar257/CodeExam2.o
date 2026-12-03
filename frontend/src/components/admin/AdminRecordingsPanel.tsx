import React, { useEffect, useMemo, useState } from 'react';
import {
  Video,
  Search,
  RefreshCw,
  Play,
  Download,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  HardDrive,
  X,
  Loader2,
  ShieldCheck,
} from 'lucide-react';
import { Assessment, User } from '../../types';
import {
  AdminRecordingMetadata,
  fetchAdminRecordingsApi,
  fetchAuthorizedRecordingBlobUrl,
  resumePendingRecordingsApi,
  retryRecordingUploadApi,
} from '../../services/api';

interface AdminRecordingsPanelProps {
  assessments: Assessment[];
  users: User[];
  initialRecordings?: AdminRecordingMetadata[];
  disableAutoFetch?: boolean;
}

export function formatRecordingDuration(seconds?: number): string {
  const safeSecs = Math.max(0, Math.round(Number(seconds) || 0));
  const mins = Math.floor(safeSecs / 60);
  const secs = safeSecs % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatBytes(bytes?: number): string {
  const num = Number(bytes) || 0;
  if (num <= 0) return '0 KB';
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

export const AdminRecordingsPanel: React.FC<AdminRecordingsPanelProps> = ({
  assessments,
  users,
  initialRecordings,
  disableAutoFetch = false,
}) => {
  const [recordings, setRecordings] = useState<AdminRecordingMetadata[]>(initialRecordings || []);
  const [isLoading, setIsLoading] = useState<boolean>(!disableAutoFetch && !initialRecordings);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [assessmentFilter, setAssessmentFilter] = useState<string>('ALL');
  const [uploadStatusFilter, setUploadStatusFilter] = useState<string>('ALL');
  const [busyRecordingId, setBusyRecordingId] = useState<string | null>(null);
  const [isResumingAll, setIsResumingAll] = useState(false);

  // Authorized Admin playback modal state
  const [activePlayback, setActivePlayback] = useState<{
    recording: AdminRecordingMetadata;
    blobUrl: string | null;
    loading: boolean;
    error: string | null;
  } | null>(null);

  const loadRecordings = async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const res = await fetchAdminRecordingsApi();
      setRecordings(Array.isArray(res.recordings) ? res.recordings : []);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Failed to load proctoring recordings.');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (!disableAutoFetch) {
      loadRecordings();
    }
  }, [disableAutoFetch]);

  useEffect(() => {
    return () => {
      if (activePlayback?.blobUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(activePlayback.blobUrl);
      }
    };
  }, [activePlayback?.blobUrl]);

  const enrichedRecordings = useMemo(() => {
    return recordings.map((rec) => {
      const matchedAssessment = assessments.find((a) => String(a.id) === String(rec.assessmentId));
      const matchedUser = users.find((u) => String(u.id) === String(rec.studentId));
      return {
        ...rec,
        assessmentName: rec.assessmentName || matchedAssessment?.title || rec.assessmentId || 'Assessment',
        studentName: rec.studentName || matchedUser?.name || 'Student',
        studentRegisterNo:
          rec.studentRegisterNo ||
          (matchedUser as any)?.registerNumber ||
          (matchedUser as any)?.register_number ||
          '-',
      };
    });
  }, [recordings, assessments, users]);

  const filteredRecordings = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return enrichedRecordings.filter((rec) => {
      if (assessmentFilter !== 'ALL' && String(rec.assessmentId) !== assessmentFilter) {
        return false;
      }
      if (uploadStatusFilter !== 'ALL') {
        const up = String(rec.uploadStatus || '').toUpperCase();
        if (uploadStatusFilter === 'VERIFIED_DRIVE') {
          if (!rec.isDriveVerified) return false;
        } else if (uploadStatusFilter === 'PENDING_RETRY') {
          if (rec.isDriveVerified || up === 'COMPLETED') return false;
        } else if (up !== uploadStatusFilter) {
          return false;
        }
      }
      if (q) {
        const haystack = [
          rec.assessmentName,
          rec.assessmentId,
          rec.studentName,
          rec.studentRegisterNo,
          rec.studentId,
          rec.recordingId,
          rec.fileName,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [enrichedRecordings, searchTerm, assessmentFilter, uploadStatusFilter]);

  const stats = useMemo(() => {
    const total = enrichedRecordings.length;
    const verifiedDrive = enrichedRecordings.filter((r) => r.isDriveVerified).length;
    const pendingRetry = enrichedRecordings.filter((r) => !r.isDriveVerified && r.uploadStatus !== 'IN_PROGRESS').length;
    return { total, verifiedDrive, pendingRetry };
  }, [enrichedRecordings]);

  const handleOpenPlayback = async (recording: AdminRecordingMetadata) => {
    if (activePlayback?.blobUrl?.startsWith('blob:')) {
      URL.revokeObjectURL(activePlayback.blobUrl);
    }
    setActivePlayback({ recording, blobUrl: null, loading: true, error: null });
    try {
      const { blobUrl } = await fetchAuthorizedRecordingBlobUrl(recording.recordingId, 'stream');
      setActivePlayback({ recording, blobUrl, loading: false, error: null });
    } catch (err: any) {
      setActivePlayback({
        recording,
        blobUrl: null,
        loading: false,
        error: err?.message || 'Unable to load authorized video stream.',
      });
    }
  };

  const handleClosePlayback = () => {
    if (activePlayback?.blobUrl?.startsWith('blob:')) {
      URL.revokeObjectURL(activePlayback.blobUrl);
    }
    setActivePlayback(null);
  };

  const handleDownloadRecording = async (recording: AdminRecordingMetadata) => {
    setBusyRecordingId(recording.recordingId);
    setErrorMessage(null);
    try {
      const { blobUrl, fileName } = await fetchAuthorizedRecordingBlobUrl(recording.recordingId, 'download');
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = recording.fileName || fileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 2500);
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unable to download recording.');
    } finally {
      setBusyRecordingId(null);
    }
  };

  const handleRetryUpload = async (recordingId: string) => {
    setBusyRecordingId(recordingId);
    setErrorMessage(null);
    setActionMessage(null);
    try {
      const res = await retryRecordingUploadApi(recordingId);
      if (res.recording) {
        setRecordings((prev) =>
          prev.map((r) => (r.recordingId === recordingId ? { ...r, ...res.recording } : r))
        );
        setActionMessage(
          res.recording.isDriveVerified
            ? `Recording ${recordingId} uploaded and verified in Google Drive.`
            : `Retry ran for ${recordingId}: ${res.recording.uploadError || res.recording.uploadStatus}`
        );
      }
    } catch (err: any) {
      setErrorMessage(err?.message || 'Retry upload failed.');
    } finally {
      setBusyRecordingId(null);
    }
  };

  const handleResumeAllPending = async () => {
    setIsResumingAll(true);
    setErrorMessage(null);
    setActionMessage(null);
    try {
      const res = await resumePendingRecordingsApi();
      setActionMessage(`Processed ${res.resumedCount || 0} pending recording upload(s).`);
      await loadRecordings();
    } catch (err: any) {
      setErrorMessage(err?.message || 'Unable to resume pending uploads.');
    } finally {
      setIsResumingAll(false);
    }
  };

  const renderUploadStatusBadge = (rec: AdminRecordingMetadata) => {
    const up = String(rec.uploadStatus || 'PENDING').toUpperCase();
    if (rec.isDriveVerified && up === 'COMPLETED') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
          <CheckCircle2 className="w-3 h-3" />
          Drive Verified
        </span>
      );
    }
    if (up === 'LOCAL_PRESERVED') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">
          <HardDrive className="w-3 h-3" />
          Local Preserved (Retry Pending)
        </span>
      );
    }
    if (up === 'FAILED') {
      return (
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-300 border border-rose-500/30">
          <AlertTriangle className="w-3 h-3" />
          Upload Failed
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
        <Clock className="w-3 h-3" />
        {up}
      </span>
    );
  };

  return (
    <div className="p-6 space-y-6">
      <div className="flex flex-col md:flex-row md:items-end justify-between pb-6 border-b border-white/10 gap-4">
        <div>
          <span className="label-mono block mb-1">Hybrid Storage Telemetry • Private Google Drive + Supabase</span>
          <h1 className="font-display text-3xl font-extrabold text-white tracking-tight leading-none mb-2 flex items-center gap-2.5">
            <Video className="w-7 h-7 text-indigo-400" />
            <span>Proctoring Recordings</span>
          </h1>
          <p className="text-zinc-400 text-sm">
            Private examination video audit stored in hierarchical Google Drive folders with Supabase metadata verification.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            onClick={handleResumeAllPending}
            disabled={isResumingAll || stats.pendingRetry === 0}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-amber-500/15 border border-amber-500/30 text-amber-300 hover:bg-amber-500/25 disabled:opacity-40 cursor-pointer transition"
          >
            {isResumingAll ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}
            <span>Resume Pending Uploads ({stats.pendingRetry})</span>
          </button>

          <button
            onClick={loadRecordings}
            disabled={isLoading}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold bg-slate-800 border border-slate-700 text-slate-200 hover:bg-slate-700 cursor-pointer transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Summary Stats */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
          <span className="text-xs font-mono uppercase text-slate-400">Total Recordings</span>
          <div className="text-2xl font-extrabold text-white mt-1">{stats.total}</div>
        </div>
        <div className="bg-slate-900 border border-emerald-500/20 rounded-xl p-4">
          <span className="text-xs font-mono uppercase text-emerald-400 flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5" /> Verified Private Drive
          </span>
          <div className="text-2xl font-extrabold text-emerald-300 mt-1">{stats.verifiedDrive}</div>
        </div>
        <div className="bg-slate-900 border border-amber-500/20 rounded-xl p-4">
          <span className="text-xs font-mono uppercase text-amber-400">Pending / Local Preserved</span>
          <div className="text-2xl font-extrabold text-amber-300 mt-1">{stats.pendingRetry}</div>
        </div>
      </div>

      {errorMessage && (
        <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {actionMessage && (
        <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-300 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{actionMessage}</span>
        </div>
      )}

      {/* Filter Toolbar */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 flex flex-col md:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search student name, registration no, or assessment..."
            className="w-full pl-9 pr-3 py-2 bg-slate-950 border border-slate-800 rounded-lg text-xs text-white focus:outline-none focus:border-indigo-500"
          />
        </div>

        <select
          value={assessmentFilter}
          onChange={(e) => setAssessmentFilter(e.target.value)}
          className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
        >
          <option value="ALL">All Assessments</option>
          {assessments.map((asm) => (
            <option key={asm.id} value={asm.id}>
              {asm.title}
            </option>
          ))}
        </select>

        <select
          value={uploadStatusFilter}
          onChange={(e) => setUploadStatusFilter(e.target.value)}
          className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-indigo-500"
        >
          <option value="ALL">All Upload States</option>
          <option value="VERIFIED_DRIVE">Drive Verified</option>
          <option value="PENDING_RETRY">Pending / Local Preserved</option>
          <option value="FAILED">Upload Failed</option>
        </select>
      </div>

      {/* Recordings Table */}
      <div className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800 text-[11px] font-mono uppercase text-slate-400 bg-slate-950/60">
                <th className="py-3.5 px-4">Assessment</th>
                <th className="py-3.5 px-4">Student &amp; Register No</th>
                <th className="py-3.5 px-4">Type</th>
                <th className="py-3.5 px-4">Recording Status</th>
                <th className="py-3.5 px-4">Duration</th>
                <th className="py-3.5 px-4">Upload Status</th>
                <th className="py-3.5 px-4 text-right">Authorized Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80 text-xs">
              {isLoading ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-400">
                    <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2 text-indigo-400" />
                    Loading private proctoring metadata...
                  </td>
                </tr>
              ) : filteredRecordings.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-slate-400">
                    No proctoring recordings match your filter criteria.
                  </td>
                </tr>
              ) : (
                filteredRecordings.map((rec) => (
                  <tr key={rec.recordingId} className="hover:bg-slate-800/30 transition">
                    <td className="py-3.5 px-4">
                      <div className="font-semibold text-white">{rec.assessmentName}</div>
                      <div className="text-[10px] font-mono text-slate-500 mt-0.5">{rec.assessmentId}</div>
                    </td>
                    <td className="py-3.5 px-4">
                      <div className="font-semibold text-slate-200">{rec.studentName}</div>
                      <div className="text-[11px] font-mono text-indigo-400 mt-0.5">
                        {rec.studentRegisterNo || rec.studentId}
                      </div>
                    </td>
                    <td className="py-3.5 px-4">
                      <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px] uppercase">
                        {rec.recordingType || 'screen'}
                      </span>
                    </td>
                    <td className="py-3.5 px-4">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          rec.status === 'COMPLETED'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : rec.status === 'RECORDING'
                            ? 'bg-indigo-500/15 text-indigo-300'
                            : 'bg-slate-800 text-slate-300'
                        }`}
                      >
                        {rec.status}
                      </span>
                    </td>
                    <td className="py-3.5 px-4 font-mono text-slate-300">
                      <div>{formatRecordingDuration(rec.duration)}</div>
                      <div className="text-[10px] text-slate-500">{formatBytes(rec.sizeBytes)}</div>
                    </td>
                    <td className="py-3.5 px-4 space-y-1">
                      <div>{renderUploadStatusBadge(rec)}</div>
                      {rec.driveFolderPath && (
                        <div className="text-[10px] font-mono text-slate-500 truncate max-w-[220px]" title={rec.driveFolderPath}>
                          {rec.driveFolderPath}
                        </div>
                      )}
                    </td>
                    <td className="py-3.5 px-4">
                      <div className="flex items-center justify-end gap-2">
                        {!rec.isDriveVerified && rec.status === 'COMPLETED' && (
                          <button
                            onClick={() => handleRetryUpload(rec.recordingId)}
                            disabled={busyRecordingId === rec.recordingId}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-500/15 border border-amber-500/30 text-amber-300 hover:bg-amber-500/25 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Retry</span>
                          </button>
                        )}
                        <button
                          onClick={() => handleOpenPlayback(rec)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-indigo-600/20 border border-indigo-500/30 text-indigo-300 hover:bg-indigo-600/30 text-[11px] font-semibold cursor-pointer"
                        >
                          <Play className="w-3 h-3" />
                          <span>Play</span>
                        </button>
                        <button
                          onClick={() => handleDownloadRecording(rec)}
                          disabled={busyRecordingId === rec.recordingId}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 border border-slate-700 text-slate-200 hover:bg-slate-700 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                        >
                          <Download className="w-3 h-3" />
                          <span>Download</span>
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Private Authenticated Playback Modal */}
      {activePlayback && (
        <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl max-w-4xl w-full overflow-hidden shadow-2xl">
            <div className="p-4 border-b border-slate-800 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-white">
                  {activePlayback.recording.studentName} ({activePlayback.recording.studentRegisterNo || activePlayback.recording.studentId})
                </h3>
                <p className="text-[11px] text-slate-400">
                  {activePlayback.recording.assessmentName} • Duration {formatRecordingDuration(activePlayback.recording.duration)}
                </p>
              </div>
              <button
                onClick={handleClosePlayback}
                className="p-1.5 rounded-lg bg-slate-800 text-slate-300 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 bg-black">
              {activePlayback.loading ? (
                <div className="aspect-video flex flex-col items-center justify-center text-slate-400 text-xs">
                  <Loader2 className="w-6 h-6 animate-spin text-indigo-400 mb-2" />
                  <span>Streaming private recording via authenticated backend...</span>
                </div>
              ) : activePlayback.error ? (
                <div className="aspect-video flex flex-col items-center justify-center text-rose-300 text-xs gap-2">
                  <AlertTriangle className="w-6 h-6" />
                  <span>{activePlayback.error}</span>
                </div>
              ) : activePlayback.blobUrl ? (
                <video
                  src={activePlayback.blobUrl}
                  controls
                  autoPlay
                  playsInline
                  className="w-full aspect-video rounded-lg bg-slate-950"
                />
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
