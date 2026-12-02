import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export type Row = Record<string, any>;

/** Minimal read-only SQLite interface shared by the main-thread Store and read-only worker connections. */
export interface ReadStore {
  readonly db: DatabaseSync;
  get(sql: string, ...args: SQLInputValue[]): Row | undefined;
  all(sql: string, ...args: SQLInputValue[]): Row[];
  hasTable(name: string): boolean;
  readTransaction<T>(fn: () => T): T;
}

export type SlowSqlSource = 'main' | 'worker';
export type SlowSqlOp = 'get' | 'all' | 'run' | 'begin' | 'commit' | 'transaction' | 'optimize';

export interface SlowSqlSample {
  source: SlowSqlSource;
  op: SlowSqlOp;
  ms: number;
  fingerprint: string;
  at: number;
}

export interface SlowSqlLaneSummary {
  count: number;
  total_ms: number;
  max_ms: number;
  p95_ms: number;
}

export interface SlowSqlStatementSummary {
  fingerprint: string;
  source: SlowSqlSource;
  op: SlowSqlOp;
  count: number;
  total_ms: number;
  max_ms: number;
  p95_ms: number;
}

export interface SlowSqlHourSummary {
  hour: string;
  main: SlowSqlLaneSummary;
  worker: SlowSqlLaneSummary;
  top_statements: SlowSqlStatementSummary[];
}

export interface SlowSqlSummary {
  window_hours: number;
  threshold_ms: number;
  totals: {
    main: SlowSqlLaneSummary;
    worker: SlowSqlLaneSummary;
  };
  hours: SlowSqlHourSummary[];
  top_statements: SlowSqlStatementSummary[];
}

/** SQL shape without parameter or literal values, for slow-statement logs and telemetry. */
export function sqlFingerprint(sql: string): string {
  const normalized = sql
    .replace(/--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|[xX]'(?:''|[^'])*'?|'(?:''|[^'])*'?|"(?:""|[^"])*"?|\b(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g,
      token => (token.startsWith('--') || token.startsWith('/*') ? ' ' : '?'))
    .replace(/\s+/g, ' ')
    .replace(/(?:\?\s*,\s*){2,}\?/g, '?,?...')
    .trim();
  return normalized.length > 240 ? normalized.slice(0, 240) + '...' : normalized;
}

const HOUR_MS = 3_600_000;
const MAX_SAMPLES = 512;
const MAX_STATEMENTS_PER_HOUR = 200;

export function hourFloor(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

export function percentile(samples: readonly number[], p: number): number {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Math.round(sorted[index]!);
}

interface LaneAccumulator {
  count: number;
  totalMs: number;
  maxMs: number;
  samples: number[];
}

interface StatementAccumulator extends LaneAccumulator {
  fingerprint: string;
  source: SlowSqlSource;
  op: SlowSqlOp;
}

interface HourBucket {
  hourMs: number;
  main: LaneAccumulator;
  worker: LaneAccumulator;
  statements: Map<string, StatementAccumulator>;
}

const emptyLane = (): LaneAccumulator => ({ count: 0, totalMs: 0, maxMs: 0, samples: [] });

function addSample(acc: LaneAccumulator, ms: number): void {
  acc.count++;
  acc.totalMs += ms;
  if (ms > acc.maxMs) acc.maxMs = ms;
  acc.samples.push(ms);
  if (acc.samples.length > MAX_SAMPLES) acc.samples.shift();
}

function summarizeLane(acc: LaneAccumulator): SlowSqlLaneSummary {
  return {
    count: acc.count,
    total_ms: Math.round(acc.totalMs),
    max_ms: Math.round(acc.maxMs),
    p95_ms: percentile(acc.samples, 0.95),
  };
}

function summarizeStatement(acc: StatementAccumulator): SlowSqlStatementSummary {
  return {
    fingerprint: acc.fingerprint,
    source: acc.source,
    op: acc.op,
    count: acc.count,
    total_ms: Math.round(acc.totalMs),
    max_ms: Math.round(acc.maxMs),
    p95_ms: percentile(acc.samples, 0.95),
  };
}

function compareStatements(a: SlowSqlStatementSummary, b: SlowSqlStatementSummary): number {
  return b.total_ms - a.total_ms || b.max_ms - a.max_ms || b.count - a.count || a.fingerprint.localeCompare(b.fingerprint);
}

/**
 * Bounded rolling per-hour slow SQL aggregator shared by main-thread queries and read-only worker queries.
 * Keeps only normalized fingerprints and timing aggregates — never bound parameter values or literals.
 */
export class SlowSqlTracker {
  private readonly buckets = new Map<number, HourBucket>();
  readonly windowHours: number;
  readonly thresholdMs: number;

  constructor(options: { windowHours?: number; thresholdMs?: number } = {}) {
    this.windowHours = Math.max(1, Math.min(168, options.windowHours ?? 24));
    this.thresholdMs = Math.max(0, options.thresholdMs ?? 100);
  }

  record(sample: SlowSqlSample): void {
    const ms = Number(sample.ms);
    const at = Number(sample.at);
    if (!Number.isFinite(ms) || ms < 0 || !Number.isFinite(at)) return;
    const h = hourFloor(at);
    let bucket = this.buckets.get(h);
    if (!bucket) {
      bucket = { hourMs: h, main: emptyLane(), worker: emptyLane(), statements: new Map() };
      this.buckets.set(h, bucket);
      this.prune(at);
    }
    const lane = sample.source === 'worker' ? bucket.worker : bucket.main;
    addSample(lane, ms);

    const fingerprint = String(sample.fingerprint || '').slice(0, 243) || '(unknown)';
    const key = `${sample.source}:${sample.op}:${fingerprint}`;
    let stmt = bucket.statements.get(key);
    if (!stmt) {
      if (bucket.statements.size >= MAX_STATEMENTS_PER_HOUR) {
        let victimKey: string | null = null;
        let victimTotal = Infinity;
        for (const [k, v] of bucket.statements) {
          if (v.totalMs < victimTotal) { victimTotal = v.totalMs; victimKey = k; }
        }
        if (victimKey && victimTotal < ms) bucket.statements.delete(victimKey);
        else return;
      }
      stmt = { ...emptyLane(), fingerprint, source: sample.source, op: sample.op };
      bucket.statements.set(key, stmt);
    }
    addSample(stmt, ms);
  }

  private prune(nowMs: number): void {
    const cutoff = hourFloor(nowMs) - (this.windowHours - 1) * HOUR_MS;
    for (const h of this.buckets.keys()) {
      if (h < cutoff) this.buckets.delete(h);
    }
  }

  summary(nowMs = Date.now(), topLimit = 10): SlowSqlSummary {
    this.prune(nowMs);
    const ordered = [...this.buckets.values()].sort((a, b) => b.hourMs - a.hourMs);
    const totalMain = emptyLane();
    const totalWorker = emptyLane();
    const mergedStatements = new Map<string, StatementAccumulator>();

    const mergeInto = (target: LaneAccumulator, src: LaneAccumulator) => {
      target.count += src.count;
      target.totalMs += src.totalMs;
      if (src.maxMs > target.maxMs) target.maxMs = src.maxMs;
      for (const s of src.samples) {
        target.samples.push(s);
        if (target.samples.length > MAX_SAMPLES * 2) target.samples.shift();
      }
    };

    const hours: SlowSqlHourSummary[] = ordered.map(bucket => {
      mergeInto(totalMain, bucket.main);
      mergeInto(totalWorker, bucket.worker);
      const hourTop = [...bucket.statements.values()]
        .map(summarizeStatement)
        .sort(compareStatements)
        .slice(0, Math.min(5, topLimit));
      for (const [key, stmt] of bucket.statements) {
        let merged = mergedStatements.get(key);
        if (!merged) {
          merged = { ...emptyLane(), fingerprint: stmt.fingerprint, source: stmt.source, op: stmt.op };
          mergedStatements.set(key, merged);
        }
        mergeInto(merged, stmt);
      }
      return {
        hour: new Date(bucket.hourMs).toISOString(),
        main: summarizeLane(bucket.main),
        worker: summarizeLane(bucket.worker),
        top_statements: hourTop,
      };
    });

    const topStatements = [...mergedStatements.values()]
      .map(summarizeStatement)
      .sort(compareStatements)
      .slice(0, topLimit);

    return {
      window_hours: this.windowHours,
      threshold_ms: this.thresholdMs,
      totals: {
        main: summarizeLane(totalMain),
        worker: summarizeLane(totalWorker),
      },
      hours,
      top_statements: topStatements,
    };
  }
}
