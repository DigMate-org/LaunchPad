import type { Row, Store } from './database.js';
import type { ReadStore } from './sql-telemetry.js';
import { payloadHeader, segment, type RecordType, type TrajectoryScope } from './trajectories.js';
import { candidateBlobKeys, historyData, inlineLogBytes, inlineSnapshotBytes, inputBlobBytes, inputBlobHashes, isBlobRef, legacySnapshot, logData, runSnapshotHeader, storedCandidate, storedInput, storedRunSnapshot, storedTaskCandidate, taskCandidateBlobs } from './payloads.js';
import { diskFull } from './disk.js';
import { deliveryBody, deliverySummary, inlineDeliveryBytes, removeDeliveryBody, syncDeliveryBody, writeDeliveryBodyUnsynced } from './webhook-bodies.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dispatchPayloads, dispatchUpdateData, hasInlineDispatchPayload, inlineReviewUpdateBytes, storeDispatchPayloads, storeReviewUpdate } from './dispatch-payloads.js';
import { resolveExecutionConfig, storeExecutionConfig } from './execution-configs.js';
import { historyBody, historyBodyTypesSql, inlineHistoryBytes, storeHistoryBody } from './history-bodies.js';

// Moves payloads written before #436 (run snapshots and webhook bodies: before #1403) out of SQLite rows into files,
// in the background after the control plane listens; readiness never waits for it. Each table is walked in rowid order in
// slices: a slice reads rows for at most `readMs`, appends their bodies to files, waits until the files are on disk
// (fdatasync, off the event loop), reads every record back against its hash, and then, in one short transaction,
// replaces the payload columns with headers and refs and saves the cursor. A restart resumes at the cursor. A row not reached yet still holds its payload,
// which every reader falls back to, so readers return the same content before and after.

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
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

/**
 * One row's move: the records it appended (or blobs it stored) and the update that points the row to them. A move that
 * wrote a file of its own says how to wait until it is on disk (sync) and how to read it back (verify).
 */
interface Move { refs: string[]; blobs?: string[]; sync?: () => Promise<void>; verify?: () => void; bytes: number; apply: () => void }
/**
 * maxRows: the most rows one slice moves (default 200); a phase whose rows each free a large body keeps its transaction
 * short with fewer. select: the columns a phase reads (default every column), so a phase that only moves some rows of a
 * table can leave the bodies of the others unread.
 */
interface Phase { name: string; table: string; maxRows?: number; select?: string; move(row: Row): Move | null }

/** A per-task file for records written before their run was known. */
export function legacyScope(repositoryId: string, taskId: string): TrajectoryScope {
  return { key: 'legacy:' + taskId, path: `${segment(repositoryId)}/${segment(taskId)}/legacy`, repository_id: repositoryId, task_id: taskId, run_id: null, conversation_id: null, turn_id: null };
}
/** A per-conversation file for conversation records written before #436. */
export function legacyConversationScope(conversationId: string, repositoryId: string | null): TrajectoryScope {
  return { key: 'legacy-conversation:' + conversationId, path: `conversations/${segment(conversationId)}/legacy`, repository_id: repositoryId, task_id: null, run_id: null,
    conversation_id: conversationId, turn_id: null };
}

export class PayloadMigration {
  private stopped = false;
  private running?: Promise<void>;
  private wake?: () => void;
  // Legacy files this migration has open, oldest first; closed beyond `openFiles` so descriptors stay bounded.
  private readonly touched = new Map<string, TrajectoryScope>();
  private readonly repositories = new Map<string, string | null>();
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
    try {
      for (;;) {
        for (const phase of this.phases()) {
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
  private repository(taskId: string): string | null {
    if (!this.repositories.has(taskId)) { if (this.repositories.size > 10_000) this.repositories.clear(); this.repositories.set(taskId, this.store.get('SELECT repository_id FROM tasks WHERE id=?', taskId)?.repository_id ?? null); }
    return this.repositories.get(taskId)!;
  }
  private taskScope(taskId: string | null): TrajectoryScope | null {
    const repository = taskId ? this.repository(taskId) : null;
    return taskId && repository ? legacyScope(repository, taskId) : null;
  }

  private phases(): Phase[] {
    const s = this.store;
    const operation = (table: 'task_tools' | 'role_conversation_operations' | 'service_role_operations'): Phase => ({ name: table, table, move: row => {
      // Only completed calls: a pending one may still be finished by a call in flight.
      if (row.state !== 'completed' || row.request_ref || row.result_ref) return null;
      const conversation = table !== 'task_tools';
      const request = conversation ? s.secrets.open(row.request, 'conversation-operation:' + row.id + ':request') : JSON.parse(row.request);
      const result = row.result === null ? null : conversation ? s.secrets.open(row.result, 'conversation-operation:' + row.id + ':result') : JSON.parse(row.result);
      const text = conversation ? JSON.stringify(request) : String(row.request);
      const scope = conversation ? this.conversationOf(table, row) : this.taskScope(row.task_id);
      if (!scope) return null;
      const requestRef = this.append(scope, 'tool_call', row.id, request), resultRef = this.append(scope, 'tool_result', row.id, result);
      return { refs: [requestRef, resultRef], bytes: text.length + String(row.result ?? '').length, apply: () => s.run(
        `UPDATE ${table} SET request=?,result=?,request_ref=?,result_ref=?,request_sha256=? WHERE id=? AND request_ref IS NULL AND result_ref IS NULL AND state='completed'`,
        conversation ? '{}' : JSON.stringify(payloadHeader(request)), conversation ? null : JSON.stringify(payloadHeader(result)), requestRef, resultRef, sha256(text), row.id) };
    } });
    return [
      // First: run snapshots are the largest bodies (#1403).
      { name: 'task_runs', table: 'task_runs', move: row => {
        const scope = this.taskScope(row.task_id), columns: Record<string, string> = {}, refs: string[] = [];
        if (!scope) return null;
        let bytes = 0;
        for (const part of ['context', 'config'] as const) {
          const text = String(row[part + '_snapshot']);
          if (runSnapshotHeader(text) || Buffer.byteLength(text) <= inlineSnapshotBytes) continue;
          // Only a snapshot that serializes back to its own text reads the same from its record; any other stays.
          if (JSON.stringify(JSON.parse(text)) !== text) continue;
          const stored = storedRunSnapshot(s, scope, `task_runs:${row.id}:${part}`, text, part === 'context' ? this.contexts.get(String(row.task_id)) : null,
            (scope, type, id, data) => this.append(scope, type, id, data));
          columns[part + '_snapshot'] = stored; refs.push(runSnapshotHeader(stored)!.$trajectory); bytes += text.length;
          if (part === 'context') { if (this.contexts.size > 10_000) this.contexts.clear(); this.contexts.set(String(row.task_id), stored); }
        }
        if (!refs.length) return null;
        // Snapshots are written once, when the run starts, so the row cannot have changed since it was read.
        return { refs, bytes, apply: () => s.run(`UPDATE task_runs SET ${Object.keys(columns).map(column => column + '=?').join(',')} WHERE id=?`, ...Object.values(columns), row.id) };
      } },
      // Second: bodies of accepted webhook deliveries (#1403), one file each, written here and synced off the event loop.
      // Clearing a body frees its overflow pages; 150 rows took 150–190 ms to commit, so a slice moves at most 40.
      { name: 'deliveries', table: 'deliveries', maxRows: 40, move: row => {
        if (row.status !== 'accepted' || row.payload_ref || row.payload_removed_at) return null;
        const body = Buffer.from(row.payload as Uint8Array);
        if (body.length <= inlineDeliveryBytes) return null;
        const stored = writeDeliveryBodyUnsynced(s, row.repository_id, String(row.id), body), summary = deliverySummary(body);
        return { refs: [], bytes: body.length, sync: () => syncDeliveryBody(s, stored.ref),
          verify: () => { deliveryBody(s, { payload_ref: stored.ref, payload_sha256: stored.sha256 }); },
          // A body the retention cleanup removed meanwhile stays removed, and the file nothing points to goes.
          apply: () => {
            if (!s.run("UPDATE deliveries SET payload=x'',payload_ref=?,payload_sha256=?,payload_bytes=?,payload_summary=? WHERE id=? AND payload_ref IS NULL AND payload_removed_at IS NULL",
              stored.ref, stored.sha256, stored.bytes, summary, row.id).changes) removeDeliveryBody(s, stored.ref);
          } };
      } },
      // Third and fourth (#1403): a submitted candidate's file lists (about 1.1 MB a row) and a task's context files
      // become blobs. Their own phase names: the tasks phase already walked its rows, and a cursor never goes back.
      // putBlob writes and syncs each blob and closes it before it returns, so it holds no descriptor past the row.
      { name: 'task_records_files', table: 'task_records', maxRows: 4, move: row => this.candidateMove(row, 'task_records', 'candidate', 'task_id') },
      { name: 'tasks_context_files', table: 'tasks', maxRows: 20, move: row => {
        const raw = String(row.input || ''), input = raw.length > inputBlobBytes ? JSON.parse(raw) : null, value = input?.context_files;
        if (!value || typeof value !== 'object' || Array.isArray(value) || isBlobRef(value)) return null;
        const text = storedInput(s, input, String(row.repository_id));
        if (text === raw) return null;
        return { refs: [], blobs: inputBlobHashes(text), bytes: raw.length - text.length, apply: () => s.run('UPDATE tasks SET input=? WHERE id=? AND input=?', text, row.id, raw) };
      } },
      operation('task_tools'), operation('role_conversation_operations'), operation('service_role_operations'),
      { name: 'model_requests', table: 'model_requests', move: row => {
        if (row.finished_at === null || row.request_ref || row.response_ref || (row.request_snapshot === null && row.response_snapshot === null)) return null;
        const scope = row.conversation_id ? legacyConversationScope(String(row.conversation_id), row.repository_id ?? null) : this.taskScope(row.task_id)
          ?? (row.repository_id ? legacyScope(String(row.repository_id), 'unassigned') : null);
        if (!scope) return null;
        const snapshot = (part: 'request' | 'response') => { const text = legacySnapshot(s, row, part); return text === null ? null : { $snapshot: JSON.parse(text) }; };
        const refs: string[] = [], request = snapshot('request'), response = snapshot('response');
        const requestRef = request ? this.append(scope, 'model_request', row.id, request) : null, responseRef = response ? this.append(scope, 'model_response', row.id, response) : null;
        if (requestRef) refs.push(requestRef); if (responseRef) refs.push(responseRef);
        return { refs, bytes: String(row.request_snapshot ?? '').length + String(row.response_snapshot ?? '').length, apply: () => s.run(
          'UPDATE model_requests SET request_snapshot=NULL,response_snapshot=NULL,request_ref=?,response_ref=? WHERE id=? AND request_ref IS NULL AND response_ref IS NULL', requestRef, responseRef, row.id) };
      } },
      { name: 'task_logs', table: 'task_logs', move: row => {
        if (row.content_ref || Buffer.byteLength(String(row.content)) <= inlineLogBytes) return null;
        const data = logData(String(row.content)), scope = this.taskScope(row.task_id);
        if (!scope || '$text' in (data as object)) return null;
        const ref = this.append(scope, 'log', row.id, data);
        return { refs: [ref], bytes: String(row.content).length, apply: () => s.run('UPDATE task_logs SET content=?,content_ref=? WHERE id=? AND content_ref IS NULL',
          JSON.stringify(payloadHeader(data, ['detail'])), ref, row.id) };
      } },
      { name: 'tasks', table: 'tasks', move: row => {
        // A task's large file lists become blobs (written and synced by putBlob); a task changed meanwhile keeps its input.
        const input = JSON.parse(String(row.input || '{}')), text = storedInput(s, input, String(row.repository_id));
        if (text.length === String(row.input).length) return null;
        return { refs: [], blobs: inputBlobHashes(text), bytes: String(row.input).length - text.length, apply: () => s.run('UPDATE tasks SET input=? WHERE id=? AND input=?', text, row.id, row.input) };
      } },
      { name: 'development_candidates', table: 'development_candidates', move: row => {
        // Large candidate file lists move out of SQLite into content-addressed blobs (#1304); rows already externalized skip.
        const raw = String(row.data || '');
        if (raw.length <= inputBlobBytes) return null;
        const repositoryId = this.repository(String(row.task_id));
        if (!repositoryId) return null;
        const candidate = JSON.parse(raw);
        const text = storedCandidate(s, candidate, repositoryId);
        if (text.length === raw.length) return null;
        const parsed = JSON.parse(text);
        const blobs = candidateBlobKeys.map(key => parsed[key]?.$blob).filter((hash): hash is string => typeof hash === 'string');
        return { refs: [], blobs, bytes: raw.length - text.length, apply: () => s.run('UPDATE development_candidates SET data=? WHERE task_id=? AND data=?', text, row.task_id, row.data) };
      } },
      { name: 'task_history', table: 'task_history', move: row => {
        // Snapshots of runner calls and logs, copied by triggers: moved as they are, the row keeps the ref.
        if (!['operation', 'runtime_log'].includes(row.type) || String(row.data).length <= inlineLogBytes) return null;
        const data = JSON.parse(String(row.data));
        if (data?.$trajectory) return null;
        const scope = this.taskScope(row.task_id);
        if (!scope) return null;
        const ref = this.append(scope, 'event', 'task_history:' + row.id, data);
        // characters: what length(data) was, which the console's event list shows for a body it leaves out.
        const text = String(row.data), characters = text.length - (text.match(/[\uD800-\uDBFF]/g)?.length ?? 0);
        return { refs: [ref], bytes: text.length, apply: () => s.run('UPDATE task_history SET data=? WHERE id=?', JSON.stringify({ $trajectory: ref, characters }), row.id) };
      } },
      // The task_history copy of each submitted candidate, stored like the row's (#1403). Only candidate rows' bodies are
      // read; the walk over the other rows reads their small leading columns.
      { name: 'task_history_candidates', table: 'task_history', maxRows: 4, select: "id,task_id,type,CASE WHEN type='candidate' THEN data END AS data",
        move: row => row.type === 'candidate' ? this.candidateMove(row, 'task_history', 'data', 'id') : null },
      // The copies #1459 removes from task_history. Only operation rows' small bodies are read; the walk over the other
      // rows reads their leading columns and the size of their body.
      { name: 'task_history_copies', table: 'task_history',
        select: "id,task_id,type,source_ref,octet_length(data) AS data_bytes,CASE WHEN type='operation' AND octet_length(data)<=8192 THEN data END AS data",
        move: row => row.type === 'operation' ? this.operationCopy(row) : row.type === 'runtime_log' ? this.logCopy(row) : null },
      // A candidate's other values over 2 KiB (claims, evidence results, report text) become blobs too (#1403, phase 3b).
      // The phases above already walked these tables, and a cursor never goes back.
      { name: 'task_records_bodies', table: 'task_records', maxRows: 4, move: row => this.candidateMove(row, 'task_records', 'candidate', 'task_id') },
      { name: 'task_history_candidate_bodies', table: 'task_history', maxRows: 4, select: "id,task_id,type,CASE WHEN type='candidate' THEN data END AS data",
        move: row => row.type === 'candidate' ? this.candidateMove(row, 'task_history', 'data', 'id') : null },
      // Every other value of a task's input over 2 KiB (#1403, phase 3b): the request, the copies of the webhook payload,
      // the previous result. The tasks phases above already walked the table.
      { name: 'tasks_input_values', table: 'tasks', maxRows: 20, move: row => {
        const raw = String(row.input || '');
        if (raw.length <= inputBlobBytes) return null;
        const input = JSON.parse(raw), text = storedInput(s, input, String(row.repository_id));
        if (text === JSON.stringify(input)) return null;
        return { refs: [], blobs: inputBlobHashes(text), bytes: raw.length - text.length, apply: () => s.run('UPDATE tasks SET input=? WHERE id=? AND input=?', text, row.id, raw) };
      } },
      { name: 'dispatch_event_payloads', table: 'dispatch_events', maxRows: 10, select: 'id,repository_id,delivery_id,options,merge', move: row => {
        const payloads = dispatchPayloads(s, row);
        const options = payloads.options(true), merge = payloads.merge(true);
        if (!hasInlineDispatchPayload(options, merge)) return null;
        const moved = storeDispatchPayloads(s, String(row.repository_id), row.delivery_id, options, merge);
        return {
          refs: [], blobs: moved.blobs,
          verify: () => {
            const restored = dispatchPayloads(s, { ...row, options: moved.options, merge: moved.merge });
            if (!isDeepStrictEqual(payloads.options(), restored.options())) throw new Error('dispatch_options_readback_mismatch');
            if (!isDeepStrictEqual(payloads.merge(), restored.merge())) throw new Error('dispatch_merge_readback_mismatch');
          },
          bytes: Buffer.byteLength(row.options) + Buffer.byteLength(row.merge ?? '') - Buffer.byteLength(moved.options) - Buffer.byteLength(moved.merge ?? ''),
          apply: () => s.run('UPDATE dispatch_events SET options=?,merge=? WHERE id=? AND options=? AND merge IS ?',
            moved.options, moved.merge, row.id, row.options, row.merge),
        };
      } },
      { name: 'task_execution_configs', table: 'task_execution_configs', maxRows: 10, select: 'task_id,snapshot', move: row => {
        const raw = String(row.snapshot), config = JSON.parse(raw);
        const repositoryId = this.repository(String(row.task_id));
        if (!repositoryId) return null;
        const { snapshot, blobs } = storeExecutionConfig(s, repositoryId, config);
        if (!blobs.length) return null;
        return {
          refs: [], blobs, bytes: Buffer.byteLength(raw) - Buffer.byteLength(snapshot),
          verify: () => {
            if (!isDeepStrictEqual(resolveExecutionConfig(s, config), resolveExecutionConfig(s, JSON.parse(snapshot))))
              throw new Error('execution_config_readback_mismatch');
          },
          apply: () => s.run('UPDATE task_execution_configs SET snapshot=? WHERE task_id=? AND snapshot=?', snapshot, row.task_id, raw),
        };
      } },
      { name: 'task_history_large_bodies', table: 'task_history', maxRows: 2,
        select: `id,task_id,type,CASE WHEN octet_length(data)>${inlineHistoryBytes} AND type IN (${historyBodyTypesSql}) THEN data END AS data`,
        move: row => {
          if (typeof row.data !== 'string') return null;
          const repository = this.repository(String(row.task_id));
          if (!repository) return null;
          const raw = row.data, moved = storeHistoryBody(s, repository, row.type, raw);
          if (!moved.hash) return null;
          return {
            refs: [], blobs: [moved.hash], bytes: Buffer.byteLength(raw) - Buffer.byteLength(moved.data),
            verify: () => {
              const compact = { ...row, data: moved.data };
              if (historyBody(s, moved.data) !== raw || historyData(s, row) !== historyData(s, compact))
                throw new Error('task_history_body_readback_mismatch');
            },
            apply: () => s.run('UPDATE task_history SET data=? WHERE id=? AND data=?', moved.data, row.id, raw),
          };
        } },
      { name: 'review_update_bodies', table: 'review_updates', maxRows: 8,
        select: `id,task_id,CASE WHEN octet_length(data)>${inlineReviewUpdateBytes} THEN data END AS data`,
        move: row => {
          if (typeof row.data !== 'string') return null;
          const repository = this.repository(String(row.task_id));
          if (!repository) return null;
          const raw = row.data, moved = storeReviewUpdate(s, repository, raw);
          if (!moved.hash) return null;
          return {
            refs: [], blobs: [moved.hash], bytes: Buffer.byteLength(raw) - Buffer.byteLength(moved.data),
            verify: () => {
              if (!isDeepStrictEqual(dispatchUpdateData(s, raw, text => text), dispatchUpdateData(s, moved.data, text => text)))
                throw new Error('review_update_body_readback_mismatch');
            },
            apply: () => s.run('UPDATE review_updates SET data=? WHERE id=? AND data=?', moved.data, row.id, raw),
          };
        } },
    ];
  }
  /**
   * An operation history row that repeats the headers and refs of its task_tools row (#436) becomes a pointer to it
   * (#1459) when that row still holds the same refs: historyData() then rebuilds the same snapshot from the same
   * records, so digests taken of it still match. Rows that hold their own request or result are left as they are.
   */
  private operationCopy(row: Row): Move | null {
    const raw = row.data == null ? '' : String(row.data);
    if (!raw) return null;
    const call = (JSON.parse(raw) as { data?: { operation_id?: unknown; state?: unknown; request_ref?: unknown; result_ref?: unknown } } | null)?.data;
    if (!call || typeof call.operation_id !== 'string' || typeof call.request_ref !== 'string' || row.source_ref !== 'task_tools:' + call.operation_id) return null;
    const tool = this.store.get('SELECT request_ref,result_ref FROM task_tools WHERE id=?', call.operation_id);
    const result = typeof call.result_ref === 'string';
    if (!tool || tool.request_ref !== call.request_ref || (result && tool.result_ref !== call.result_ref)) return null;
    const text = JSON.stringify({ $operation: call.operation_id, state: call.state, result });
    return { refs: [], bytes: raw.length - text.length, apply: () => this.store.run('UPDATE task_history SET data=? WHERE id=? AND data=?', text, row.id, raw) };
  }
  /** A runtime_log row is a copy of a task_logs line written before #1266: it goes while the line is still there. */
  private logCopy(row: Row): Move | null {
    const line = /^task_logs:(.+)$/.exec(String(row.source_ref ?? ''))?.[1];
    if (!line || !this.store.get('SELECT 1 FROM task_logs WHERE id=? AND task_id=?', line, row.task_id)) return null;
    return { refs: [], bytes: Number(row.data_bytes ?? 0), apply: () => this.store.run("DELETE FROM task_history WHERE id=? AND type='runtime_log'", row.id) };
  }
  /**
   * A candidate column's move: its values over 2 KiB become blobs, the row keeps the rest; a row changed meanwhile keeps
   * its own. Only a row that is its candidate's own JSON text moves: read back, it then serializes to the same text, so a
   * digest of a history row stays valid.
   */
  private candidateMove(row: Row, table: 'task_records' | 'task_history', column: 'candidate' | 'data', key: 'task_id' | 'id'): Move | null {
    const raw = row[column] == null ? '' : String(row[column]);
    if (raw.length <= inputBlobBytes) return null;
    const repository = this.repository(String(row.task_id));
    if (!repository) return null;
    const candidate = JSON.parse(raw);
    if (JSON.stringify(candidate) !== raw) return null;
    const stored = storedTaskCandidate(this.store, candidate, repository);
    if (stored === candidate) return null;
    const text = JSON.stringify(stored);
    return { refs: [], blobs: taskCandidateBlobs(stored).hashes, bytes: raw.length - text.length,
      apply: () => this.store.run(`UPDATE ${table} SET ${column}=? WHERE ${key}=? AND ${column}=?`, text, row[key], raw) };
  }
  private conversationOf(table: string, row: Row): TrajectoryScope | null {
    if (table === 'role_conversation_operations') {
      const turn = this.store.get('SELECT conversation_id,project_id FROM role_conversation_turns WHERE id=?', row.turn_id);
      return turn ? legacyConversationScope(String(turn.conversation_id), turn.project_id ?? null) : null;
    }
    return legacyConversationScope('service-' + String(row.turn_id).split(':')[0], null);
  }
}

/** The phases the migration walks, in order, with the table each walks (a phase name is its table's unless it shares one). */
export const migratedPhases: [phase: string, table: string][] = [['task_runs', 'task_runs'], ['deliveries', 'deliveries'], ['task_records_files', 'task_records'],
  ['tasks_context_files', 'tasks'], ['task_tools', 'task_tools'], ['role_conversation_operations', 'role_conversation_operations'],
  ['service_role_operations', 'service_role_operations'], ['model_requests', 'model_requests'], ['task_logs', 'task_logs'], ['tasks', 'tasks'],
  ['development_candidates', 'development_candidates'], ['task_history', 'task_history'], ['task_history_candidates', 'task_history'],
  ['task_history_copies', 'task_history'], ['task_records_bodies', 'task_records'], ['task_history_candidate_bodies', 'task_history'],
  ['tasks_input_values', 'tasks'], ['dispatch_event_payloads', 'dispatch_events'], ['task_execution_configs', 'task_execution_configs'],
  ['task_history_large_bodies', 'task_history'], ['review_update_bodies', 'review_updates']];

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
