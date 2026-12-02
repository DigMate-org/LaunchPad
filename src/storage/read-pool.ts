import { Worker } from 'node:worker_threads';
import { HttpError } from '../core/security.js';
import type { SlowSqlSample } from './sql-telemetry.js';
import type {
  ReadWorkerJobKind,
  ReadWorkerJobMap,
  ReadWorkerRequest,
  ReadWorkerResponse,
  SerializedWorkerError,
} from './read-worker.js';

export type ReadPoolPriority = 'interactive' | 'background';

export interface ReadPoolOptions {
  dbPath: string;
  size?: number;
  slowSqlMs?: number;
  onSlowSql?: (sample: SlowSqlSample) => void;
  workerScript?: URL;
}

export interface ReadPoolStatus {
  enabled: boolean;
  mode: 'worker_pool' | 'main_thread_fallback';
  pool_size: number;
  spawned_workers: number;
  active_jobs: number;
  queued_jobs: number;
  completed_jobs: number;
  failed_jobs: number;
  restarts: number;
}

interface PendingJob {
  id: number;
  kind: ReadWorkerJobKind;
  payload: unknown;
  priority: ReadPoolPriority;
  attempts: number;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

interface WorkerSlot {
  index: number;
  worker: Worker;
  busy: PendingJob | null;
  closing: boolean;
}

function reviveError(serialized: SerializedWorkerError): Error {
  if (serialized.kind === 'http') {
    return new HttpError(
      serialized.status ?? 500,
      serialized.code ?? 'internal_error',
      serialized.field,
      serialized.detail,
    );
  }
  const error = new Error(serialized.message || 'read_worker_failed') as Error & { code?: string; errcode?: number };
  if (serialized.code) error.code = serialized.code;
  if (serialized.errcode !== undefined) error.errcode = serialized.errcode;
  return error;
}

/**
 * Bounded pool of strictly read-only SQLite `worker_threads` (`{ readOnly: true }` + `PRAGMA query_only=ON`).
 *
 * Design invariants:
 * - Single-writer invariant preserved: workers never acquire SQLite's write lock or run mutations.
 * - Lazy initialization: workers are spawned on first use so short-lived test stores pay zero thread overhead.
 * - Lane isolation: when `pool_size >= 2`, background maintenance reads leave at least one slot for interactive API queries.
 * - Observability preserved: every worker slow SQL sample is forwarded back to the main-thread `[slow-sql]` tracker/logger.
 * - Self-healing: unexpected worker crash retries idempotent read jobs once on a fresh worker (bounded by crash circuit breaker).
 */
export class SqliteReadPool {
  readonly size: number;
  private readonly dbPath: string;
  private readonly slowSqlMs: number;
  private readonly onSlowSql?: (sample: SlowSqlSample) => void;
  private readonly workerScript: URL;
  private readonly slots: (WorkerSlot | null)[];
  private readonly interactiveQueue: PendingJob[] = [];
  private readonly backgroundQueue: PendingJob[] = [];
  private nextJobId = 1;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private completedJobs = 0;
  private failedJobs = 0;
  private restarts = 0;
  private crashTimestamps: number[] = [];

  constructor(options: ReadPoolOptions) {
    this.dbPath = options.dbPath;
    this.size = Math.max(1, Math.min(4, Math.floor(options.size ?? 2)));
    this.slowSqlMs = options.slowSqlMs ?? 100;
    this.onSlowSql = options.onSlowSql;
    this.workerScript = options.workerScript ?? new URL('./read-worker.js', import.meta.url);
    this.slots = Array.from({ length: this.size }, () => null);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  run<K extends ReadWorkerJobKind>(
    kind: K,
    payload: ReadWorkerJobMap[K]['input'],
    options: { priority?: ReadPoolPriority } = {},
  ): Promise<ReadWorkerJobMap[K]['output']> {
    if (this.closed) return Promise.reject(new Error('read_pool_closed'));
    const priority = options.priority ?? 'interactive';
    return new Promise((resolve, reject) => {
      const job: PendingJob = {
        id: this.nextJobId++,
        kind,
        payload,
        priority,
        attempts: 0,
        resolve,
        reject,
      };
      if (priority === 'background') this.backgroundQueue.push(job);
      else this.interactiveQueue.push(job);
      this.pump();
    });
  }

  status(): ReadPoolStatus {
    let spawned = 0;
    let active = 0;
    for (const slot of this.slots) {
      if (slot && !slot.closing) {
        spawned++;
        if (slot.busy) active++;
      }
    }
    return {
      enabled: !this.closed,
      mode: 'worker_pool',
      pool_size: this.size,
      spawned_workers: spawned,
      active_jobs: active,
      queued_jobs: this.interactiveQueue.length + this.backgroundQueue.length,
      completed_jobs: this.completedJobs,
      failed_jobs: this.failedJobs,
      restarts: this.restarts,
    };
  }

  private activeBackgroundCount(): number {
    let count = 0;
    for (const slot of this.slots) {
      if (slot?.busy?.priority === 'background') count++;
    }
    return count;
  }

  private canStartBackground(): boolean {
    if (this.size <= 1) return true;
    return this.activeBackgroundCount() < this.size - 1;
  }

  private pickSlot(priority: ReadPoolPriority): WorkerSlot | null {
    // Background jobs prefer slot 0 so per-worker read caches (task_records / role_candidate) stay warm.
    // Interactive jobs prefer idle higher slots first so they avoid evicting or queueing behind slot 0.
    const order = priority === 'background'
      ? Array.from({ length: this.size }, (_, i) => i)
      : Array.from({ length: this.size }, (_, i) => this.size - 1 - i);

    for (const index of order) {
      const slot = this.slots[index];
      if (slot && !slot.closing && !slot.busy) return slot;
    }
    for (const index of order) {
      if (!this.slots[index]) return this.spawnSlot(index);
    }
    return null;
  }

  private spawnSlot(index: number): WorkerSlot {
    const worker = new Worker(this.workerScript, {
      workerData: { dbPath: this.dbPath, slowSqlMs: this.slowSqlMs },
    });
    // Idle workers never block process exit; active jobs ref() the worker until finished.
    worker.unref();
    const slot: WorkerSlot = { index, worker, busy: null, closing: false };
    this.slots[index] = slot;

    worker.on('message', (message: ReadWorkerResponse) => {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'result') {
        if (Array.isArray(message.slowSql)) {
          for (const sample of message.slowSql) this.onSlowSql?.(sample);
        }
        const job = slot.busy;
        if (!job || job.id !== message.id) return;
        slot.busy = null;
        worker.unref();
        if (message.ok) {
          this.completedJobs++;
          job.resolve(message.value);
        } else {
          this.failedJobs++;
          job.reject(reviveError(message.error));
        }
        this.pump();
      }
    });

    worker.on('error', error => {
      this.handleWorkerCrash(slot, error instanceof Error ? error : new Error(String(error)));
    });

    worker.on('exit', code => {
      if (this.slots[index] === slot) this.slots[index] = null;
      if (slot.closing || this.closed) return;
      this.handleWorkerCrash(slot, new Error(`read_worker_exited_${code}`));
    });

    return slot;
  }

  private handleWorkerCrash(slot: WorkerSlot, error: Error): void {
    if (this.slots[slot.index] === slot) this.slots[slot.index] = null;
    if (slot.closing || this.closed) {
      if (slot.busy) {
        const job = slot.busy;
        slot.busy = null;
        job.reject(new Error('read_pool_closed'));
      }
      return;
    }
    slot.closing = true;
    this.restarts++;
    const now = Date.now();
    this.crashTimestamps = this.crashTimestamps.filter(ts => now - ts < 30_000);
    this.crashTimestamps.push(now);
    const job = slot.busy;
    slot.busy = null;
    void slot.worker.terminate().catch(() => {});

    if (job) {
      // Read-only queries are idempotent: retry once on a fresh worker unless the pool is crash-looping.
      if (job.attempts < 1 && this.crashTimestamps.length <= 5) {
        job.attempts++;
        if (job.priority === 'background') this.backgroundQueue.unshift(job);
        else this.interactiveQueue.unshift(job);
      } else {
        this.failedJobs++;
        job.reject(error);
      }
    }
    this.pump();
  }

  private pump(): void {
    if (this.closed) return;
    while (this.interactiveQueue.length > 0) {
      const slot = this.pickSlot('interactive');
      if (!slot) break;
      const job = this.interactiveQueue.shift()!;
      this.dispatch(slot, job);
    }
    while (this.backgroundQueue.length > 0 && this.canStartBackground()) {
      const slot = this.pickSlot('background');
      if (!slot) break;
      const job = this.backgroundQueue.shift()!;
      this.dispatch(slot, job);
    }
  }

  private dispatch(slot: WorkerSlot, job: PendingJob): void {
    slot.busy = job;
    slot.worker.ref();
    try {
      slot.worker.postMessage({
        type: 'run',
        id: job.id,
        kind: job.kind,
        payload: job.payload,
      } satisfies ReadWorkerRequest);
    } catch (error) {
      slot.busy = null;
      slot.worker.unref();
      this.failedJobs++;
      job.reject(error instanceof Error ? error : new Error(String(error)));
      this.pump();
    }
  }

  /** Synchronously initiates shutdown for `Store.close()`; rejects pending jobs and terminates workers cleanly. */
  closeSync(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectQueued();
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (!slot) continue;
      this.slots[i] = null;
      slot.closing = true;
      if (slot.busy) {
        const job = slot.busy;
        slot.busy = null;
        job.reject(new Error('read_pool_closed'));
      }
      slot.worker.unref();
      try { slot.worker.postMessage({ type: 'close' } satisfies ReadWorkerRequest); } catch {}
      void slot.worker.terminate().catch(() => {});
    }
  }

  /** Gracefully closes every worker SQLite connection and awaits worker thread exit. */
  close(graceMs = 2_000): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.rejectQueued();
    const activeSlots: WorkerSlot[] = [];
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (!slot) continue;
      this.slots[i] = null;
      slot.closing = true;
      if (slot.busy) {
        const job = slot.busy;
        slot.busy = null;
        job.reject(new Error('read_pool_closed'));
      }
      activeSlots.push(slot);
    }
    this.closePromise = Promise.all(
      activeSlots.map(slot => new Promise<void>(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          void slot.worker.terminate().catch(() => {}).finally(finish);
        }, graceMs);
        slot.worker.ref();
        slot.worker.once('exit', finish);
        try {
          slot.worker.postMessage({ type: 'close' } satisfies ReadWorkerRequest);
        } catch {
          void slot.worker.terminate().catch(() => {}).finally(finish);
        }
      })),
    ).then(() => {});
    return this.closePromise;
  }

  private rejectQueued(): void {
    while (this.interactiveQueue.length) this.interactiveQueue.shift()!.reject(new Error('read_pool_closed'));
    while (this.backgroundQueue.length) this.backgroundQueue.shift()!.reject(new Error('read_pool_closed'));
  }
}
