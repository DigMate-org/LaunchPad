import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Store } from '../../../../dist/storage/database.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { operationId, Redactor } from '../../../../dist/agent/common.js';
import { PayloadMigration, migrationKey } from '../../../../dist/storage/migration.js';
import { payloadHeader, runScope, TrajectoryError } from '../../../../dist/storage/trajectories.js';
import { deliveryBody } from '../../../../dist/storage/webhook-bodies.js';
import { historyData, resolvedTaskCandidate } from '../../../../dist/storage/payloads.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { deliveryResult } from '../../../../dist/review/delivery.js';
import { blobValue, logContent, modelSnapshot, operationRequestText, operationResult } from '../../../../dist/storage/payloads.js';
import { beginRun, taskTrace, traceSnapshot, traceSource } from '../../../../dist/tasks/trace.js';
import { createHash } from 'node:crypto';
import { withLegacyOperationHistory } from '../../../fixtures/legacy-operation-history.mjs';
import { dispatchUpdateData, insertReviewUpdate } from '../../../../dist/storage/dispatch-payloads.js';
import { historyBodyCharactersSql, historyBodyTypes } from '../../../../dist/storage/history-bodies.js';
import { previousVerificationEvidence } from '../../../../dist/tasks/evidence.js';
import { createMutationTracker, createProjectConsolidationExecutor } from '../../../../dist/memory/consolidation-tools.js';

const key = Buffer.alloc(32, 9);
function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'trajectory-migration-')), path = join(directory, 'control.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return path;
}
const open = (t, path) => { const store = new Store(path, key); t.after(() => { try { store.close(); } catch {} }); return store; };

// Rows as a deployment before #436 wrote them: whole payloads in the rows, copied into task_history by the triggers,
// conversation payloads sealed.
const legacy = (store, options) => withLegacyOperationHistory(store, () => legacyRows(store, options));
function legacyRows(store, { tasks = 3, operations = 4, size = 3000, runs = true } = {}) {
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  store.run("INSERT INTO repositories VALUES('101','fixture/project','10','a')");
  store.run("INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','101','http://model','fixture',NULL,'now')");
  const ids = [];
  for (let t = 0; t < tasks; t++) {
    const task = 'task-' + t;
    const input = { request: 'r ' + t, snapshot_files: Array.from({ length: 100 }, (_, i) => ({ path: `f${t}-${i}.ts`, sha: String(i).padStart(40, '0'), mode: '100644' })), files: [] };
    store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt,generation,workspace_id) VALUES(?,'101','task.request','running','Fixture',?,1,1,'w')", task, JSON.stringify(input));
    for (let o = 0; o < operations; o++) {
      const id = `${task}-op-${o}`, request = { operation_id: id, generation: 1, request: { type: 'workspace_command', command: 'npm test ' + o, workspace_id: 'w' } };
      store.run("INSERT INTO task_tools(id,task_id,request,result,state) VALUES(?,?,?,NULL,'pending')", id, task, JSON.stringify(request));
      if (o < operations - 1) store.run("UPDATE task_tools SET state='completed',result=? WHERE id=?", JSON.stringify({ exit_code: o, output: `out ${id} `.repeat(size / 10), tree_sha: 'b'.repeat(40) }), id);
      ids.push(id);
    }
    store.run("INSERT INTO task_logs(id,task_id,content,created_at) VALUES(?,?,?,'now')", task + '-log', task, JSON.stringify({ type: 'tool', name: 'run_command', detail: 'why', output: 'L'.repeat(size) }));
    // Pre-#1266 historical runtime_log row in task_history: must still migrate cleanly and read identically.
    store.run("INSERT INTO task_history(task_id,type,data,created_at,source_ref) VALUES(?,'runtime_log',trace_snapshot(?),'now',?)", task, JSON.stringify({ type: 'tool', name: 'run_command', detail: 'why', output: 'L'.repeat(size) }), 'task_logs:' + task + '-log');
    store.run("INSERT INTO task_logs(id,task_id,content,created_at) VALUES(?,?,?,'now')", task + '-small', task, JSON.stringify({ type: 'phase', phase: 'prepare' }));
    // Runs as written before #1403: whole snapshots in the row. Two runs start on the same context; a small configuration
    // stays; a snapshot that is not the canonical JSON text of its value stays as well.
    const context = traceSnapshot({ input, recovery: null }), run = (id, contextSnapshot, configSnapshot) => runs && store.run(
      "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,context_snapshot,config_snapshot) VALUES(?,?,'execution',1,1,'now','succeeded',?,?)", id, task, contextSnapshot, configSnapshot);
    run(task + '-run-0', context, traceSnapshot({ prompt: 'first '.repeat(size / 6) }));
    run(task + '-run-1', context, traceSnapshot({ prompt: 'small' }));
    run(task + '-run-2', JSON.stringify(JSON.parse(context), null, 1), traceSnapshot({ prompt: 'third '.repeat(size / 6) }));
    store.run(`INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,state,request_snapshot,response_snapshot)
      VALUES(?,?,'101','r','m','fixture','now','now','received',?,?)`, task + '-mr', task,
      JSON.stringify({ schema_version: 1, sha256: 'x', original_bytes: 10, complete: true, data: { messages: [{ role: 'user', content: 'Q'.repeat(size) }] } }),
      JSON.stringify({ schema_version: 1, sha256: 'y', original_bytes: 10, complete: true, data: { choices: [{ message: { content: 'answer ' + task } }] } }));
  }
  // A call Workspace.call recorded for task-0 under the key 'replay'.
  const replay = operationId('task-0:1:replay');
  store.run("INSERT INTO task_tools(id,task_id,request,result,state) VALUES(?,'task-0',?,?,'completed')", replay,
    JSON.stringify({ operation_id: replay, generation: 1, request: { type: 'workspace_read', path: 'a.txt', workspace_id: 'w' } }), JSON.stringify({ content: 'recorded '.repeat(500) }));
  // A conversation turn's sealed operation and model snapshots.
  store.run("INSERT INTO role_conversations(id,project_id,created_at) VALUES('conv','101',0)");
  store.run("INSERT INTO role_conversation_turns(id,conversation_id,source_message,project_id,role_id,fence,snapshot_id,state,created_at,updated_at) VALUES('turn','conv','s','101','reviewer','f','snap','completed',0,0)");
  store.run("INSERT INTO role_conversation_operations(id,turn_id,request,result,state) VALUES('conv-op','turn',?,?,'completed')",
    store.secrets.seal({ operation_id: 'conv-op', request: { type: 'workspace_read', path: 'secret-note.txt' } }, 'conversation-operation:conv-op:request'),
    store.secrets.seal({ content: 'private conversation file' }, 'conversation-operation:conv-op:result'));
  store.run(`INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,state,conversation_id,request_snapshot,response_snapshot)
    VALUES('conv-mr',NULL,'101','r','m','fixture','now','now','received','conv',?,?)`,
    store.secrets.seal({ snapshot: JSON.stringify({ schema_version: 1, complete: true, data: { messages: [{ content: 'conversation question' }] } }) }, 'conversation-model-request:conv-mr'),
    store.secrets.seal({ snapshot: JSON.stringify({ schema_version: 1, complete: true, data: { content: 'conversation answer' } }) }, 'conversation-model-response:conv-mr'));
  return ids;
}

// Everything a reader can see of those rows.
function view(store) {
  const tasks = store.all('SELECT id FROM tasks ORDER BY id').map(row => row.id), out = {};
  for (const task of tasks) {
    const url = type => new URL(`http://local/api/tasks/${task}/events?include_data=1&limit=100&type=${type}`);
    out[task] = {
      // A log line reads the same once its runtime_log copy is gone (#1459), only no longer through that copy's event.
      sources: Object.fromEntries([...store.all('SELECT id FROM task_tools WHERE task_id=?', task).map(r => 'task_tools:' + r.id), ...store.all('SELECT id FROM task_logs WHERE task_id=?', task).map(r => 'task_logs:' + r.id),
        `model_requests:${task}-mr:request`, `model_requests:${task}-mr:response`].map(source => [source, traceSource(store, task, source)])
        .map(([source, value]) => [source, source.startsWith('task_logs:') ? { ...value, source_event_id: undefined } : value])),
      history: store.all("SELECT id FROM task_history WHERE task_id=? AND type='operation' ORDER BY id", task).map(r => traceSource(store, task, 'task_history:' + r.id)),
      runs: store.all('SELECT id FROM task_runs WHERE task_id=? ORDER BY id', task).flatMap(r => ['context', 'config'].map(part => traceSource(store, task, `task_runs:${r.id}:${part}`))),
      events: taskTrace(store, task, url('operation'), 'events').events.map(({ data, body_chars, source_ref }) => ({ data, body_chars, source_ref })),
      results: store.all('SELECT * FROM task_tools WHERE task_id=? ORDER BY id', task).map(row => [operationRequestText(store, 'task_tools', row), operationResult(store, 'task_tools', row)]),
      logs: store.all('SELECT * FROM task_logs WHERE task_id=? ORDER BY id', task).map(row => logContent(store, row)),
      input: Object.fromEntries(Object.entries(JSON.parse(store.get('SELECT input FROM tasks WHERE id=?', task).input)).map(([key, value]) => [key, blobValue(store, value)])),
    };
  }
  const conversation = store.get("SELECT * FROM role_conversation_operations WHERE id='conv-op'"), model = store.get("SELECT * FROM model_requests WHERE id='conv-mr'");
  out.conversation = [operationRequestText(store, 'role_conversation_operations', conversation), operationResult(store, 'role_conversation_operations', conversation),
    modelSnapshot(store, model, 'request'), modelSnapshot(store, model, 'response')];
  return out;
}
const finished = store => { const row = store.get('SELECT value FROM settings WHERE key=?', migrationKey); return row ? JSON.parse(row.value) : null; };
async function migrate(store, options = {}, extraPhases = []) {
  const migration = new PayloadMigration(store, { idleMs: 60_000, pauseMs: 1, ...options });
  migration.start();
  for (let i = 0; i < 2000; i++) {
    const state = store.get('SELECT value FROM settings WHERE key=?', migrationKey);
    if (state && ['task_tools', 'role_conversation_operations', 'model_requests', 'task_logs', 'task_history', 'task_history_candidates', 'task_history_copies', 'task_records_bodies', 'task_history_candidate_bodies', 'tasks', ...extraPhases].every(name => JSON.parse(state.value).phases[name]?.finished_at)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await migration.stop();
  return migration;
}

test('large history and review bodies keep the same SQL metadata and read back byte-for-byte after migration', async t => {
  const store = open(t, database(t));
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','now')");
  store.run("INSERT INTO repositories VALUES('101','fixture/project','10','a')");
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('body','101','task.request','running','Fixture','{}')");
  const records = new TaskRecords(store);
  records.history('body', 'acceptance_started', { evaluation_id: 'eval', candidate_id: 'candidate', revision: 2 });
  const run = beginRun(store, { id: 'body' }, 'verification', {});
  const large = '正文 😀 '.repeat(800);
  const candidate = { id: 'candidate', revision: 2, evidence: [] };
  const payloads = {
    candidate: { ...candidate, summary: large },
    role_input: { input: large, revision: 2 },
    tool_observation: { name: 'read_file', call_id: 'call', observation: { data: { error: 'denied', content: large } } },
    acceptance_evidence: { name: 'read_file', evaluation_id: 'eval', result: { content: large } },
    role_run_event: { type: 'message', data: { text: large } },
    artifact_content: { complete: true, data: { encoding: 'utf8', content: large, path: 'a.txt' } },
  };
  const legacyIds = historyBodyTypes.map(type => Number(store.run(
    "INSERT INTO task_history(task_id,type,data,created_at,run_id) VALUES('body',?,?,'now',?)",
    type, JSON.stringify(payloads[type], null, 1), run.id,
  ).lastInsertRowid));
  assert.equal(store.get('SELECT candidate_id FROM task_runs WHERE id=?', run.id).candidate_id, candidate.id);
  for (const type of historyBodyTypes) {
    records.history('body', type, payloads[type], run.id);
    const row = store.get('SELECT type,data FROM task_history WHERE task_id=? AND type=? ORDER BY id DESC LIMIT 1', 'body', type);
    assert.match(JSON.parse(row.data).$historyBody, /^[a-f0-9]{64}$/);
    assert.ok(row.data.length < 512);
    assert.deepEqual(JSON.parse(historyData(store, row)), payloads[type]);
  }

  const review = { reason: 'issue_edited', object: { number: 12, body: large }, at: 'now' };
  store.run("INSERT INTO review_updates(task_id,event_key,data) VALUES('body','legacy',?)", JSON.stringify(review, null, 1));
  const inserted = insertReviewUpdate(store, 'body', '101', 'new', review);
  const reviewRow = store.get('SELECT data FROM review_updates WHERE id=?', inserted.lastInsertRowid);
  assert.match(JSON.parse(reviewRow.data).$reviewBody, /^[a-f0-9]{64}$/);
  assert.deepEqual(dispatchUpdateData(store, reviewRow.data), review);

  const metadata = () => ({
    history: store.all(
      "SELECT id,type,run_id,created_at,actor,source_ref,caused_by," +
      "task_history_field(data,'id') AS candidate,task_history_field(data,'revision') AS revision," +
      "task_history_field(data,'name') AS name,task_history_field(data,'call_id') AS call_id," +
      "task_history_field(data,'evaluation_id') AS evaluation_id," + historyBodyCharactersSql +
      " AS characters FROM task_history WHERE task_id=? AND run_id=? ORDER BY id", 'body', run.id,
    ),
    updates: store.all('SELECT id,event_key FROM review_updates WHERE task_id=? AND id>? ORDER BY id', 'body', 0),
  });
  const history = () => legacyIds.map(id => historyData(store, store.get('SELECT type,data FROM task_history WHERE id=?', id)));
  const updates = () => store.all('SELECT data FROM review_updates WHERE task_id=? ORDER BY id', 'body').map(row => dispatchUpdateData(store, row.data));
  const evidence = () => previousVerificationEvidence(store, 'body', candidate);
  const trace = () => taskTrace(store, 'body', new URL('http://local/?run_id=' + run.id), 'events');
  const execute = createProjectConsolidationExecutor({
    store, repositoryId: '101', runId: 'fixture', guard: async () => {}, mutations: createMutationTracker(),
  });
  const consolidation = () => execute('list_task_records', { task_id: 'body' });
  const record = () => execute('read_task_record', { task_id: 'body', ref: 'task_history:' + legacyIds[0] });
  const snapshot = async () => [metadata(), history(), updates(), evidence(), trace(), await consolidation(), await record()];
  const before = await snapshot();
  assert.equal(before[3].length, 2, 'the evidence join accepts inline and compact rows');
  const listedLarge = before[5].events.filter(event => historyBodyTypes.includes(event.type));
  assert.equal(listedLarge.length, 12);
  for (const event of listedLarge) {
    assert.equal(event.ref, 'task_history:' + event.id);
    assert.equal(event.preview, '');
    assert.equal(event.body_omitted, true);
    assert.ok(event.body_chars > 2048);
  }
  const listedSmall = before[5].events.find(event => event.type === 'acceptance_started');
  assert.match(listedSmall.preview, /"evaluation_id":"eval"/);
  assert.equal(listedSmall.body_omitted, undefined);
  assert.match(before[6].text, /正文 😀/);
  assert.equal(before[6].next_offset, null);
  const phases = ['task_history_large_bodies', 'review_update_bodies'];
  await migrate(store, {}, phases);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(phases.map(name => finished(store).phases[name].migrated), [6, 1]);
  assert.deepEqual(phases.map(name => finished(store).phases[name].failed), [0, 0]);
  for (const id of legacyIds) assert.ok(store.get('SELECT length(data) AS n FROM task_history WHERE id=?', id).n < 512);
  await migrate(store, {}, phases);
  assert.deepEqual(phases.map(name => finished(store).phases[name].migrated), [6, 1]);
});

test('migrated rows read the same as before; their payloads leave the rows', async t => {
  const store = open(t, database(t)); legacy(store);
  const before = view(store);
  assert.equal(store.get("SELECT count(*) n FROM task_history WHERE type='runtime_log'").n, 3);
  const migration = await migrate(store);
  assert.deepEqual(view(store), before);
  assert.equal(store.get("SELECT count(*) n FROM task_history WHERE type='runtime_log'").n, 0, 'the copies of task_logs lines are gone');
  // The payload columns hold headers and refs only.
  for (const row of store.all("SELECT * FROM task_tools WHERE state='completed' AND id LIKE '%-op-%'")) {
    assert.ok(row.request_ref && row.result_ref && row.request_sha256); assert.ok(row.result.length < 200); assert.equal(JSON.parse(row.result).tree_sha, 'b'.repeat(40));
  }
  assert.equal(store.get("SELECT count(*) n FROM task_tools WHERE state='pending' AND request_ref IS NULL").n, 3, 'pending calls stay until they finish');
  assert.equal(store.get('SELECT count(*) n FROM model_requests WHERE request_snapshot IS NOT NULL OR response_snapshot IS NOT NULL').n, 0);
  assert.equal(store.get("SELECT count(*) n FROM task_logs WHERE content_ref IS NULL AND length(content)>2048").n, 0);
  assert.equal(store.get("SELECT count(*) n FROM task_history WHERE type IN ('operation','runtime_log') AND length(data)>2048").n, 0);
  assert.ok(store.all('SELECT input FROM tasks').every(row => JSON.parse(row.input).snapshot_files.$blob && row.input.length < 300));
  // Run snapshots: the large ones hold a header and a ref; runs of a task on the same context share one record.
  const runs = Object.fromEntries(store.all('SELECT id,context_snapshot,config_snapshot FROM task_runs').map(row => [row.id, row]));
  assert.equal(JSON.parse(runs['task-0-run-0'].context_snapshot).$trajectory, JSON.parse(runs['task-0-run-1'].context_snapshot).$trajectory);
  assert.ok(JSON.parse(runs['task-0-run-0'].config_snapshot).$trajectory && JSON.parse(runs['task-0-run-2'].config_snapshot).$trajectory);
  assert.ok(runs['task-0-run-1'].config_snapshot.startsWith('{"schema_version":1') && runs['task-0-run-2'].context_snapshot.startsWith('{\n'));
  assert.equal(store.get("SELECT count(*) n FROM task_runs WHERE length(context_snapshot)>400 OR length(config_snapshot)>400").n, 3, 'only the non-canonical contexts stay');
  const conversation = store.get("SELECT * FROM role_conversation_operations WHERE id='conv-op'");
  assert.equal(conversation.request, '{}'); assert.equal(conversation.result, null);
  assert.equal(store.get("SELECT conversation_id FROM trajectory_files WHERE id=?", conversation.request_ref.split(':')[0]).conversation_id, 'conv');
  // Migrated files are closed with their counts; progress is in settings.
  assert.equal(store.get('SELECT count(*) n FROM trajectory_files WHERE closed_at IS NULL').n, 0);
  const state = finished(store);
  assert.equal(state.phases.task_tools.migrated, 10); assert.equal(state.phases.task_tools.failed, 0);
  assert.equal(migration.state().remaining.task_tools, 0);
  assert.equal(state.phases.task_runs.migrated, 9); assert.equal(state.phases.task_runs.failed, 0); assert.equal(migration.state().remaining.task_runs, 0);
  // A call repeated after the migration returns its recorded result from the file without running again.
  const calls = [], manager = { async call() { calls.push(1); return { ok: true, result: {} }; } };
  const workspace = new Workspace(store, manager, { id: 'task-0', repository_id: '101', attempt: 1, generation: 1, workspace_id: 'w' }, new Redactor(), async () => {}, () => {});
  assert.equal((await workspace.call('replay', { type: 'workspace_read', path: 'a.txt' })).content, 'recorded '.repeat(500));
  assert.equal(calls.length, 0);
  await assert.rejects(workspace.call('replay', { type: 'workspace_read', path: 'b.txt' }), error => error.code === 'tool_operation_conflict' && /path/.test(error.detail));
});

test('the migration resumes from its cursor after a restart and never moves a row twice', async t => {
  const path = database(t);
  let store = open(t, path); legacy(store, { tasks: 6, operations: 6 });
  const before = view(store);
  // Stop after the first slice of task_tools.
  const first = new PayloadMigration(store, { readMs: 0, pauseMs: 1, idleMs: 60_000 });
  first.start();
  for (let i = 0; i < 500 && !(finished(store)?.phases?.task_tools?.cursor > 0); i++) await new Promise(resolve => setTimeout(resolve, 5));
  await first.stop();
  const cursor = finished(store).phases.task_tools.cursor;
  assert.ok(cursor > 0 && cursor < store.get('SELECT max(rowid) n FROM task_tools').n, 'stopped part way');
  store.close();
  store = open(t, path);
  await migrate(store);
  assert.deepEqual(view(store), before);
  const state = finished(store);
  assert.equal(state.phases.task_tools.migrated, 31);
  // Each completed call has one request and one result record referenced.
  const refs = store.all('SELECT request_ref,result_ref FROM task_tools WHERE result_ref IS NOT NULL');
  assert.equal(new Set(refs.flatMap(row => [row.request_ref, row.result_ref])).size, 62);
});

test('stopping during a file sync commits the current slice without waiting for another pause', async t => {
  // Without runs, the first slice synced is one of task_tools. The phases before it only skip rows, waiting no longer
  // than they ran; the migration's own timers do not hold the process, so the test does while they wait.
  const store = open(t, database(t)); legacy(store, { tasks: 1, operations: 2, runs: false });
  const alive = setInterval(() => {}, 50); t.after(() => clearInterval(alive));
  const migration = new PayloadMigration(store, { readMs: 0, pauseMs: 60_000 });
  const syncing = Promise.withResolvers(), release = Promise.withResolvers();
  const sync = store.trajectories.sync.bind(store.trajectories);
  t.mock.method(store.trajectories, 'sync', async ref => {
    await sync(ref);
    syncing.resolve();
    await release.promise;
  });
  migration.start();
  await syncing.promise;
  let stopped = false;
  const stopping = migration.stop().then(() => { stopped = true; });
  release.resolve();
  try {
    // The sync can now finish; drain its continuations without a timer keeping the migration alive.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, true, 'stop must not wait for a pause registered after the stop request');
    await stopping;
    assert.equal(finished(store).phases.task_tools.migrated, 1);
    const row = store.get("SELECT * FROM task_tools WHERE id='task-0-op-0'");
    assert.ok(row.request_ref && row.result_ref);
    assert.equal(operationResult(store, 'task_tools', row).output.startsWith('out task-0-op-0'), true);
    assert.equal(store.get('SELECT count(*) n FROM trajectory_files WHERE closed_at IS NULL').n, 0);
  } finally {
    await migration.stop();
    await store.trajectories.settle();
  }
});

test('slices stay short: the event loop is never blocked for long while the migration runs', async t => {
  const store = open(t, database(t));
  // Prepare the legacy state before timing migration, without a durable commit for every fixture write.
  store.transaction(() => legacy(store, { tasks: 20, operations: 30, size: 40_000 }));
  const delay = monitorEventLoopDelay({ resolution: 5 }); delay.enable();
  await migrate(store, { readMs: 25 });
  delay.disable();
  assert.equal(finished(store).phases.task_tools.migrated, 581);
  // The 1 s limit of the acceptance with a wide margin for a loaded test machine.
  assert.ok(delay.max / 1e6 < 500, `longest block ${(delay.max / 1e6).toFixed(0)} ms`);
});

test('moving run snapshots keeps at most openFiles migration files open, however many tasks there are', async t => {
  const store = open(t, database(t));
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  store.run("INSERT INTO repositories VALUES('101','fixture/project','10','a')");
  // Only runs: no later phase appends to (and so closes) the same task files.
  store.transaction(() => {
    for (let i = 0; i < 40; i++) {
      const task = 'runs-' + i;
      store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'101','task.request','running','Fixture','{}')", task);
      for (let r = 0; r < 2; r++) store.run("INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,context_snapshot,config_snapshot) VALUES(?,?,'execution',1,1,'now','succeeded',?,?)",
        `${task}-${r}`, task, traceSnapshot({ request: 'C'.repeat(3000), task }), traceSnapshot({ prompt: `P${r} `.repeat(1000) }));
    }
  });
  const openEntries = () => store.get('SELECT count(*) n FROM trajectory_files WHERE closed_at IS NULL').n;
  let most = 0;
  const sync = store.trajectories.sync.bind(store.trajectories);
  t.mock.method(store.trajectories, 'sync', ref => { most = Math.max(most, openEntries()); return sync(ref); });
  await migrate(store, { readMs: 0, openFiles: 4 });
  const state = finished(store);
  assert.equal(state.phases.task_runs.migrated, 80); assert.equal(state.phases.task_runs.failed, 0);
  // Sampled before each slice closes files beyond openFiles: the kept 4 plus the slice's own.
  assert.ok(most <= 5, `${most} migration files open at once`);
  assert.equal(openEntries(), 0);
  await store.trajectories.settle();
  if (existsSync('/proc/self/fd')) {
    const held = readdirSync('/proc/self/fd').filter(fd => { try { return readlinkSync('/proc/self/fd/' + fd).startsWith(store.trajectories.root); } catch { return false; } });
    assert.equal(held.length, 0, 'no descriptor into the trajectory files is left open');
  }
});

test('a row that runs out of descriptors is moved after a pause instead of being counted failed and passed', async t => {
  const store = open(t, database(t)); legacy(store, { tasks: 2, operations: 1 });
  const before = view(store), append = store.trajectories.append.bind(store.trajectories);
  let thrown = 0;
  t.mock.method(store.trajectories, 'append', (...args) => {
    if (!thrown && String(args[2]).startsWith('task_runs:task-1-run-0')) { thrown++; throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }); }
    return append(...args);
  });
  await migrate(store, { exhaustedMs: 5, log: () => {} });
  assert.equal(thrown, 1);
  const state = finished(store);
  assert.equal(state.phases.task_runs.failed, 0); assert.equal(state.phases.task_runs.migrated, 6);
  assert.match(store.get("SELECT context_snapshot FROM task_runs WHERE id='task-1-run-0'").context_snapshot, /^\{"\$trajectory":/);
  assert.deepEqual(view(store), before);
});

test('a slice whose read-back runs out of descriptors is read again instead of failing its rows', async t => {
  const store = open(t, database(t)); legacy(store, { tasks: 2, operations: 1 });
  const before = view(store), read = store.trajectories.read.bind(store.trajectories);
  // A file that cannot be opened is reported as truncated, with the file system error as its cause: that cause is what
  // tells running out of descriptors apart from a missing file.
  const probe = open(t, ':memory:'), scope = { key: 'probe', path: 'probe/file', repository_id: null, task_id: null, run_id: null, conversation_id: null, turn_id: null };
  const ref = probe.trajectories.append(scope, 'event', 'probe', {}); probe.trajectories.close('probe'); await probe.trajectories.settle();
  rmSync(join(probe.trajectories.root, 'probe/file.jsonl'));
  assert.throws(() => probe.trajectories.read(ref), error => error instanceof TrajectoryError && error.code === 'trajectory_truncated' && error.cause?.code === 'ENOENT');
  assert.throws(() => probe.trajectories.getBlob('f'.repeat(64)), error => error instanceof TrajectoryError && error.cause?.code === 'ENOENT');
  let thrown = 0;
  t.mock.method(store.trajectories, 'read', ref => {
    if (!thrown) { thrown++; throw new TrajectoryError('trajectory_truncated', 'file is missing', { cause: Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }) }); }
    return read(ref);
  });
  await migrate(store, { exhaustedMs: 5, log: () => {} });
  assert.equal(thrown, 1);
  const state = finished(store);
  assert.equal(state.phases.task_runs.failed, 0); assert.equal(state.phases.task_runs.migrated, 6);
  assert.deepEqual(view(store), before);
});

test('webhook bodies written before #1403 move to their own files and read the same; refused, small and removed ones stay', async t => {
  const store = open(t, database(t));
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  store.run("INSERT INTO repositories VALUES('101','fixture/project','10','a')");
  const insert = (id, status, body, removed = null, repository = '101') => store.run(`INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,
    http_status,request_headers,payload,body_complete,response,payload_removed_at) VALUES(?,'a',NULL,?,?,'pull_request','pull_request.opened',?,0,'2026-11-01T00:00:00Z',200,'{}',?,1,'{}',?)`,
    id, repository, id, status, Buffer.from(body), removed);
  const pr = number => JSON.stringify({ action: 'opened', number, repository: { full_name: 'fixture/project' }, pull_request: { number, title: 'Change ' + number, state: 'open', draft: false, head: { sha: String(number).repeat(40).slice(0, 40) }, body: 'P'.repeat(4000) } }, null, 1);
  insert('pr-1', 'accepted', pr(1)); insert('pr-2', 'accepted', pr(2)); insert('unregistered', 'accepted', pr(3), null, null);
  insert('small', 'accepted', JSON.stringify({ action: 'closed' })); insert('refused', 'invalid_signature', 'R'.repeat(4000)); insert('removed', 'accepted', '', '2026-11-10T00:00:00Z');
  // What reads the bodies without opening them: the delivery list and the board triggers, which read the summary once a body moved.
  const view = () => [store.all('SELECT * FROM deliveries ORDER BY id').map(row => [row.id, deliveryBody(store, row).toString('utf8'), deliveryResult(store, row)]),
    store.all('SELECT repository_id,object_type,object_number,title,github_state,draft,title_at,state_at,draft_at,last_seen FROM board_objects ORDER BY object_type,object_number').map(row => ({ ...row }))];
  const before = view();
  assert.equal(before[1].length, 2, 'the fixture bodies are on the board before they move');
  await migrate(store);
  assert.deepEqual(view(), before);
  const state = finished(store).phases.deliveries;
  assert.equal(state.migrated, 3); assert.equal(state.failed, 0);
  const rows = Object.fromEntries(store.all('SELECT * FROM deliveries').map(row => [row.id, row]));
  for (const id of ['pr-1', 'pr-2', 'unregistered']) {
    const row = rows[id];
    assert.equal(row.payload.length, 0); assert.ok(row.payload_ref && row.payload_sha256 && row.payload_summary);
    assert.equal(statSync(join(store.webhookBodiesDir, row.payload_ref)).mode & 0o777, 0o600);
  }
  assert.ok(rows.unregistered.payload_ref.startsWith('_/'), 'a body without a project is filed under _');
  for (const id of ['small', 'refused', 'removed']) assert.equal(rows[id].payload_ref, null, id);
  assert.equal(Buffer.from(rows.refused.payload).toString('utf8'), 'R'.repeat(4000));
});

test('candidates, their history copies and context files written before #1403 move to blobs and read the same', async t => {
  const store = open(t, database(t));
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  store.run("INSERT INTO repositories VALUES('101','fixture/project','10','a')");
  const list = (count, sha) => Array.from({ length: count }, (_, i) => ({ path: `src/module-${i}/file-${i}.ts`, sha: sha.repeat(40) }));
  const candidate = (id, count) => ({ id, revision: 1, artifacts: [{ kind: 'report', reference: 'r', version: 'v', content: 'done' },
    { kind: 'code', reference: 'task:' + id, version: 'b'.repeat(40), content: { files: list(count, 'a'), snapshot_files: list(count, 'c'), local_sha: 'd'.repeat(40) } }], evidence: [], claims: {} });
  for (const [task, count, context] of [['large', 60, { 'object.json': 'o'.repeat(3000) }], ['small', 2, { 'object.json': 'small' }]]) {
    store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'101','development.issue','running','Fixture',?)", task, JSON.stringify({ request: task, context_files: context }));
    store.run('UPDATE task_records SET candidate=? WHERE task_id=?', JSON.stringify(candidate(task, count)), task);
    store.run("INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,'candidate',?,'now')", task, JSON.stringify(candidate(task, count)));
  }
  const records = new TaskRecords(store);
  const view = () => ['large', 'small'].map(task => [JSON.stringify(resolvedTaskCandidate(store, records.get(task).candidate)),
    store.all("SELECT * FROM task_history WHERE task_id=? AND type='candidate'", task).map(row => historyData(store, row)),
    blobValue(store, JSON.parse(store.get('SELECT input FROM tasks WHERE id=?', task).input).context_files)]);
  const before = view();
  // Every statement the migration prepares, kept to explain the new phases' reads and writes below.
  const prepared = new Set(), prepare = store.db.prepare;
  store.db.prepare = function (sql) { prepared.add(sql); return prepare.call(this, sql); };
  const migration = await migrate(store);
  delete store.db.prepare;
  assert.deepEqual(view(), before);
  // Production has no statistics: on a Store without them, each new phase walks and rewrites its table by primary key.
  const fresh = new Store(':memory:', key); t.after(() => fresh.close());
  for (const [statement, plan] of [
    [/FROM task_records WHERE rowid>\?/, /^SEARCH task_records USING INTEGER PRIMARY KEY \(rowid>\?\)$/],
    [/CASE WHEN type='candidate' THEN data END AS data FROM task_history WHERE rowid>\?/, /^SEARCH task_history USING INTEGER PRIMARY KEY \(rowid>\?\)$/],
    [/^SELECT rowid AS migration_rowid,\* FROM tasks WHERE rowid>\?/, /^SEARCH tasks USING INTEGER PRIMARY KEY \(rowid>\?\)$/],
    [/^UPDATE task_records SET candidate=\? WHERE task_id=\? AND candidate=\?$/, /^SEARCH task_records USING INDEX sqlite_autoindex_task_records_1 \(task_id=\?\)$/],
    [/^UPDATE task_history SET data=\? WHERE id=\? AND data=\?$/, /^SEARCH task_history USING INTEGER PRIMARY KEY \(rowid=\?\)$/],
    [/^UPDATE tasks SET input=\? WHERE id=\? AND input=\?$/, /^SEARCH tasks USING INDEX sqlite_autoindex_tasks_1 \(id=\?\)$/],
    [/^SELECT repository_id FROM tasks WHERE id=\?$/, /^SEARCH tasks USING INDEX sqlite_autoindex_tasks_1 \(id=\?\)$/],
  ]) {
    const matched = [...prepared].filter(sql => statement.test(sql));
    assert.ok(matched.length, `the migration prepared ${statement}`);
    for (const sql of matched) assert.match(fresh.all('EXPLAIN QUERY PLAN ' + sql).map(row => row.detail).join(' | '), plan, sql);
  }
  const phases = finished(store).phases;
  assert.deepEqual([phases.task_records_files.migrated, phases.task_history_candidates.migrated, phases.tasks_context_files.migrated], [1, 1, 1]);
  assert.deepEqual([phases.task_records_files.failed, phases.task_history_candidates.failed, phases.tasks_context_files.failed], [0, 0, 0]);
  const large = JSON.parse(store.get("SELECT candidate FROM task_records WHERE task_id='large'").candidate).artifacts[1].content;
  assert.ok(large.files.$blob && large.snapshot_files.$blob);
  assert.ok(JSON.parse(store.get("SELECT data FROM task_history WHERE task_id='large' AND type='candidate'").data).artifacts[1].content.files.$blob);
  assert.ok(JSON.parse(store.get("SELECT input FROM tasks WHERE id='large'").input).context_files.$blob);
  assert.ok(Array.isArray(JSON.parse(store.get("SELECT candidate FROM task_records WHERE task_id='small'").candidate).artifacts[1].content.files), 'small lists stay');
  assert.equal(JSON.parse(store.get("SELECT input FROM tasks WHERE id='small'").input).context_files['object.json'], 'small');
  for (const phase of ['task_records_files', 'tasks_context_files', 'task_history_candidates']) assert.equal(migration.state().remaining[phase], 0, phase);
});

// #1459: v0.4.16 copied every state change of a runner call into task_history (since #436 the headers and refs of the
// task_tools row), and before #1266 every task log line as a runtime_log row.
test('operation history copies become pointers to their task_tools rows and read the same; log copies go while their line exists', async t => {
  const store = open(t, database(t));
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  store.run("INSERT INTO repositories VALUES('101','fixture/project','10','a')");
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','101','task.request','running','Fixture','{}')");
  const run = beginRun(store, { id: 't' }, 'execution', {}), scope = runScope('101', 't', run.id);
  // Recorded the way Workspace.call records since #436: headers in the row, request and result in the run's file.
  const call = (id, result) => {
    const request = { operation_id: id, generation: 1, request: { type: 'workspace_command', command: 'npm test ' + id, workspace_id: 'w' } };
    store.run("INSERT INTO task_tools(id,task_id,request,result,state,request_ref,request_sha256) VALUES(?,'t',?,NULL,'pending',?,'h')", id, JSON.stringify(payloadHeader(request)), store.trajectories.append(scope, 'tool_call', id, request));
    if (result) store.run("UPDATE task_tools SET state='completed',result=?,result_ref=? WHERE id=?", JSON.stringify(payloadHeader(result)), store.trajectories.append(scope, 'tool_result', id, result), id);
  };
  withLegacyOperationHistory(store, () => {
    call('done', { exit_code: 0, output: 'observed '.repeat(500) }); call('waiting'); call('rewritten', { exit_code: 1, output: 'first' }); call('removed', { exit_code: 0, output: 'gone' });
    // A call without a run to file it under kept its request and result in the row, and the history copied them.
    store.run("INSERT INTO task_tools(id,task_id,request,result,state) VALUES('inline','t',?,NULL,'pending')", JSON.stringify({ operation_id: 'inline', request: { type: 'workspace_read', path: 'a' } }));
    store.run("UPDATE task_tools SET state='completed',result=? WHERE id='inline'", JSON.stringify({ content: 'a' }));
  });
  // A call whose row later points at another result record, and one whose row is gone, keep their copies.
  store.run("UPDATE task_tools SET result_ref=? WHERE id='rewritten'", store.trajectories.append(scope, 'tool_result', 'rewritten', { exit_code: 1, output: 'second' }));
  store.run("DELETE FROM task_tools WHERE id='removed'");
  // Log copies: one of a line still in task_logs, one of a line removed since, one written by an event, not a trigger.
  store.run("INSERT INTO task_logs(id,task_id,content,created_at) VALUES('line','t',?,'now')", JSON.stringify({ type: 'phase', phase: 'prepare' }));
  for (const source of ['task_logs:line', 'task_logs:missing', null]) store.run("INSERT INTO task_history(task_id,type,data,created_at,source_ref) VALUES('t','runtime_log',trace_snapshot(?),'now',?)", JSON.stringify({ type: 'phase', phase: 'prepare' }), source);

  // What a reader sees of every operation row: its source view, the digest evidence takes of it, the event list.
  const rows = () => store.all("SELECT * FROM task_history WHERE type='operation' ORDER BY id");
  const digest = row => { try { return createHash('sha256').update(historyData(store, row)).digest('hex'); } catch (error) { return error.code; } };
  const events = include => taskTrace(store, 't', new URL(`http://local/api/tasks/t/events?type=operation&limit=100${include ? '&include_data=1' : ''}`), 'events').events.map(({ data, body_chars }) => ({ data, body_chars }));
  const seen = () => ({ sources: rows().map(row => traceSource(store, 't', 'task_history:' + row.id)), digests: rows().map(digest), events: [events(false), events(true)],
    calls: ['done', 'waiting', 'rewritten', 'inline'].map(id => traceSource(store, 't', 'task_tools:' + id)), line: { ...traceSource(store, 't', 'task_logs:line'), source_event_id: undefined } });
  const before = seen(), copies = rows();
  assert.equal(copies.length, 9);

  const prepared = new Set(), prepare = store.db.prepare;
  store.db.prepare = function (sql) { prepared.add(sql); return prepare.call(this, sql); };
  await migrate(store);
  assert.deepEqual(seen(), before);
  delete store.db.prepare;

  // The copies of calls whose rows hold the same refs now only name the call; the others are as they were.
  const after = Object.fromEntries(rows().map(row => [row.id, JSON.parse(row.data)]));
  const byCall = id => copies.filter(row => row.source_ref === 'task_tools:' + id).map(row => after[row.id]);
  assert.deepEqual(byCall('done'), [{ $operation: 'done', state: 'pending', result: false }, { $operation: 'done', state: 'completed', result: true }]);
  assert.deepEqual(byCall('waiting'), [{ $operation: 'waiting', state: 'pending', result: false }]);
  assert.deepEqual(byCall('rewritten')[0], { $operation: 'rewritten', state: 'pending', result: false });
  const kept = copies.filter(row => ['task_tools:removed', 'task_tools:inline'].includes(row.source_ref) || row.source_ref === 'task_tools:rewritten' && JSON.parse(row.data).data.state === 'completed');
  assert.equal(kept.length, 5);
  for (const row of kept) assert.equal(store.get('SELECT data FROM task_history WHERE id=?', row.id).data, row.data, row.source_ref);
  // The event's row has no line to point at (the history trigger names it by its own id).
  assert.deepEqual(store.all("SELECT source_ref FROM task_history WHERE type='runtime_log' ORDER BY id").map(row => row.source_ref.replace(/^task_history:\d+$/, 'own')), ['task_logs:missing', 'own']);
  const phase = finished(store).phases.task_history_copies;
  assert.deepEqual([phase.migrated, phase.failed], [5, 0]);

  // Production has no statistics: the walk and every lookup and rewrite go through a primary key.
  const fresh = new Store(':memory:', key); t.after(() => fresh.close());
  for (const [statement, plan] of [
    [/octet_length\(data\) AS data_bytes.* FROM task_history WHERE rowid>\?/, /^SEARCH task_history USING INTEGER PRIMARY KEY \(rowid>\?\)$/],
    [/^SELECT request_ref,result_ref FROM task_tools WHERE id=\?$/, /^SEARCH task_tools USING INDEX sqlite_autoindex_task_tools_1 \(id=\?\)$/],
    [/^SELECT 1 FROM task_logs WHERE id=\? AND task_id=\?$/, /^SEARCH task_logs USING INDEX sqlite_autoindex_task_logs_1 \(id=\?\)$/],
    [/^UPDATE task_history SET data=\? WHERE id=\? AND data=\?$/, /^SEARCH task_history USING INTEGER PRIMARY KEY \(rowid=\?\)$/],
    [/^DELETE FROM task_history WHERE id=\? AND type='runtime_log'$/, /^SEARCH task_history USING INTEGER PRIMARY KEY \(rowid=\?\)$/],
    [/^SELECT id,request,result,request_ref,result_ref FROM task_tools WHERE id=\?$/, /^SEARCH task_tools USING INDEX sqlite_autoindex_task_tools_1 \(id=\?\)$/],
    [/^SELECT length\(request\) AS request_chars.* FROM task_tools WHERE id=\?$/, /^SEARCH task_tools USING INDEX sqlite_autoindex_task_tools_1 \(id=\?\)$/],
  ]) {
    const matched = [...prepared].filter(sql => statement.test(sql));
    assert.ok(matched.length, `prepared ${statement}`);
    for (const sql of matched) assert.match(fresh.all('EXPLAIN QUERY PLAN ' + sql).map(row => row.detail).join(' | '), plan, sql);
  }
});

// Phase 3b: a deployment that ran phase 3a keeps its candidates' file lists as blobs, but their claims, evidence results
// and report text inline. Its 3a phases are finished at the end of the tables; the 3b phases move the rest.
test('candidate bodies written before phase 3b move to blobs and read the same', async t => {
  const store = open(t, database(t));
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  store.run("INSERT INTO repositories VALUES('101','fixture/project','10','a')");
  const list = Array.from({ length: 60 }, (_, i) => ({ path: `src/module-${i}/file-${i}.ts`, sha: 'a'.repeat(40) })), big = label => label + ':' + 'x'.repeat(3000);
  const candidate = id => ({ id, revision: 1, artifacts: [{ kind: 'report', reference: 'r', version: 'v', content: { summary: big('report ' + id), findings: [] } },
    { kind: 'code', reference: 'task:' + id, version: 'b'.repeat(40), content: { files: store.trajectories.putBlob(list, '101'), local_sha: 'd'.repeat(40) } }],
    evidence: [{ source: 'task_history:1', version: 'v', verified: true, result: { output: big('log ' + id) } }], claims: { summary: big('claims ' + id) }, created_at: 'now' });
  const nested = candidate('nested');
  nested.artifacts[1].content.files = store.trajectories.putBlob(Array.from({ length: 1200 }, (_, i) => ({ path: 'src/nested/' + i, sha: 'e'.repeat(40) })), '101');
  for (const [task, text] of [['a', JSON.stringify(candidate('a'))], ['b', JSON.stringify(candidate('b'))], ['spaced', JSON.stringify(candidate('spaced'), null, 1)], ['nested', JSON.stringify(nested, null, 1)]]) {
    store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'101','task.request','running','Fixture','{}')", task);
    store.run('UPDATE task_records SET candidate=? WHERE task_id=?', text, task);
    store.run("INSERT INTO task_history(task_id,type,data,created_at) VALUES(?,'candidate',?,'now')", task, text);
  }
  const done = table => ({ cursor: store.get(`SELECT max(rowid) n FROM ${table}`).n, migrated: 0, skipped: 0, failed: 0, bytes: 0, last_error: null, finished_at: '2026-12-01T15:21:56.012Z' });
  store.run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', migrationKey, JSON.stringify({ started_at: '2026-12-01T15:00:00Z', updated_at: null, rate: 0,
    phases: { task_records_files: done('task_records'), task_history_candidates: done('task_history') } }));
  const records = new TaskRecords(store);
  const view = () => ['a', 'b', 'spaced', 'nested'].map(task => [records.get(task).candidate, JSON.stringify(resolvedTaskCandidate(store, records.get(task).candidate)),
    store.all("SELECT * FROM task_history WHERE task_id=? AND type='candidate'", task).map(row => historyData(store, row)),
    taskTrace(store, task, new URL(`http://local/api/tasks/${task}/events?type=candidate`), 'events').events.map(event => event.data.characters)]);
  const before = view(), spaced = store.get("SELECT candidate FROM task_records WHERE task_id='spaced'").candidate;
  await migrate(store, {}, ['task_history_large_bodies']);
  assert.deepEqual(view(), before);
  const phases = finished(store).phases;
  assert.deepEqual([phases.task_history_large_bodies.migrated, phases.task_history_large_bodies.failed], [2, 0]);
  assert.deepEqual([phases.task_records_bodies.migrated, phases.task_history_candidate_bodies.migrated, phases.task_records_bodies.failed, phases.task_history_candidate_bodies.failed], [2, 2, 0, 0]);
  assert.deepEqual([phases.task_records_files.migrated, phases.task_history_candidates.migrated], [0, 0], 'the 3a phases had finished');
  for (const task of ['a', 'b']) {
    for (const text of [store.get('SELECT candidate FROM task_records WHERE task_id=?', task).candidate, store.get("SELECT data FROM task_history WHERE task_id=? AND type='candidate'", task).data]) {
      const row = JSON.parse(text);
      assert.ok(row.artifacts[0].content.summary.$blob && row.evidence[0].result.$blob && row.claims.summary.$blob && row.artifacts[1].content.files.$blob);
      assert.ok(text.length < 1500, String(text.length));
    }
  }
  assert.equal(store.get("SELECT candidate FROM task_records WHERE task_id='spaced'").candidate, spaced, 'a row that is not its own JSON text stays');
});

test('the migration reads tables by rowid ranges', t => {
  const store = open(t, ':memory:');
  for (const table of ['task_runs', 'deliveries', 'task_records', 'task_tools', 'model_requests', 'task_logs', 'task_history', 'role_conversation_operations', 'tasks']) {
    const plan = store.all(`EXPLAIN QUERY PLAN SELECT rowid AS migration_rowid,* FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT 1`).map(row => row.detail).join(' | ');
    assert.match(plan, /SEARCH \w+ USING INTEGER PRIMARY KEY \(rowid>\?\)/, plan);
  }
});
