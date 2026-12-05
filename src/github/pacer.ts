import type { Store } from '../storage/database.js';
import type { Bucket } from './rate-limits.js';

/**
 * Platform-level GitHub API request queue and proactive rate limiter, aligned with GitHub's official REST & GraphQL
 * secondary rate-limit guidance:
 * - Mutating requests (REST POST/PATCH/PUT/DELETE content writes and GraphQL mutations) are strictly serialized per
 *   credential bucket (installation / user / app) with at least `minWriteIntervalMs` spacing (>= 1s recommended).
 * - Content-creating writes obey proactive sliding-window budgets (`maxWritesPerMinute` vs GitHub's 80/min,
 *   `maxWritesPerHour` vs GitHub's 500/hr) and REST/GraphQL points budget (`maxPointsPerMinute` vs GitHub's 900 pts/min;
 *   5 pts per mutating call, 1 pt per read).
 * - Non-mutating reads (REST GET/HEAD, GraphQL queries, token minting) run through a bounded per-bucket FIFO queue
 *   (`maxReadConcurrency`, well below GitHub's 100 concurrent request cap).
 * - Active rate-limit windows (`blockedUntil`) are checked both before queueing and immediately before dispatch so queued
 *   callers never leak requests into an active 403/429 secondary limit.
 * - Waits within `maxInlineWaitMs` are paced transparently in the queue; longer waits throw `GithubPacerDeferredError`
 *   so tasks release their execution slot into `retry_wait` instead of blocking workers.
 */

export interface GithubPacingConfig {
  minWriteIntervalMs: number;
  maxWritesPerMinute: number;
  maxWritesPerHour: number;
  maxPointsPerMinute: number;
  maxReadConcurrency: number;
  maxInlineWaitMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_GITHUB_PACING: Readonly<Omit<GithubPacingConfig, 'now' | 'sleep'>> = Object.freeze({
  minWriteIntervalMs: 1500,
  maxWritesPerMinute: 30,
  maxWritesPerHour: 250,
  maxPointsPerMinute: 450,
  maxReadConcurrency: 4,
  maxInlineWaitMs: 20_000,
});

export type GithubRequestLane = 'read' | 'write';
export type GithubPacingReason = 'write_interval' | 'writes_per_minute' | 'writes_per_hour' | 'points_per_minute';

export interface GithubRequestSpec {
  lane: GithubRequestLane;
  points: number;
  countTowardsWriteCaps: boolean;
  resource: 'core' | 'graphql';
}

export interface GithubPacerSnapshot {
  queued_writes: number;
  active_write: boolean;
  queued_reads: number;
  active_reads: number;
  writes_last_minute: number;
  writes_last_hour: number;
  points_last_minute: number;
  next_write_at: number | null;
  limits: {
    min_write_interval_ms: number;
    max_writes_per_minute: number;
    max_writes_per_hour: number;
    max_points_per_minute: number;
    max_read_concurrency: number;
  };
}

export class GithubPacerDeferredError extends Error {
  constructor(
    readonly waitMs: number,
    readonly reason: GithubPacingReason,
    readonly bucketKey: string,
  ) {
    super(`GitHub pacer deferred (${reason}) on ${bucketKey} for ${waitMs}ms`);
    this.name = 'GithubPacerDeferredError';
  }
}

export class GithubPacerBlockedError extends Error {
  constructor(
    readonly until: number,
    readonly bucketKey: string,
    readonly resource: 'core' | 'graphql',
  ) {
    super(`GitHub bucket ${bucketKey} (${resource}) blocked until ${until}`);
    this.name = 'GithubPacerBlockedError';
  }
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

let globalConfig: GithubPacingConfig = { ...DEFAULT_GITHUB_PACING };

export function githubPacingConfig(): Readonly<GithubPacingConfig> {
  return globalConfig;
}

export function configureGithubPacing(patch: Partial<GithubPacingConfig>): void {
  globalConfig = { ...globalConfig, ...patch };
}

export function resetGithubPacingConfig(): void {
  globalConfig = { ...DEFAULT_GITHUB_PACING };
}

function isGraphqlMutation(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const query = typeof (body as any).query === 'string' ? (body as any).query : '';
  if (!query) return false;
  // Strip leading comments (`# ...`) and whitespace before inspecting operation keyword.
  const stripped = query.replace(/^(?:\s|#[^\n]*\n?)*/g, '');
  return /^mutation\b/i.test(stripped);
}

/** Classifies a GitHub REST or GraphQL request into read/write pacing lanes and point weight. */
export function classifyGithubRequest(method: string, path: string, body?: unknown): GithubRequestSpec {
  const upper = String(method || 'GET').toUpperCase();
  const cleanPath = String(path || '').split('?')[0] || '';
  if (cleanPath === '/rate_limit' && upper === 'GET') {
    return { lane: 'read', points: 0, countTowardsWriteCaps: false, resource: 'core' };
  }
  if (cleanPath === '/installation/token' && upper === 'DELETE') {
    return { lane: 'read', points: 0, countTowardsWriteCaps: false, resource: 'core' };
  }
  if (/^\/app\/installations\/[^/]+\/access_tokens$/.test(cleanPath) && upper === 'POST') {
    return { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'core' };
  }
  if (cleanPath === '/graphql') {
    if (isGraphqlMutation(body)) {
      return { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'graphql' };
    }
    return { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'graphql' };
  }
  if (upper === 'GET' || upper === 'HEAD') {
    return { lane: 'read', points: 1, countTowardsWriteCaps: false, resource: 'core' };
  }
  return { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'core' };
}

interface BucketState {
  writeTail: Promise<void>;
  queuedWrites: number;
  activeWrite: boolean;
  lastWriteAt: number;
  activeReads: number;
  readWaiters: Array<() => void>;
  writeTimestamps: number[];
  pointEvents: Array<{ at: number; points: number }>;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

export class GithubPacer {
  private readonly buckets = new Map<string, BucketState>();

  private state(bucketKey: string): BucketState {
    let s = this.buckets.get(bucketKey);
    if (!s) {
      s = {
        writeTail: Promise.resolve(),
        queuedWrites: 0,
        activeWrite: false,
        lastWriteAt: 0,
        activeReads: 0,
        readWaiters: [],
        writeTimestamps: [],
        pointEvents: [],
      };
      this.buckets.set(bucketKey, s);
    }
    return s;
  }

  private prune(s: BucketState, now: number): void {
    const hourCutoff = now - HOUR_MS;
    while (s.writeTimestamps.length > 0 && s.writeTimestamps[0]! <= hourCutoff) {
      s.writeTimestamps.shift();
    }
    const minCutoff = now - MINUTE_MS;
    while (s.pointEvents.length > 0 && s.pointEvents[0]!.at <= minCutoff) {
      s.pointEvents.shift();
    }
  }

  private computeWait(s: BucketState, spec: GithubRequestSpec, cfg: GithubPacingConfig, now: number): { waitUntil: number; reason: GithubPacingReason | null } {
    this.prune(s, now);
    let waitUntil = now;
    let reason: GithubPacingReason | null = null;
    const consider = (candidate: number, why: GithubPacingReason) => {
      if (candidate > waitUntil) {
        waitUntil = candidate;
        reason = why;
      }
    };

    if (spec.lane === 'write' && cfg.minWriteIntervalMs > 0 && s.lastWriteAt > 0) {
      consider(s.lastWriteAt + cfg.minWriteIntervalMs, 'write_interval');
    }

    if (spec.countTowardsWriteCaps) {
      if (cfg.maxWritesPerMinute > 0) {
        const minCutoff = now - MINUTE_MS;
        let firstIdx = 0;
        while (firstIdx < s.writeTimestamps.length && s.writeTimestamps[firstIdx]! <= minCutoff) firstIdx++;
        const countInMin = s.writeTimestamps.length - firstIdx;
        if (countInMin >= cfg.maxWritesPerMinute) {
          const expireIdx = s.writeTimestamps.length - cfg.maxWritesPerMinute;
          consider(s.writeTimestamps[expireIdx]! + MINUTE_MS, 'writes_per_minute');
        }
      }
      if (cfg.maxWritesPerHour > 0 && s.writeTimestamps.length >= cfg.maxWritesPerHour) {
        const expireIdx = s.writeTimestamps.length - cfg.maxWritesPerHour;
        consider(s.writeTimestamps[expireIdx]! + HOUR_MS, 'writes_per_hour');
      }
    }

    if (spec.points > 0 && cfg.maxPointsPerMinute > 0) {
      let total = 0;
      for (const e of s.pointEvents) total += e.points;
      if (total + spec.points > cfg.maxPointsPerMinute) {
        let remaining = total + spec.points;
        let releaseAt = now + MINUTE_MS;
        for (const e of s.pointEvents) {
          remaining -= e.points;
          if (remaining <= cfg.maxPointsPerMinute) {
            releaseAt = e.at + MINUTE_MS;
            break;
          }
        }
        consider(releaseAt, 'points_per_minute');
      }
    }

    return { waitUntil, reason };
  }

  private recordDispatch(s: BucketState, spec: GithubRequestSpec, at: number): void {
    this.prune(s, at);
    if (spec.countTowardsWriteCaps) s.writeTimestamps.push(at);
    if (spec.points > 0) s.pointEvents.push({ at, points: spec.points });
  }

  private async awaitBudget(
    bucketKey: string,
    s: BucketState,
    spec: GithubRequestSpec,
    cfg: GithubPacingConfig,
    options: { guard?: () => Promise<void>; checkBlocked?: () => number | null },
  ): Promise<void> {
    const nowFn = cfg.now ?? Date.now;
    const sleepFn = cfg.sleep ?? defaultSleep;
    for (;;) {
      if (options.guard) await options.guard();
      const now = nowFn();
      const blocked = options.checkBlocked?.() ?? null;
      if (blocked && blocked > now) throw new GithubPacerBlockedError(blocked, bucketKey, spec.resource);

      const { waitUntil, reason } = this.computeWait(s, spec, cfg, now);
      const waitMs = waitUntil - now;
      if (waitMs <= 0 || !reason) {
        this.recordDispatch(s, spec, now);
        return;
      }
      if (waitMs > cfg.maxInlineWaitMs) {
        throw new GithubPacerDeferredError(waitMs, reason, bucketKey);
      }
      await sleepFn(waitMs);
    }
  }

  /**
   * Executes `fn` inside the bucket's GitHub request queue (strictly serialized for writes, bounded FIFO concurrency
   * for reads) while enforcing secondary rate-limit budgets and active `blockedUntil` fences.
   */
  async run<T>(
    bucket: Bucket | undefined,
    spec: GithubRequestSpec,
    fn: () => Promise<T>,
    options: { guard?: () => Promise<void>; checkBlocked?: () => number | null; config?: GithubPacingConfig } = {},
  ): Promise<T> {
    if (!bucket) return fn();
    const cfg = options.config ?? globalConfig;
    const nowFn = cfg.now ?? Date.now;
    const preBlocked = options.checkBlocked?.() ?? null;
    if (preBlocked && preBlocked > nowFn()) {
      throw new GithubPacerBlockedError(preBlocked, bucket.key, spec.resource);
    }

    const s = this.state(bucket.key);
    if (spec.lane === 'write') {
      s.queuedWrites += 1;
      const previous = s.writeTail;
      let releaseTurn!: () => void;
      const current = new Promise<void>(resolve => { releaseTurn = resolve; });
      s.writeTail = current;
      try {
        await previous;
        s.queuedWrites = Math.max(0, s.queuedWrites - 1);
        await this.awaitBudget(bucket.key, s, spec, cfg, options);
        s.activeWrite = true;
        let dispatched = false;
        try {
          dispatched = true;
          return await fn();
        } finally {
          s.activeWrite = false;
          if (dispatched) s.lastWriteAt = Math.max(s.lastWriteAt, nowFn());
        }
      } catch (error) {
        // Ensure queuedWrites does not stay elevated if previous somehow rejected (never happens) or before decrement.
        throw error;
      } finally {
        releaseTurn();
      }
    }

    // Read lane: bounded FIFO concurrency semaphore.
    if (cfg.maxReadConcurrency > 0 && s.activeReads >= cfg.maxReadConcurrency) {
      await new Promise<void>(resolve => {
        s.readWaiters.push(resolve);
      });
    }
    s.activeReads += 1;
    try {
      await this.awaitBudget(bucket.key, s, spec, cfg, options);
      return await fn();
    } finally {
      s.activeReads = Math.max(0, s.activeReads - 1);
      const next = s.readWaiters.shift();
      if (next) next();
    }
  }

  snapshot(bucketKey: string, now = Date.now(), cfg: GithubPacingConfig = globalConfig): GithubPacerSnapshot {
    const s = this.buckets.get(bucketKey);
    const limits = {
      min_write_interval_ms: cfg.minWriteIntervalMs,
      max_writes_per_minute: cfg.maxWritesPerMinute,
      max_writes_per_hour: cfg.maxWritesPerHour,
      max_points_per_minute: cfg.maxPointsPerMinute,
      max_read_concurrency: cfg.maxReadConcurrency,
    };
    if (!s) {
      return {
        queued_writes: 0,
        active_write: false,
        queued_reads: 0,
        active_reads: 0,
        writes_last_minute: 0,
        writes_last_hour: 0,
        points_last_minute: 0,
        next_write_at: null,
        limits,
      };
    }
    this.prune(s, now);
    const minCutoff = now - MINUTE_MS;
    let writesLastMinute = 0;
    for (let i = s.writeTimestamps.length - 1; i >= 0; i--) {
      if (s.writeTimestamps[i]! > minCutoff) writesLastMinute++;
      else break;
    }
    let pointsLastMinute = 0;
    for (const e of s.pointEvents) pointsLastMinute += e.points;
    const writeProbe = this.computeWait(s, { lane: 'write', points: 5, countTowardsWriteCaps: true, resource: 'core' }, cfg, now);
    return {
      queued_writes: s.queuedWrites,
      active_write: s.activeWrite,
      queued_reads: s.readWaiters.length,
      active_reads: s.activeReads,
      writes_last_minute: writesLastMinute,
      writes_last_hour: s.writeTimestamps.length,
      points_last_minute: pointsLastMinute,
      next_write_at: writeProbe.waitUntil > now ? writeProbe.waitUntil : null,
      limits,
    };
  }
}

const storePacers = new WeakMap<Store, GithubPacer>();
const fallbackPacer = new GithubPacer();

/** Returns the process-wide GitHub pacer scoped to a Store instance (shared across all clients using that store). */
export function storeGithubPacer(store?: Store | null): GithubPacer {
  if (!store) return fallbackPacer;
  let pacer = storePacers.get(store);
  if (!pacer) {
    pacer = new GithubPacer();
    storePacers.set(store, pacer);
  }
  return pacer;
}

export function pacingReasonLabel(reason: GithubPacingReason): string {
  switch (reason) {
    case 'write_interval': return '写请求间隔限流';
    case 'writes_per_minute': return '每分钟写入配额限流';
    case 'writes_per_hour': return '每小时写入配额限流';
    case 'points_per_minute': return '每分钟 API 积分限流';
  }
}
