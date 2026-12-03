import type { Row, Store } from './database.js';
import type { ReadStore } from './sql-telemetry.js';
import type { RecordType, TrajectoryScope } from './trajectories.js';
import { diskFull } from './disk.js';
import { MigrationPhases, migratedPhases, type Move, type Phase } from './migration-phases.js';

export { legacyConversationScope, legacyScope, migratedPhases } from './migration-phases.js';

// Moves payloads written before #436 (run snapshots and webhook bodies: before #1403) out of SQLite rows into files,
// in the background after the control plane listens; readiness never waits for it. Each table is walked in rowid order in
// slices: a slice reads rows for at most `readMs`, appends their bodies to files, waits until the files are on disk
// (fdatasync, off the event loop), reads every record back against its hash, and then, in one short transaction,
// replaces the payload columns with headers and refs and saves the cursor. A restart resumes at the cursor. A row not reached yet still holds its payload,
// which every reader falls back to, so readers return the same content before and after.

/**
 * The process ran out of descriptors or memory: no fault of the row being moved, which is read again later. A record
 * read back reports a file it could not open as a TrajectoryError whose cause holds the file system error.
 */
const exhausted = (error: unknown): boolean => {
  const value = error as { code?: unknown; cause?: unknown } | null;
  return ['EMFILE', 'ENFILE', 'ENOMEM', 'EAGAIN'].includes(String(value?.code)) || (!!value?.cause && exhausted(value.cause));
};
export const migrationKey = 'trajectory_migration';

export interface PhaseState { cursor: number; migrated: number; skipped: number; failed: number; bytes: number; last_error: string | null; finished_at: string | null }
/** rate: records moved per second over the last minute; paused: why it waits for disk space (#671), or null. */
export interface MigrationState { started_at: string | null; updated_at: string | null; rate: number; paused?: 'low_disk' | 'disk_full' | null; phases: Record<string, PhaseState> }

export class PayloadMigration {
  private stopped = false;
  private running?: Promise<void>;
  private wake?: () => void;
  // Legacy files this migration has open, oldest first; closed beyond `openFiles` so descriptors stay bounded.
  private readonly touched = new Map<string, TrajectoryScope>();
  // The context snapshot column the last migrated run of a task got, so a later run with the same context shares its
  // record. Cleared when a slice is given up or a record fails its check: a run then never shares a record not on disk.
  private readonly contexts = new Map<string, string>();
  // Records moved per slice in the last minute: [time, records].
  private readonly recent: [number, number][] = [];
  constructor(private readonly store: Store, private readonly options: { readMs?: number; pauseMs?: number; openFiles?: number; idleMs?: number; slowSliceMs?: number; lowDiskMs?: number; exhaustedMs?: number;
    guard?: { check(): { low: boolean } | null } | null; log?: (line: string) => void; now?: () => number } = {}) {}

  private get now() { return this.options.now ?? (() => performance.now()); }
  private logSlowSlice(phase: string, step: 'read' | 'verify' | 'apply', ms: number, rows: number) {
    if (ms >= (this.options.slowSliceMs ?? 200)) (this.options.log ?? console.warn)(`[slow-migration] ${phase} ${step} ${Math.round(ms)} ms (${rows} rows)`);
  }

  /** Starts the background work; call after the service listens. */
  start(): void { if (!this.running) this.running = this.loop().catch(error => (this.options.log ?? console.error)('[migration] stopped: ' + String(error))); }
  async stop(): Promise<void> { this.stopped = true; this.wake?.(); await this.running; }
  /** Waits ms, or less when stopped. */
  private pause(ms: number) {
    // stop() may run during a slice's file sync, before this pause has registered its wake callback.
    if (this.stopped) return Promise.resolve();
    return new Promise<void>(resolve => { const timer = setTimeout(done, ms); timer.unref?.(); function done() { clearTimeout(timer); resolve(); } this.wake = done; });
  }

  /** Progress for the storage page (see migrationProgress). */
  state() { return migrationProgress(this.store); }

  // A slice writes the bodies once more before the rows give them up, so it waits while the disk is below its reserve or
  // became full during the slice (#671): the rows not reached keep their payloads and move once there is space again.
  private async waitForSpace(state: MigrationState, reason: 'low_disk' | 'disk_full') {
    if (state.paused !== reason) { state.paused = reason; try { this.save(state); } catch {} }
    this.closeTouched(0); this.contexts.clear();
    await this.pause(this.options.lowDiskMs ?? 60_000);
  }
  // Out of descriptors or memory: the slice gave up before the row that hit it; every migration file is closed and the
  // row is read again after a pause, instead of being counted failed and passed by the cursor for good.
  private async waitForResources() {
    (this.options.log ?? console.warn)('[migration] out of descriptors or memory; retrying shortly');
    this.closeTouched(0); this.contexts.clear();
    await this.pause(this.options.exhaustedMs ?? 60_000);
  }

  private async loop() {
    const state = readState(this.store);
    state.started_at ??= new Date().toISOString();
    const phases = new MigrationPhases(this.store, this.contexts, this.append.bind(this));
    try {
      for (;;) {
        for (const phase of phases.definitions()) {
          if (this.stopped) return;
          if (this.store.hasTable(phase.table)) await this.run(phase, state);
        }
        this.closeTouched(0);
        if (this.stopped) return;
        // Rows written later without a file (no run to file them under) are picked up on the next pass.
        await this.pause(this.options.idleMs ?? 10 * 60_000);
      }
    } finally { this.closeTouched(0); }
  }

  private async run(phase: Phase, state: MigrationState): Promise<number> {
    const progress = state.phases[phase.name] ??= { cursor: 0, migrated: 0, skipped: 0, failed: 0, bytes: 0, last_error: null, finished_at: null };
    const next = this.store.db.prepare(`SELECT rowid AS migration_rowid,${phase.select ?? '*'} FROM ${phase.table} WHERE rowid>? ORDER BY rowid LIMIT 1`);
    let total = 0;
    while (!this.stopped) {
      if ((this.options.guard === undefined ? this.store.disk : this.options.guard)?.check()?.low) { await this.waitForSpace(state, 'low_disk'); continue; }
      if (state.paused) { state.paused = null; this.save(state); }
      // `now` may be a test's clock for the slow-step logs; the pause below is measured in real time.
      const started = this.now(), startedAt = performance.now(), moves: Move[] = [];
      let cursor = progress.cursor, skipped = 0, failed = 0, readRows = 0, error: string | null = null, full = false, short = false;
      // Read at least one row, then until the slice's time is used; a single row is bounded by its own size.
      for (let read = 0; read === 0 || this.now() - started < (this.options.readMs ?? 25) && moves.length < (phase.maxRows ?? 200); read++) {
        const row = next.get(cursor) as Row | undefined;
        if (!row) break;
        readRows++;
        const rowid = Number(row.migration_rowid);
        try { const move = phase.move(row); if (move) moves.push(move); else skipped++; }
        catch (failure) {
          // A full disk is not the row's fault: the slice ends before it.
          if (diskFull(failure)) { full = true; break; }
          if (exhausted(failure)) { short = true; break; }
          failed++; error = `${phase.table} rowid ${rowid}: ${String((failure as Error)?.message ?? failure).slice(0, 300)}`;
        }
        cursor = rowid;
      }
      this.logSlowSlice(phase.name, 'read', this.now() - started, readRows);
      if (cursor === progress.cursor) {
        if (full) { await this.waitForSpace(state, 'disk_full'); continue; }
        if (short) { await this.waitForResources(); continue; }
        progress.finished_at ??= new Date().toISOString(); this.save(state); return total;
      }
      // The files reach the disk before any row stops holding its payload; each record is read back against its hash.
      // Lines written before a failed sync are never referenced: the rows keep their payloads.
      try { await Promise.all([...[...new Set(moves.map(move => move.refs.at(-1)!).filter(Boolean))].map(ref => this.store.trajectories.sync(ref)), ...moves.map(move => move.sync?.())]); }
      catch (failure) {
        if (diskFull(failure)) { await this.waitForSpace(state, 'disk_full'); continue; }
        if (exhausted(failure)) { await this.waitForResources(); continue; }
        throw failure;
      }
      const verifyStarted = this.now();
      let unchecked = false;
      const verified = moves.filter(move => {
        try { for (const ref of move.refs) this.store.trajectories.read(ref); for (const blob of move.blobs ?? []) this.store.trajectories.getBlob(blob); move.verify?.(); return true; }
        catch (failure) { if (exhausted(failure)) unchecked = true; else { failed++; error = String((failure as Error).message).slice(0, 300); } this.contexts.clear(); return false; }
      });
      this.logSlowSlice(phase.name, 'verify', this.now() - verifyStarted, moves.length);
      // A record that could not be read back for want of descriptors is not known to be bad: the whole slice is read again.
      if (unchecked) { await this.waitForResources(); continue; }
      const now = Date.now();
      this.recent.push([now, verified.length]);
      while (this.recent.length && this.recent[0]![0] < now - 60_000) this.recent.shift();
      state.rate = Math.round(this.recent.reduce((sum, [, count]) => sum + count, 0) / Math.max(1, (now - this.recent[0]![0]) / 1000));
      const applyStarted = this.now();
      try {
        this.store.transaction(() => {
          for (const move of verified) move.apply();
          Object.assign(progress, { cursor, migrated: progress.migrated + verified.length, skipped: progress.skipped + skipped, failed: progress.failed + failed,
            bytes: progress.bytes + verified.reduce((sum, move) => sum + move.bytes, 0), last_error: error ?? progress.last_error, finished_at: null });
          this.save(state);
        });
      } catch (failure) {
        if (!diskFull(failure)) throw failure;
        // The progress in memory moved with the rolled back slice; the saved one did not.
        Object.assign(progress, readState(this.store).phases[phase.name] ?? { cursor: 0, migrated: 0, skipped: 0, failed: 0, bytes: 0, last_error: null, finished_at: null });
        await this.waitForSpace(state, 'disk_full'); continue;
      }
      this.logSlowSlice(phase.name, 'apply', this.now() - applyStarted, verified.length);
      total += verified.length;
      this.closeTouched(this.options.openFiles ?? 32);
      if (full) { await this.waitForSpace(state, 'disk_full'); continue; }
      if (short) { await this.waitForResources(); continue; }
      // Leave at least as much time to everything else as this slice took; a slice that only skipped rows wrote nothing,
      // so it waits no longer than it ran (a phase that moves few rows of a large table walks the rest quickly).
      const ran = performance.now() - startedAt;
      await this.pause(moves.length ? Math.max(this.options.pauseMs ?? 10, ran) : ran);
    }
    return total;
  }

  private save(state: MigrationState) {
    state.updated_at = new Date().toISOString();
    this.store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', migrationKey, JSON.stringify(state));
  }

  private append(scope: TrajectoryScope, type: RecordType, id: string, data: unknown): string {
    this.touched.delete(scope.key); this.touched.set(scope.key, scope);
    return this.store.trajectories.append(scope, type, id, data);
  }
  private closeTouched(keep: number) {
    while (this.touched.size > keep) { const [key] = this.touched.keys(); this.touched.delete(key!); this.store.trajectories.close(key!); }
  }
}

/**
 * Progress per table (cursor, counts, bytes, last error, finished time), the rate, and the rows not examined yet per
 * table, estimated as max(rowid) minus the cursor: never counted, so reading it costs one index lookup per table.
 */
export function migrationProgress(store: ReadStore): MigrationState & { remaining: Record<string, number> } {
  const state = readState(store), remaining: Record<string, number> = {};
  for (const [phase, table] of migratedPhases) {
    const last = store.hasTable(table) ? Number(store.get(`SELECT max(rowid) n FROM ${table}`)?.n ?? 0) : 0;
    remaining[phase] = Math.max(0, last - (state.phases[phase]?.cursor ?? 0));
  }
  return { ...state, remaining };
}

function readState(store: ReadStore): MigrationState {
  try { return JSON.parse(store.get('SELECT value FROM settings WHERE key=?', migrationKey)?.value ?? 'null') ?? fresh(); } catch { return fresh(); }
}
const fresh = (): MigrationState => ({ started_at: null, updated_at: null, rate: 0, phases: {} });
