import type { Row, Store } from './database.js';
import { payloadHeader, segment, type RecordType, type TrajectoryScope } from './trajectories.js';
import { candidateBlobKeys, historyData, inlineLogBytes, inlineSnapshotBytes, inputBlobBytes, inputBlobHashes, isBlobRef, legacySnapshot, logData, runSnapshotHeader, storedCandidate, storedInput, storedRunSnapshot, storedTaskCandidate, taskCandidateBlobs } from './payloads.js';
import { deliveryBody, deliverySummary, inlineDeliveryBytes, removeDeliveryBody, syncDeliveryBody, writeDeliveryBodyUnsynced } from './webhook-bodies.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dispatchPayloads, dispatchUpdateData, hasInlineDispatchPayload, inlineReviewUpdateBytes, storeDispatchPayloads, storeReviewUpdate } from './dispatch-payloads.js';
import { resolveExecutionConfig, storeExecutionConfig } from './execution-configs.js';
import { historyBody, historyBodyTypesSql, inlineHistoryBytes, storeHistoryBody } from './history-bodies.js';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * One row's move: the records it appended (or blobs it stored) and the update that points the row to them. A move that
 * wrote a file of its own says how to wait until it is on disk (sync) and how to read it back (verify).
 */
export interface Move { refs: string[]; blobs?: string[]; sync?: () => Promise<void>; verify?: () => void; bytes: number; apply: () => void }
/**
 * maxRows: the most rows one slice moves (default 200); a phase whose rows each free a large body keeps its transaction
 * short with fewer. select: the columns a phase reads (default every column), so a phase that only moves some rows of a
 * table can leave the bodies of the others unread.
 */
export interface Phase { name: string; table: string; maxRows?: number; select?: string; move(row: Row): Move | null }

/** A per-task file for records written before their run was known. */
export function legacyScope(repositoryId: string, taskId: string): TrajectoryScope {
  return { key: 'legacy:' + taskId, path: `${segment(repositoryId)}/${segment(taskId)}/legacy`, repository_id: repositoryId, task_id: taskId, run_id: null, conversation_id: null, turn_id: null };
}
/** A per-conversation file for conversation records written before #436. */
export function legacyConversationScope(conversationId: string, repositoryId: string | null): TrajectoryScope {
  return { key: 'legacy-conversation:' + conversationId, path: `conversations/${segment(conversationId)}/legacy`, repository_id: repositoryId, task_id: null, run_id: null,
    conversation_id: conversationId, turn_id: null };
}

export class MigrationPhases {
  private readonly repositories = new Map<string, string | null>();

  constructor(
    private readonly store: Store,
    private readonly contexts: Map<string, string>,
    private readonly append: (scope: TrajectoryScope, type: RecordType, id: string, data: unknown) => string,
  ) {}

  private repository(taskId: string): string | null {
    if (!this.repositories.has(taskId)) { if (this.repositories.size > 10_000) this.repositories.clear(); this.repositories.set(taskId, this.store.get('SELECT repository_id FROM tasks WHERE id=?', taskId)?.repository_id ?? null); }
    return this.repositories.get(taskId)!;
  }
  private taskScope(taskId: string | null): TrajectoryScope | null {
    const repository = taskId ? this.repository(taskId) : null;
    return taskId && repository ? legacyScope(repository, taskId) : null;
  }

  definitions(): Phase[] {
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
