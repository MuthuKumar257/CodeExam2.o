import { supabaseSyncLogger, SyncAction } from './supabaseSyncLogger';

export type QueuePriority = 'HIGH' | 'NORMAL' | 'LOW';
export type TaskState = 'PENDING' | 'SENDING' | 'SUCCESS' | 'RETRY';

export interface QueuedWriteTask<T = any> {
  id: string;
  table: string;
  recordId: string;
  data: any;
  action: SyncAction;
  priority: QueuePriority;
  priorityLevel: number; // 1 (Highest: Submissions) to 5 (Lowest: Proctoring)
  state: TaskState;
  enqueuedAt: number;
  retries: number;
  maxRetries: number;
  traceId: string;
  cancelled?: boolean;
  resolve?: (value: { success: boolean; data?: T; error?: string }) => void;
  reject?: (reason?: any) => void;
}

export interface QueueStatus {
  pendingCount: number;
  inFlightCount: number;
  processedCount: number;
  failedCount: number;
  coalescedCount: number;
  isProcessing: boolean;
  concurrencyLimit: number;
  activeItems: Array<{
    id: string;
    table: string;
    recordId: string;
    action: SyncAction;
    priority: QueuePriority;
    state: TaskState;
    enqueuedAt: number;
  }>;
}

type QueueListener = (status: QueueStatus) => void;

const PENDING_STORAGE_KEY = 'codeguard_pending_writes';
const FAILED_RECOVERY_STORAGE_KEY = 'codeguard_failed_writes_recovery';
const TERMINAL_SESSION_STATES = new Set([
  'SUBMITTED',
  'AUTO_SUBMITTED',
  'COMPLETED',
  'TERMINATED_MALPRACTICE',
  'DISQUALIFIED',
  'EXPIRED',
  'CANCELLED',
]);

function isCorruptSessionWrite(table: string, recordId: string, data: any): boolean {
  if (!['attempts', 'sessions'].includes(table)) return false;
  const idStr = String(recordId || '').trim();
  if (!idStr || /^(evt-|res-|log-|setting-)/i.test(idStr)) return true;
  if (data?.isProctoringEvent || data?.isResultRecord || data?.isAuditLog) return true;
  return false;
}

function mergeCoalescedWritePayload(table: string, prevData: any, nextData: any): any {
  if (!prevData || typeof prevData !== 'object' || !nextData || typeof nextData !== 'object') {
    return nextData;
  }
  if (!['attempts', 'sessions'].includes(table)) {
    return nextData;
  }
  const prevState = String(prevData.state || prevData.status || prevData.attempt_status || '').toUpperCase();
  const nextState = String(nextData.state || nextData.status || nextData.attempt_status || '').toUpperCase();
  const preserveCompleted = TERMINAL_SESSION_STATES.has(prevState) && !TERMINAL_SESSION_STATES.has(nextState);

  return {
    ...prevData,
    ...nextData,
    codeMap: { ...(prevData.codeMap || {}), ...(nextData.codeMap || {}) },
    selectedAnswers: { ...(prevData.selectedAnswers || {}), ...(nextData.selectedAnswers || {}) },
    questionStatuses: { ...(prevData.questionStatuses || {}), ...(nextData.questionStatuses || {}) },
    ...(preserveCompleted
      ? {
          state: prevState,
          status: prevState,
          attempt_status: prevData.attempt_status || prevState,
          submissionStatus: prevData.submissionStatus || prevState,
          completedAt: prevData.completedAt || prevData.completed_at,
        }
      : {}),
  };
}

function getPriorityLevel(table: string, explicitPriority?: QueuePriority): number {
  if (table === 'submissions') return 1;
  if (table === 'attempts') return 2;
  if (table === 'sessions') return 3;
  if (table === 'answers') return 4;
  if (table === 'proctoring_events') return 5;
  if (explicitPriority === 'HIGH') return 1;
  if (explicitPriority === 'LOW') return 5;
  return 3;
}

/**
 * ClientWriteQueue
 * Serializes and governs all Supabase/backend writes originating from App.tsx and frontend services.
 * - Persistent local queue states (PENDING -> SENDING -> SUCCESS / RETRY)
 * - Prioritized dispatch (1. Submissions, 2. Attempts, 3. Sessions, 4. Answers, 5. Proctoring)
 * - Resilient offline-first persistence via browser storage
 * - Automatic exponential backoff without permanent write drop for active tests
 */
export class ClientWriteQueue {
  private queue: QueuedWriteTask[] = [];
  private inFlight = new Map<string, QueuedWriteTask>();
  private activeCount = 0;
  private maxConcurrency = 4;
  private listeners = new Set<QueueListener>();

  // Metrics
  private processedCount = 0;
  private failedCount = 0;
  private coalescedCount = 0;

  constructor() {
    this.restorePersistedQueue();
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        console.log('[ClientWriteQueue] Online event detected. Resuming write queue...');
        this.processNext();
      });
    }
  }

  private restorePersistedQueue() {
    if (typeof window === 'undefined') return;
    try {
      const raw = localStorage.getItem(PENDING_STORAGE_KEY);
      if (!raw) return;
      const parsed: QueuedWriteTask[] = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // Stale DELETE actions, obsolete 'results' writes, corrupted session IDs, or expired tasks are purged cleanly
        const CRITICAL_TABLES = new Set(['submissions', 'attempts', 'sessions', 'answers', 'proctoring_events']);
        const USER_OR_ROSTER_TABLES = new Set(['users', 'students', 'faculty', 'classes', 'departments', 'institutions']);
        const validTasks = parsed.filter((item) => {
          if (item.action === 'DELETE') return false;
          if (item.table === 'results') return false;
          if (isCorruptSessionWrite(item.table, item.recordId, item.data)) return false;
          if (item.retries >= (item.maxRetries || 6)) return false;
          if (!CRITICAL_TABLES.has(item.table)) {
            if (item.retries > (USER_OR_ROSTER_TABLES.has(item.table) ? 2 : 3)) {
              return false;
            }
            const maxAgeMs = USER_OR_ROSTER_TABLES.has(item.table) ? 10 * 60 * 1000 : 60 * 60 * 1000;
            if ((Date.now() - (item.enqueuedAt || 0)) > maxAgeMs) {
              return false;
            }
          }
          return true;
        });
        validTasks.forEach((item) => {
          item.state = 'PENDING';
          this.queue.push(item);
        });
        this.sortQueue();
        this.persistQueue();
        if (validTasks.length > 0) {
          console.log(`[ClientWriteQueue] Restored ${validTasks.length} pending writes from local storage.`);
        }
      }
    } catch (err) {
      console.warn('[ClientWriteQueue] Failed to restore pending writes:', err);
    }

    if (typeof window !== 'undefined') {
      (window as any).clearCodeExamQueue = () => {
        this.clear();
        try {
          localStorage.removeItem(PENDING_STORAGE_KEY);
        } catch {}
        console.log('[ClientWriteQueue] Queue cleared successfully.');
      };
    }
  }

  private persistQueue() {
    if (typeof window === 'undefined') return;
    try {
      const serializable = this.queue.map(({ resolve, reject, ...rest }) => rest);
      localStorage.setItem(PENDING_STORAGE_KEY, JSON.stringify(serializable));
    } catch {}
  }

  private sortQueue() {
    this.queue.sort((a, b) => {
      if (a.priorityLevel !== b.priorityLevel) {
        return a.priorityLevel - b.priorityLevel; // lower number = higher priority
      }
      return a.enqueuedAt - b.enqueuedAt;
    });
  }

  public setConcurrency(limit: number) {
    this.maxConcurrency = Math.max(1, limit);
    this.processNext();
  }

  public enqueueWrite<T = any>(
    table: string,
    recordId: string,
    data: any,
    options: {
      action?: SyncAction;
      priority?: QueuePriority;
      maxRetries?: number;
      customHeaders?: Record<string, string>;
    } = {}
  ): Promise<{ success: boolean; data?: T; error?: string }> {
    if (table === 'results' && (options.action || 'UPSERT') === 'UPSERT') {
      return Promise.resolve({
        success: false,
        error: 'Assessment results are generated by the scoring service.',
      });
    }
    if (isCorruptSessionWrite(table, recordId, data)) {
      return Promise.resolve({
        success: false,
        error: 'Invalid session identifier rejected before queuing.',
      });
    }

    const action = options.action || 'UPSERT';
    const priorityLevel = getPriorityLevel(table, options.priority);
    const priority = options.priority || (priorityLevel <= 2 ? 'HIGH' : priorityLevel >= 5 ? 'LOW' : 'NORMAL');
    const isCriticalTable = ['submissions', 'attempts', 'sessions', 'answers', 'proctoring_events'].includes(table);
    const maxRetries = options.maxRetries ?? (isCriticalTable ? 6 : 3);
    const traceId = `cwq-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const taskKey = `${table}:${recordId}`;

    return new Promise((resolve, reject) => {
      // 1. In-flight coalescing: If the same record and action is currently in flight, chain resolvers
      const flightTask = this.inFlight.get(taskKey);
      if (flightTask && flightTask.action === action) {
        this.coalescedCount++;
        const origResolve = flightTask.resolve;
        const origReject = flightTask.reject;
        flightTask.resolve = (res) => {
          origResolve?.(res);
          resolve(res);
        };
        flightTask.reject = (err) => {
          origReject?.(err);
          reject(err);
        };
        return;
      }

      // 2. Queue Coalescing: Check if an identical record is already waiting in queue
      const existingIdx = this.queue.findIndex((t) => `${t.table}:${t.recordId}` === taskKey && t.state !== 'SENDING');
      if (existingIdx >= 0) {
        this.coalescedCount++;
        const oldTask = this.queue[existingIdx];
        
        this.queue[existingIdx] = {
          ...oldTask,
          data: mergeCoalescedWritePayload(table, oldTask.data, data),
          action,
          priorityLevel: Math.min(oldTask.priorityLevel, priorityLevel),
          priority: priorityLevel < oldTask.priorityLevel ? priority : oldTask.priority,
          enqueuedAt: Date.now(),
          traceId,
          state: 'PENDING',
          resolve: (res) => {
            oldTask.resolve?.(res);
            resolve(res);
          },
          reject: (err) => {
            oldTask.reject?.(err);
            reject(err);
          },
        };

        this.persistQueue();
        this.notify();
        this.processNext();
        return;
      }

      const task: QueuedWriteTask = {
        id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        table,
        recordId,
        data,
        action,
        priority,
        priorityLevel,
        state: 'PENDING',
        enqueuedAt: Date.now(),
        retries: 0,
        maxRetries,
        traceId,
        resolve,
        reject,
      };

      this.queue.push(task);
      this.sortQueue();
      this.persistQueue();
      this.notify();
      this.processNext();
    });
  }

  public enqueueDelete(
    table: string,
    recordId: string,
    options: { priority?: QueuePriority; maxRetries?: number } = {}
  ): Promise<{ success: boolean; error?: string }> {
    return this.enqueueWrite(table, recordId, { id: recordId, deleted: true }, {
      ...options,
      action: 'DELETE',
    });
  }

  /**
   * Cancels queued or retrying writes for a specific record (e.g. when a user is deleted)
   * so stale background retries never resurrect the deleted record.
   */
  public cancelWrites(tables: string | string[], recordId: string, actions: SyncAction[] = ['UPSERT']): number {
    const targetTables = new Set((Array.isArray(tables) ? tables : [tables]).map((t) => String(t).toLowerCase()));
    const targetActions = new Set(actions);
    const trimmedRecordId = String(recordId || '').trim();
    if (!trimmedRecordId) return 0;

    let cancelledCount = 0;
    const remaining: QueuedWriteTask[] = [];
    for (const task of this.queue) {
      const matches =
        targetTables.has(String(task.table).toLowerCase()) &&
        String(task.recordId).trim() === trimmedRecordId &&
        targetActions.has(task.action);

      if (matches) {
        task.cancelled = true;
        cancelledCount++;
        if (task.state === 'SENDING') {
          remaining.push(task);
        } else {
          task.resolve?.({ success: false, error: 'Write cancelled because record was deleted' });
        }
      } else {
        remaining.push(task);
      }
    }

    if (cancelledCount > 0) {
      this.queue = remaining;
      for (const [key, inFlightTask] of this.inFlight.entries()) {
        if (
          targetTables.has(String(inFlightTask.table).toLowerCase()) &&
          String(inFlightTask.recordId).trim() === trimmedRecordId &&
          targetActions.has(inFlightTask.action)
        ) {
          inFlightTask.cancelled = true;
          this.inFlight.delete(key);
        }
      }
      this.persistQueue();
      this.notify();
    }

    return cancelledCount;
  }

  private async processNext() {
    if (this.activeCount >= this.maxConcurrency || this.queue.length === 0) {
      return;
    }

    const taskIndex = this.queue.findIndex((t) => t.state === 'PENDING' || t.state === 'RETRY');
    if (taskIndex === -1) return;

    const task = this.queue[taskIndex];
    if (task.cancelled) {
      this.queue.splice(taskIndex, 1);
      this.persistQueue();
      task.resolve?.({ success: false, error: 'Write cancelled' });
      this.notify();
      this.processNext();
      return;
    }
    task.state = 'SENDING';
    this.activeCount++;
    const flightKey = `${task.table}:${task.recordId}`;
    this.inFlight.set(flightKey, task);
    this.persistQueue();
    this.notify();

    try {
      const result = await supabaseSyncLogger.executeMonitoredWrite(
        task.table,
        task.recordId,
        task.data,
        {
          action: task.action,
          maxRetries: 1,
        }
      );

      const isAlreadyDeleted =
        task.action === 'DELETE' &&
        (result.logEntry?.execution?.httpStatus === 404 ||
          /not found|already deleted|USER_NOT_FOUND|CLASS_NOT_FOUND/i.test(result.error || ''));

      if (task.cancelled) {
        const removeIdx = this.queue.findIndex((t) => t.id === task.id);
        if (removeIdx >= 0) this.queue.splice(removeIdx, 1);
        this.persistQueue();
        task.resolve?.({ success: false, error: 'Write cancelled' });
      } else if (result.success || isAlreadyDeleted) {
        task.state = 'SUCCESS';
        this.processedCount++;
        // Remove task from queue
        const removeIdx = this.queue.findIndex((t) => t.id === task.id);
        if (removeIdx >= 0) this.queue.splice(removeIdx, 1);
        this.persistQueue();
        task.resolve?.({ success: true, data: result.data || ({ alreadyDeleted: true } as any) });
      } else {
        const httpStatus = result.logEntry?.execution?.httpStatus;
        const errorCode = String(result.logEntry?.execution?.errorCode || '');
        const errorMsg = String(result.error || '');
        const isSchemaError =
          errorMsg.includes('PGRST204') ||
          errorMsg.includes('PGRST205') ||
          errorMsg.includes('schema cache') ||
          errorCode === 'PGRST204' ||
          errorCode === 'PGRST205';
        const isClientRuleRejection =
          httpStatus === 400 ||
          httpStatus === 401 ||
          httpStatus === 403 ||
          httpStatus === 404 ||
          httpStatus === 409 ||
          httpStatus === 413 ||
          httpStatus === 422 ||
          /validation|invalid|scoring service|INVALID_SESSION_ID|FORBIDDEN|ATTEMPT_ALREADY_FINALIZED/i.test(errorMsg);
        const isPermanentError = isSchemaError || isClientRuleRejection || task.table === 'results';

        const is429 = httpStatus === 429;
        const retryLimit = is429 ? Math.max(task.maxRetries, 8) : task.maxRetries;
        const canRetry = !isPermanentError && task.retries < retryLimit;

        if (canRetry && !task.cancelled) {
          task.retries++;
          task.state = 'RETRY';
          const retryAfterMs = result.logEntry?.execution?.retryAfterMs;
          let backoffDelay: number;
          if (typeof retryAfterMs === 'number' && retryAfterMs > 0) {
            backoffDelay = Math.min(60000, retryAfterMs + Math.random() * 500);
          } else if (is429) {
            backoffDelay = Math.min(30000, 2000 * Math.pow(1.6, Math.min(task.retries, 6)) + Math.random() * 750);
          } else {
            backoffDelay = Math.min(20000, Math.pow(2, Math.min(task.retries, 6)) * 400 + Math.random() * 400);
          }

          console.warn(
            `[ClientWriteQueue] Retrying [${task.table}:${task.recordId}] in ${Math.round(backoffDelay)}ms (Attempt ${task.retries}/${retryLimit}): ${result.error}`
          );

          this.persistQueue();
          setTimeout(() => {
            if (task.cancelled) {
              const idx = this.queue.findIndex((t) => t.id === task.id);
              if (idx >= 0) this.queue.splice(idx, 1);
              this.persistQueue();
              task.resolve?.({ success: false, error: 'Write cancelled' });
              this.notify();
              this.processNext();
              return;
            }
            task.state = 'PENDING';
            this.sortQueue();
            this.persistQueue();
            this.notify();
            this.processNext();
          }, backoffDelay);
        } else {
          this.failedCount++;
          console.error(`[ClientWriteQueue] Write stopped cleanly for [${task.table}:${task.recordId}]:`, result.error);
          if (['attempts', 'sessions', 'submissions', 'answers'].includes(task.table) && typeof window !== 'undefined') {
            try {
              const existingRaw = localStorage.getItem(FAILED_RECOVERY_STORAGE_KEY);
              const existingArr: any[] = existingRaw ? JSON.parse(existingRaw) : [];
              const nextRecovery = [
                { table: task.table, recordId: task.recordId, data: task.data, error: result.error, failedAt: new Date().toISOString() },
                ...(Array.isArray(existingArr) ? existingArr.filter((r) => !(r.table === task.table && r.recordId === task.recordId)) : []),
              ].slice(0, 50);
              localStorage.setItem(FAILED_RECOVERY_STORAGE_KEY, JSON.stringify(nextRecovery));
            } catch {}
          }
          const removeIdx = this.queue.findIndex((t) => t.id === task.id);
          if (removeIdx >= 0) this.queue.splice(removeIdx, 1);
          this.persistQueue();
          task.resolve?.({ success: false, error: result.error });
        }
      }
    } catch (err: any) {
      this.failedCount++;
      const removeIdx = this.queue.findIndex((t) => t.id === task.id);
      if (removeIdx >= 0) this.queue.splice(removeIdx, 1);
      this.persistQueue();
      task.resolve?.({ success: false, error: err?.message || String(err) });
    } finally {
      this.activeCount--;
      this.inFlight.delete(flightKey);
      this.persistQueue();
      this.notify();
      this.processNext();
    }
  }

  public getStatus(): QueueStatus {
    return {
      pendingCount: this.queue.filter((t) => t.state === 'PENDING' || t.state === 'RETRY').length,
      inFlightCount: this.activeCount,
      processedCount: this.processedCount,
      failedCount: this.failedCount,
      coalescedCount: this.coalescedCount,
      isProcessing: this.activeCount > 0,
      concurrencyLimit: this.maxConcurrency,
      activeItems: this.queue.slice(0, 10).map((t) => ({
        id: t.id,
        table: t.table,
        recordId: t.recordId,
        action: t.action,
        priority: t.priority,
        state: t.state,
        enqueuedAt: t.enqueuedAt,
      })),
    };
  }

  public subscribe(listener: QueueListener): () => void {
    this.listeners.add(listener);
    setTimeout(() => {
      if (this.listeners.has(listener)) {
        listener(this.getStatus());
      }
    }, 0);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyTimer: any = null;

  private notify() {
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      const status = this.getStatus();
      this.listeners.forEach((cb) => {
        try {
          cb(status);
        } catch (err) {
          console.warn('[ClientWriteQueue] Listener error:', err);
        }
      });
    }, 0);
  }

  public async flush(): Promise<void> {
    while (this.queue.length > 0 || this.activeCount > 0) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  public clear(): void {
    const drained = this.queue.splice(0, this.queue.length);
    drained.forEach((t) => t.resolve?.({ success: false, error: 'Queue cleared' }));
    this.persistQueue();
    this.notify();
  }
}

export const clientWriteQueue = new ClientWriteQueue();
