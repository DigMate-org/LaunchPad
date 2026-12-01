import { configuredRedactor } from '../core/redaction.js';
import type { Row, Store } from './database.js';
import { parseRef, payloadHeader, TrajectoryError, type RecordType, type TrajectoryScope } from './trajectories.js';
import { currentRunTrace, traceSnapshot } from '../tasks/trace.js';
import { randomId } from '../core/security.js';

// Readers of payloads that moved to trajectory files. A row written since #436 keeps a small header in its old column
// and a ref to its record; a row not migrated yet still holds the whole payload in the old column. Every reader that
// needs the whole payload goes through these, so migrated and not yet migrated rows read the same.

export type OperationTable = 'task_tools' | 'role_conversation_operations' | 'service_role_operations';
const sealed = (table: OperationTable) => table !== 'task_tools';

/** The whole request of a recorded runner call, as the JSON text it was recorded with. */
export function operationRequestText(store: Store, table: OperationTable, row: Row): string {
  if (row.request_ref) return JSON.stringify(store.trajectories.read(row.request_ref).data);
  return sealed(table) ? JSON.stringify(store.secrets.open(row.request, 'conversation-operation:' + row.id + ':request')) : String(row.request);
}

/** The whole result of a completed runner call, or null while it has none. */
export function operationResult(store: Store, table: OperationTable, row: Row): any {
  if (row.result_ref) return store.trajectories.read(row.result_ref).data;
  if (row.result === null || row.result === undefined) return null;
  return sealed(table) ? store.secrets.open(row.result, 'conversation-operation:' + row.id + ':result') : JSON.parse(row.result);
}

/** A log record's data: the parsed JSON object when it serializes back to the same text, otherwise {$text}. */
export function logData(content: string): unknown {
  try { const value = JSON.parse(content); if (value && typeof value === 'object' && !Array.isArray(value) && !('$text' in value) && JSON.stringify(value) === content) return value; } catch {}
  return { $text: content };
}

/** The whole content of a task log, the same text it was inserted with. */
export function logContent(store: Store, row: Row): string {
  if (!row.content_ref) return String(row.content);
  const data = store.trajectories.read(row.content_ref).data;
  return data && typeof data.$text === 'string' && Object.keys(data).length === 1 ? data.$text : JSON.stringify(data);
}

/** The trace snapshot of a model request or response, as stored before #436 (traceSnapshot JSON), or null. */
export function modelSnapshot(store: Store, row: Row, part: 'request' | 'response'): string | null {
  const ref = row[part + '_ref'];
  if (!ref) return legacySnapshot(store, row, part);
  // A snapshot moved from its column by the background migration is kept as it was stored.
  const data = store.trajectories.read(ref).data;
  if (data && typeof data === 'object' && '$snapshot' in data) return JSON.stringify(data.$snapshot);
  return traceSnapshot(part === 'request' ? store.trajectories.readModelRequest(ref) : data);
}

/** A snapshot still in its column: a conversation's was sealed as {snapshot}, any other is the snapshot JSON itself. */
export function legacySnapshot(store: Store, row: Row, part: 'request' | 'response'): string | null {
  const value = row[part + '_snapshot'];
  if (value === null || value === undefined || String(value).startsWith('{')) return value ?? null;
  return String((store.secrets.open(String(value), 'conversation-model-' + part + ':' + row.id) as { snapshot: string }).snapshot);
}

/** A reader's answer for a record whose file is missing or fails verification. */
export function unreadable(error: unknown) {
  if (error instanceof TrajectoryError) return { complete: false, missing_reason: error.code, detail: error.detail };
  throw error;
}

// An operation's task_history row (one per state change of a task_tools row) used to repeat the call's request and
// result, or since #436 their headers and refs. Since #1459 it only names the call, its state then and whether it had
// a result then: {"$operation":<task_tools id>,"state":…,"result":true|false}. The request and result are read from
// the task_tools row, so they are stored once.

/** The call an operation history row names, or null for a row that holds its own snapshot. */
export function operationHistoryCall(stored: unknown): { id: string; state: unknown; result: boolean } | null {
  const value = stored as { $operation?: unknown; state?: unknown; result?: unknown } | null;
  return value && typeof value === 'object' && typeof value.$operation === 'string' ? { id: value.$operation, state: value.state, result: value.result === true } : null;
}

const refBytes = (ref: unknown) => typeof ref === 'string' ? Number(ref.split(':')[2] ?? 0) : 0;

/**
 * The snapshot an operation history row stands for, as the trigger used to write it: the task_tools row's request, and
 * its result if the call had one at that state. A call recorded with trajectory refs reads like a #436 row did; one
 * recorded inline is masked with the registered credentials, as the trigger masked its copy.
 */
function operationSnapshot(store: Store, call: { id: string; state: unknown; result: boolean }): string {
  const row = store.get('SELECT id,request,result,request_ref,result_ref FROM task_tools WHERE id=?', call.id);
  if (!row) throw new TrajectoryError('trajectory_missing', 'task_tools:' + call.id);
  if (typeof row.request_ref === 'string') {
    const result = call.result && typeof row.result_ref === 'string' ? JSON.stringify(store.trajectories.read(row.result_ref).data) : null;
    return traceSnapshot({ operation_id: call.id, state: call.state, request: JSON.stringify(store.trajectories.read(row.request_ref).data), result });
  }
  const value = { operation_id: call.id, state: call.state, request: row.request ?? null, result: call.result ? row.result ?? null : null };
  return traceSnapshot(configuredRedactor(store).clean(value));
}

/**
 * A task_history row's data. The snapshot an operation or a large log left there since #436 holds small fields and
 * refs; it is rebuilt from the trajectory file exactly as the full snapshot was stored before. An operation row since
 * #1459 is rebuilt from its task_tools row.
 */
export function historyData(store: Store, row: Row): string {
  // A submitted candidate keeps its file lists as blobs (#1403); it is read back whole, exactly as it was stored before.
  if (row.type === 'candidate') {
    let stored: any; try { stored = JSON.parse(row.data); } catch { return row.data; }
    const resolved = resolvedTaskCandidate(store, stored);
    return resolved === stored ? row.data : JSON.stringify(resolved);
  }
  if (row.type !== 'operation' && row.type !== 'runtime_log') return row.data;
  const stored = JSON.parse(row.data), data = stored?.data;
  const call = row.type === 'operation' ? operationHistoryCall(stored) : null;
  if (call) return operationSnapshot(store, call);
  // A snapshot the background migration moved to a file as it was.
  if (typeof stored?.$trajectory === 'string') return JSON.stringify(store.trajectories.read(stored.$trajectory).data);
  if (row.type === 'operation' && typeof data?.request_ref === 'string') {
    const request = JSON.stringify(store.trajectories.read(data.request_ref).data);
    const result = typeof data.result_ref === 'string' ? JSON.stringify(store.trajectories.read(data.result_ref).data) : null;
    return traceSnapshot({ operation_id: data.operation_id, state: data.state, request, result });
  }
  if (row.type === 'runtime_log' && typeof data?.content_ref === 'string') return traceSnapshot(JSON.parse(logContent(store, { content_ref: data.content_ref })));
  return row.data;
}

/**
 * The size of the body a history snapshot refers to (characters when recorded, else record bytes), or null for one that
 * holds its own data. An operation row since #1459 counts its task_tools row's request and result.
 */
export function historyRefBytes(store: Store, row: Row): number | null {
  if (row.type === 'candidate') {
    let stored: any; try { stored = JSON.parse(row.data); } catch { return null; }
    const refs = taskCandidateBlobs(stored);
    return refs.hashes.length ? String(row.data).length + refs.bytes : null;
  }
  if (row.type !== 'operation' && row.type !== 'runtime_log') return null;
  let stored: any; try { stored = JSON.parse(row.data); } catch { return null; }
  const call = row.type === 'operation' ? operationHistoryCall(stored) : null;
  if (call) {
    const tool = store.get('SELECT length(request) AS request_chars,length(result) AS result_chars,request_ref,result_ref FROM task_tools WHERE id=?', call.id);
    if (!tool) return 0;
    const request = typeof tool.request_ref === 'string' ? refBytes(tool.request_ref) : Number(tool.request_chars ?? 0);
    const result = !call.result ? 0 : typeof tool.result_ref === 'string' ? refBytes(tool.result_ref) : Number(tool.result_chars ?? 0);
    return request + result;
  }
  if (typeof stored?.$trajectory === 'string' && Number.isSafeInteger(stored.characters)) return stored.characters;
  const data = stored?.data, refs = [stored?.$trajectory, data?.request_ref, data?.result_ref, data?.content_ref].filter((ref): ref is string => typeof ref === 'string');
  return refs.length ? refs.reduce((sum, ref) => sum + refBytes(ref), 0) : null;
}

/** Logs larger than this go to the run's trajectory file; the row keeps their small fields. */
export const inlineLogBytes = 2048;

// A run's context and configuration snapshots (#1403). One larger than inlineSnapshotBytes is a record of a trajectory
// file; its task_runs column keeps the snapshot's header fields and the record's ref in $trajectory. Smaller ones, and
// those written before #1403 that the background migration has not reached yet, stay whole in the column.
export const inlineSnapshotBytes = 2048;
const snapshotHeaderKeys = ['schema_version', 'sha256', 'original_bytes', 'content_bytes', 'complete', 'missing_reason'];
export interface RunSnapshotHeader { $trajectory: string; sha256?: string; original_bytes?: number }

/** The header a moved snapshot left in its column, or null for a column that holds its snapshot. */
export function runSnapshotHeader(stored: unknown): RunSnapshotHeader | null {
  // A snapshot written whole starts with its own fields ({"schema_version":…); checking the prefix avoids parsing one.
  if (typeof stored !== 'string' || !stored.startsWith('{"$trajectory":')) return null;
  try { const header = JSON.parse(stored); return typeof header?.$trajectory === 'string' ? header : null; } catch { return null; }
}

/** A task_runs snapshot column's snapshot, the same text traceSnapshot produced when the run started. */
export function runSnapshot(store: Store, stored: string): string {
  const header = runSnapshotHeader(stored);
  return header ? JSON.stringify(store.trajectories.read(header.$trajectory).data) : stored;
}

/**
 * The text a task_runs snapshot column is stored as. text is a snapshot as traceSnapshot wrote it (JSON that serializes
 * back to the same text). A large one is appended to scope's file as an event record, unless `same` — the column of an
 * earlier run of the task — refers to a record of an identical snapshot (same sha256 and size) that has not expired:
 * a run started on unchanged context then shares that record instead of writing it again. append writes the record;
 * the background migration passes its own, which keeps the number of files it holds open bounded.
 */
export function storedRunSnapshot(store: Store, scope: TrajectoryScope | null, id: string, text: string, same?: unknown,
  append: (scope: TrajectoryScope, type: RecordType, id: string, data: unknown) => string = (...args) => store.trajectories.append(...args)): string {
  if (!scope || Buffer.byteLength(text) <= inlineSnapshotBytes) return text;
  const snapshot = JSON.parse(text), earlier = runSnapshotHeader(same);
  let reuse = !!earlier && typeof snapshot?.sha256 === 'string' && earlier.sha256 === snapshot.sha256 && earlier.original_bytes === snapshot.original_bytes;
  try { reuse &&= !!store.get('SELECT 1 FROM trajectory_files WHERE id=? AND expired_at IS NULL', parseRef(earlier!.$trajectory).file); } catch { reuse = false; }
  const header: Record<string, unknown> = { $trajectory: reuse ? earlier!.$trajectory : append(scope, 'event', id, snapshot) };
  if (snapshot && typeof snapshot === 'object') for (const key of snapshotHeaderKeys) if (key in snapshot) header[key] = snapshot[key];
  return JSON.stringify(header);
}

/**
 * Inserts a task log. A large log of a task inside a run goes to the run's trajectory file: the row keeps its small
 * fields (type, phase, code, a clipped detail…) for queries and a ref for the whole text. Callers mask registered credentials before serializing the log.
 */
export function insertTaskLog(store: Store, task: Row, content: string, createdAt = new Date().toISOString(), id = randomId()): string {
  content = configuredRedactor(store).text(content);
  const { runId, role } = currentRunTrace(task);
  const scopedTask = runId && runId !== task.trace_run_id ? { ...task, trace_run_id: runId } : task;
  const scope = Buffer.byteLength(content) > inlineLogBytes ? store.trajectories.scopeOf(scopedTask) : null, data = scope ? logData(content) : null;
  if (scope && data && !('$text' in (data as object))) {
    const ref = store.trajectories.append(scope, 'log', id, data);
    store.run('INSERT INTO task_logs(id,task_id,content,created_at,content_ref,run_id,role) VALUES(?,?,?,?,?,?,?)', id, task.id, JSON.stringify(payloadHeader(data, ['detail'])), createdAt, ref, runId, role);
  } else store.run('INSERT INTO task_logs(id,task_id,content,created_at,run_id,role) VALUES(?,?,?,?,?,?)', id, task.id, content, createdAt, runId, role);
  return id;
}

/** Task input keys whose large values (a pull request's changed files, the repository's file list) are stored as blobs. */
export const inputBlobKeys = ['files', 'snapshot_files', 'skipped_files'] as const;
/** Development candidate keys whose large file arrays are stored as content-addressed blobs outside SQLite (#1304). */
export const candidateBlobKeys = ['files', 'snapshot_files', 'skipped_files'] as const;
/** Values whose JSON is larger than this become blobs. */
export const inputBlobBytes = 2048;

const candidateBlobRefs = new WeakMap<object, Map<string, { value: unknown; ref: { $blob: string; bytes: number } }>>();

/** Task input keys whose large object values (the context files a task is given, by name) are stored as blobs (#1403). */
export const inputBlobObjectKeys = ['context_files'] as const;

/** A value that a stored row holds as a blob reference. */
export const isBlobRef = (value: unknown): value is { $blob: string; bytes: number } =>
  !!value && typeof value === 'object' && !Array.isArray(value) && typeof (value as { $blob?: unknown }).$blob === 'string';

/**
 * The JSON text a task's input is stored as: its large file lists and context files replaced by blob references.
 * Readers of those keys resolve them with blobValue; every other key, and code that copies the input forward, sees the
 * input as before. A value that already is a reference is kept as it is.
 */
export function storedInput(store: Store, input: Record<string, any>, repositoryId: string): string {
  const stored = { ...input };
  for (const key of inputBlobKeys) {
    const value = stored[key];
    if (Array.isArray(value) && JSON.stringify(value).length > inputBlobBytes) stored[key] = store.trajectories.putBlob(value, repositoryId);
  }
  for (const key of inputBlobObjectKeys) {
    const value = stored[key];
    if (value && typeof value === 'object' && !Array.isArray(value) && !isBlobRef(value) && JSON.stringify(value).length > inputBlobBytes)
      stored[key] = store.trajectories.putBlob(value, repositoryId);
  }
  return JSON.stringify(stored);
}

/** The blobs a stored task input refers to, for the background migration to read back. */
export const inputBlobHashes = (text: string): string[] => {
  const stored = JSON.parse(text);
  return [...inputBlobKeys, ...inputBlobObjectKeys].map(key => stored?.[key]).filter(isBlobRef).map(ref => ref.$blob);
};

// A task_records candidate (#1403): the file lists of its code and files artifacts (artifacts[].content.files,
// snapshot_files, skipped_files; about 1.1 MB per candidate in production) are stored as content-addressed blobs, and
// every other field stays in the row, so readers of kind, reference, version, the shas or source_workspace_id read the
// row as before. The task_history copy of a submitted candidate is stored the same way. Readers that need the files
// themselves call resolvedTaskCandidate; the candidate id hashes the full artifacts and does not change.
const fileArtifact = (artifact: any) => (artifact?.kind === 'code' || artifact?.kind === 'files') && artifact.content && typeof artifact.content === 'object' && !Array.isArray(artifact.content);

/** A candidate with its large artifact file lists replaced by blob references; the same object when nothing is moved. */
export function storedTaskCandidate<T>(store: Store, candidate: T, repositoryId: string): T {
  const artifacts = (candidate as any)?.artifacts;
  if (!Array.isArray(artifacts)) return candidate;
  let moved = false;
  const next = artifacts.map((artifact: any) => {
    if (!fileArtifact(artifact)) return artifact;
    let content: any = null;
    for (const key of candidateBlobKeys) {
      const value = artifact.content[key];
      if (Array.isArray(value) && JSON.stringify(value).length > inputBlobBytes) (content ??= { ...artifact.content })[key] = store.trajectories.putBlob(value, repositoryId);
    }
    if (!content) return artifact;
    moved = true;
    return { ...artifact, content };
  });
  return moved ? { ...(candidate as any), artifacts: next } : candidate;
}

/** A candidate with every file list it keeps as a blob read back, in place, so it reads (and hashes) like the original. */
export function resolvedTaskCandidate<T>(store: Store, candidate: T): T {
  const artifacts = (candidate as any)?.artifacts;
  if (!Array.isArray(artifacts) || !artifacts.some((artifact: any) => fileArtifact(artifact) && candidateBlobKeys.some(key => isBlobRef(artifact.content[key])))) return candidate;
  return { ...(candidate as any), artifacts: artifacts.map((artifact: any) => {
    if (!fileArtifact(artifact) || !candidateBlobKeys.some(key => isBlobRef(artifact.content[key]))) return artifact;
    const content = { ...artifact.content };
    for (const key of candidateBlobKeys) if (isBlobRef(content[key])) content[key] = blobValue(store, content[key]);
    return { ...artifact, content };
  }) };
}

/** The blobs a stored candidate refers to, and their total size. */
export function taskCandidateBlobs(candidate: any): { hashes: string[]; bytes: number } {
  const refs = (Array.isArray(candidate?.artifacts) ? candidate.artifacts : []).filter(fileArtifact)
    .flatMap((artifact: any) => candidateBlobKeys.map(key => artifact.content[key]).filter(isBlobRef));
  return { hashes: refs.map((ref: { $blob: string }) => ref.$blob), bytes: refs.reduce((sum: number, ref: { bytes: number }) => sum + Number(ref.bytes || 0), 0) };
}

/** A task input value that may be a blob reference. */
export function blobValue<T = any>(store: Store, value: T | { $blob: string }): T {
  return value && typeof value === 'object' && typeof (value as { $blob?: unknown }).$blob === 'string' ? store.trajectories.getBlob((value as { $blob: string }).$blob) as T : value as T;
}

/**
 * The JSON text a development_candidates row is stored as: large file/snapshot lists become content-addressed blobs so
 * hot metadata reads (`base_sha`, `tree_sha`, `branch`, `published`, `remote_sha`) never parse multi-megabyte SQLite rows.
 */
export function storedCandidate(store: Store, candidate: Record<string, any>, repositoryId: string): string {
  const stored = { ...candidate };
  const cached = candidateBlobRefs.get(candidate);
  for (const key of candidateBlobKeys) {
    const value = stored[key];
    if (!Array.isArray(value)) continue;
    const hit = cached?.get(key);
    if (hit && hit.value === value) { stored[key] = hit.ref; continue; }
    if (JSON.stringify(value).length > inputBlobBytes) {
      const ref = store.trajectories.putBlob(value, repositoryId);
      stored[key] = ref;
      let map = candidateBlobRefs.get(candidate);
      if (!map) { map = new Map(); candidateBlobRefs.set(candidate, map); }
      map.set(key, { value, ref });
    }
  }
  return JSON.stringify(stored);
}

/** Persists a development candidate with its large file arrays externalized to the blob store. */
export function saveDevelopmentCandidate(store: Store, taskId: string, candidate: Record<string, any>, repositoryId?: string): void {
  const repoId = repositoryId || String(store.get('SELECT repository_id FROM tasks WHERE id=?', taskId)?.repository_id ?? '');
  const text = repoId ? storedCandidate(store, candidate, repoId) : JSON.stringify(candidate);
  store.run('INSERT INTO development_candidates VALUES(?,?) ON CONFLICT(task_id) DO UPDATE SET data=excluded.data', taskId, text);
}

/** Reads a development candidate and expands any externalized blob arrays, caching their refs for fast metadata saves. */
export function loadDevelopmentCandidate(store: Store, taskId: string): any {
  const row = store.get('SELECT data FROM development_candidates WHERE task_id=?', taskId);
  if (!row?.data) return null;
  const candidate = JSON.parse(String(row.data));
  if (!candidate || typeof candidate !== 'object') return candidate;
  const refs = new Map<string, { value: unknown; ref: { $blob: string; bytes: number } }>();
  for (const key of candidateBlobKeys) {
    const raw = candidate[key];
    if (raw && typeof raw === 'object' && typeof raw.$blob === 'string') {
      const resolved = blobValue(store, raw);
      candidate[key] = resolved;
      refs.set(key, { value: resolved, ref: raw });
    }
  }
  if (refs.size) candidateBlobRefs.set(candidate, refs);
  return candidate;
}

/**
 * Reads only the lightweight metadata of a development candidate without loading externalized blobs.
 * Strips raw `{ $blob }` placeholders from file-array keys so metadata-only callers can never treat a blob ref as an array.
 */
export function loadDevelopmentCandidateMeta(store: Store, taskId: string): any {
  const row = store.get('SELECT data FROM development_candidates WHERE task_id=?', taskId);
  if (!row?.data) return null;
  const candidate = JSON.parse(String(row.data));
  if (!candidate || typeof candidate !== 'object') return candidate;
  for (const key of candidateBlobKeys) {
    const raw = candidate[key];
    if (raw && typeof raw === 'object' && typeof raw.$blob === 'string') delete candidate[key];
  }
  return candidate;
}

/** Drops inline base64 file bodies from a confirmed-published candidate while keeping its path/sha/mode manifest. */
export function stripPublishedCandidateBodies(store: Store, taskId: string, candidate: Record<string, any>, repositoryId?: string): void {
  if (!Array.isArray(candidate?.files) || !candidate.files.some((f: any) => typeof f?.base64 === 'string')) return;
  const slim = { ...candidate, files: candidate.files.map(({ base64: _b, ...rest }: any) => rest) };
  saveDevelopmentCandidate(store, taskId, slim, repositoryId);
}
