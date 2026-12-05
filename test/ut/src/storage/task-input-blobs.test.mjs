import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../../dist/storage/database.js';
import { PayloadMigration, migrationKey } from '../../../../dist/storage/migration.js';
import { blobValue, runSnapshot, storedInput, taskInput } from '../../../../dist/storage/payloads.js';
import { objectFacts } from '../../../../dist/tasks/followups.js';
import { scheduledIssueWrite } from '../../../../dist/tasks/schedule-write.js';
import { softwareRequest, workflowChanges } from '../../../../dist/tasks/pull-request.js';
import { executionBaseline } from '../../../../dist/agent/common.js';
import { publicationScope } from '../../../../dist/github/publisher.js';
import { waitForReviewSatisfied } from '../../../../dist/tasks/readiness.js';
import { createMutationTracker, createProjectConsolidationExecutor } from '../../../../dist/memory/consolidation-tools.js';
import { buildDeliveryContext, buildDeliveryHandoff } from '../../../../dist/tasks/delivery-context.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { beginRun, traceSource } from '../../../../dist/tasks/trace.js';

// #1403, phase 3b: every top-level value of a task's input over 2 KiB is a blob. taskInput() reads them back; the file
// lists and context files stay references for blobValue; the fields SQL and store-less readers read stay next to the
// reference. Production (last 7 days): the copies of the webhook payload (object, pull_request, issue, review, bot_pr,
// comment, repository) are most of what remains inline after phase 3a.
const key = Buffer.alloc(32, 6);
const long = label => label + ':' + 'x'.repeat(3000);
const pr = (number, extra = {}) => ({ number, title: 'Fix the parser', state: 'open', draft: false, merged: false, html_url: `https://github.com/o/r/pull/${number}`,
  head: { ref: 'bot/issue-7', sha: 'a'.repeat(40), repo: { full_name: 'o/r' } }, body: long('body'), user: { id: 9, login: 'person' }, ...extra });
const input = () => ({
  generic: true, intent: 'development', delivery: 'pull_request', round: 2, wait_for_review: 'review-task', branch: 'bot/issue-7',
  request: long('Please fix the parser'), target: { type: 'pr', number: 12, ref: 'b'.repeat(40) },
  object: pr(12), pull_request: pr(12), bot_pr: pr(12), pr: pr(12), repository: { full_name: 'o/r', description: long('repo') },
  comment: { id: 5, body: long('comment'), user: { id: 9 } }, merged_updates: Array.from({ length: 30 }, (_, i) => ({ id: i, body: 'update '.repeat(20) })),
  contract: { goal: long('goal'), endpoint: 'reviewable_pull_request', source: { type: 'schedule', file_issues: true } },
  previous_result: { summary: long('summary'), finished_at: '2026-12-01T10:00:00.000Z' }, previous_delivery: { body: long('delivery'), finished_at: '2026-12-01T09:00:00.000Z' },
  recovery: { source_workspace_id: 'w'.repeat(48), notes: long('recovery') }, integration: { state: 'applied', source_workspace_id: 'v'.repeat(48), conflicts: [long('conflict')] },
  revision: { source: 'request', requests: [long('request')] }, snapshot_sha: 'c'.repeat(40),
  files: Array.from({ length: 60 }, (_, i) => ({ filename: i ? `src/f${i}.ts` : '.github/workflows/ci.yml', status: 'modified' })), context_files: { 'object.json': long('object') },
});
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'task-input-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new Store(join(directory, 'control.sqlite'), key); t.after(() => store.close());
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  store.run("INSERT INTO repositories VALUES('101','o/r','10','a')");
  return store;
}
// Every path the SQL readers in src read inside tasks.input, as they read it.
const sqlPaths = ['$.target.type', '$.target.number', '$.target.ref', '$.intent', '$.delivery', '$.round', '$.wait_for_review', '$.branch', '$.contract.endpoint',
  '$.recovery.source_workspace_id', '$.integration.source_workspace_id', '$.previous_result.finished_at', '$.previous_delivery.finished_at', '$.pr.head.ref',
  '$.bot_pr.number', '$.bot_pr.head.ref', '$.bot_pr.head.sha', '$.bot_pr.title', '$.bot_pr.state', '$.bot_pr.draft', '$.bot_pr.merged', '$.bot_pr.html_url',
  '$.object.head.ref', '$.object.head.sha', '$.object.title', '$.object.state', '$.object.draft', '$.object.merged', '$.object.html_url'];
const sqlView = (store, id) => store.get(`SELECT ${sqlPaths.map((path, i) => `json_extract(input,'${path}') AS p${i}`).join(',')} FROM tasks WHERE id=?`, id);
// What the readers without a store read, from the row as stored.
const storeless = row => [scheduledIssueWrite(row), softwareRequest(row), executionBaseline(row), publicationScope(row)];

test('values over 2 KiB are blobs with the fields SQL reads beside them, and taskInput reads them back', t => {
  const store = fixture(t), value = input(), text = storedInput(store, value, '101'), stored = JSON.parse(text);
  for (const name of ['request', 'object', 'pull_request', 'bot_pr', 'pr', 'repository', 'comment', 'merged_updates', 'contract', 'previous_result', 'previous_delivery', 'recovery', 'integration', 'revision', 'files', 'context_files'])
    assert.match(String(stored[name]?.$blob), /^[a-f0-9]{64}$/, name);
  for (const name of ['generic', 'intent', 'delivery', 'round', 'wait_for_review', 'branch', 'target', 'snapshot_sha']) assert.deepEqual(stored[name], value[name], name);
  assert.ok(text.length < 4096, `${text.length} bytes stay in the row`);
  assert.equal(storedInput(store, stored, '101'), text, 'storing a stored input again changes nothing');
  // Read back: every value except the file lists and context files, which stay references for blobValue.
  const read = taskInput(store, text);
  assert.deepEqual({ ...read, files: undefined, context_files: undefined }, { ...value, files: undefined, context_files: undefined });
  assert.ok(read.files.$blob && read.context_files.$blob);
  assert.deepEqual([blobValue(store, read.files), blobValue(store, read.context_files)], [value.files, value.context_files]);
  assert.deepEqual(taskInput(store, ''), {}); assert.deepEqual(taskInput(store, null), {});
  // SQL and the readers without a store read the same from the stored row as from the whole one.
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('whole','101','task.request','queued','Fixture',?),('stored','101','task.request','queued','Fixture',?)", JSON.stringify(value), text);
  assert.deepEqual(Object.values(sqlView(store, 'stored')), Object.values(sqlView(store, 'whole')));
  const whole = store.get("SELECT * FROM tasks WHERE id='whole'"), kept = store.get("SELECT * FROM tasks WHERE id='stored'");
  assert.deepEqual(storeless({ ...kept, id: 't' }), storeless({ ...whole, id: 't' }));
  assert.deepEqual(storeless({ ...whole, id: 't' }), ['allow', true, 'c'.repeat(40), 't:round:2']);
  // With a store the changed files are read too: the workflow file is in the list kept as a blob.
  assert.equal(workflowChanges({ ...kept, input: JSON.stringify({ ...JSON.parse(kept.input), workflow_changes: undefined }) }, store), true);
});

test('project task contract reads large values from blob-backed input', async t => {
  const store = fixture(t), value = input();
  const { files, context_files, ...contractInput } = value;
  const stored = storedInput(store, contractInput, '101');
  assert.ok(JSON.parse(stored).request.$blob && JSON.parse(stored).comment.$blob);
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','101','task.request','queued','Fixture',?)", stored);
  const execute = createProjectConsolidationExecutor({
    store, repositoryId: '101', runId: 'fixture', guard: async () => {}, mutations: createMutationTracker(),
  });
  const read = await execute('read_project_task', { task_id: 't', section: 'contract' });
  assert.deepEqual(read.input, contractInput);
});

test('delivery context and handoff read the same fallbacks with inline and blob-backed input', t => {
  const store = fixture(t);
  const candidate = { artifacts: [], claims: {} };
  const task = { id: 't', repository_id: '101', kind: 'task.request', object_number: 12 };
  const value = { request: long('goal'), delivery: 'pull_request', target: { type: 'pr', number: 12 },
    bot_pr: pr(12, { base: { ref: 'release/next' } }), object: pr(12) };
  const whole = { ...task, input: JSON.stringify(value) };
  const kept = { ...task, input: storedInput(store, value, '101') };
  const stored = JSON.parse(kept.input);
  assert.ok(stored.bot_pr.$blob);
  assert.equal(stored.bot_pr.base, undefined);
  const context = buildDeliveryContext(store, whole), handoff = buildDeliveryHandoff(store, whole, candidate);
  assert.equal(context.base_branch, 'release/next');
  assert.match(context.pr_base_semantics, /release\/next/);
  assert.equal(context.goal, value.request);
  assert.equal(handoff.goal, value.request);
  assert.deepEqual(buildDeliveryContext(store, kept), context);
  assert.deepEqual(buildDeliveryHandoff(store, kept, candidate), handoff);

  const authorFallback = { ...value, bot_pr: undefined, target_meta: { type: 'pr', number: 12, bot_actor_id: 9, details: long('target') } };
  const authorTask = { ...task, input: storedInput(store, authorFallback, '101') };
  assert.ok(JSON.parse(authorTask.input).object.$blob && JSON.parse(authorTask.input).target_meta.$blob);
  assert.equal(buildDeliveryContext(store, authorTask).bot_pull_request, true);
  assert.equal(buildDeliveryHandoff(store, authorTask, candidate).bot_pull_request, true);
});

test('review readiness reads the inline dependency without opening input blobs', t => {
  const store = fixture(t), stored = storedInput(store, { wait_for_review: 'review-task', request: long('goal') }, '101');
  const read = t.mock.method(store.trajectories, 'getBlob');
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('review-task','101','review.pr','queued','Fixture','{}')");
  assert.equal(waitForReviewSatisfied(store, { input: stored }), false);
  store.run("UPDATE tasks SET status='succeeded' WHERE id='review-task'");
  assert.equal(waitForReviewSatisfied(store, { input: stored }), true);
  assert.equal(read.mock.callCount(), 0);
});

test('run context trace resolves both copies of recovery from the captured input', t => {
  const store = fixture(t), recovery = input().recovery;
  const stored = storedInput(store, { recovery }, '101');
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','101','task.request','running','Fixture',?)", stored);
  new TaskRecords(store).contract('t', { goal: 'Recover work', scope: [], criteria: [], endpoint: 'pull_request', source: 'request' });
  const run = beginRun(store, { id: 't' }, 'execution', {});
  const snapshot = store.get('SELECT context_snapshot FROM task_runs WHERE id=?', run.id).context_snapshot;
  const captured = JSON.parse(runSnapshot(store, snapshot)).data;
  assert.equal(captured.recovery.$blob, JSON.parse(stored).recovery.$blob);
  assert.deepEqual(captured.recovery, captured.input.recovery);
  const restored = traceSource(store, 't', `task_runs:${run.id}:context`).data;
  assert.deepEqual(restored.input.recovery, recovery);
  assert.deepEqual(restored.recovery, recovery);
});

test('objectFacts reads the authors of an object from inputs that keep it as a blob', t => {
  const store = fixture(t), value = input();
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input,object_number,created_at) VALUES('whole','101','task.request','queued','Fixture',?,12,'2026-12-01T00:00:00Z')", JSON.stringify(value));
  const whole = objectFacts(store, '101', { type: 'pull_request', number: 12 });
  store.run("UPDATE tasks SET input=? WHERE id='whole'", storedInput(store, value, '101'));
  assert.deepEqual(objectFacts(store, '101', { type: 'pull_request', number: 12 }), whole);
  assert.match(JSON.stringify(whole), /Fix the parser/);
});

test('inputs written before phase 3b move to blobs and every reader sees the same', async t => {
  const store = fixture(t), value = input();
  for (const id of ['a', 'b']) store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'101','task.request','queued','Fixture',?)", id, JSON.stringify({ ...value, request: long('request ' + id) }));
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('small','101','task.request','queued','Fixture',?)", JSON.stringify({ request: 'short', target: { type: 'issue', number: 3 } }));
  // As on a deployment that ran phase 3a: its tasks phases are finished at the end of the table.
  const done = { cursor: store.get('SELECT max(rowid) n FROM tasks').n, migrated: 0, skipped: 0, failed: 0, bytes: 0, last_error: null, finished_at: '2026-12-01T15:21:56.012Z' };
  store.run('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)', migrationKey, JSON.stringify({ started_at: '2026-12-01T15:00:00Z', updated_at: null, rate: 0, phases: { tasks: done, tasks_context_files: done } }));
  const view = () => ['a', 'b', 'small'].map(id => {
    const row = store.get('SELECT * FROM tasks WHERE id=?', id), read = taskInput(store, row.input);
    return [sqlView(store, id), storeless(row), { ...read, files: blobValue(store, read.files), context_files: blobValue(store, read.context_files) }];
  });
  const before = view(), small = store.get("SELECT input FROM tasks WHERE id='small'").input;
  const prepared = new Set(), prepare = store.db.prepare;
  store.db.prepare = function (sql) { prepared.add(sql); return prepare.call(this, sql); };
  const migration = new PayloadMigration(store, { idleMs: 60_000, pauseMs: 1 });
  migration.start();
  for (let i = 0; i < 2000 && !JSON.parse(store.get('SELECT value FROM settings WHERE key=?', migrationKey).value).phases.tasks_input_values?.finished_at; i++) await new Promise(resolve => setTimeout(resolve, 10));
  await migration.stop();
  delete store.db.prepare;
  assert.deepEqual(view(), before);
  const phase = JSON.parse(store.get('SELECT value FROM settings WHERE key=?', migrationKey).value).phases.tasks_input_values;
  assert.deepEqual([phase.migrated, phase.failed], [2, 0]);
  for (const id of ['a', 'b']) assert.ok(store.get('SELECT length(input) n FROM tasks WHERE id=?', id).n < 4096);
  assert.equal(store.get("SELECT input FROM tasks WHERE id='small'").input, small, 'an input without large values stays as it was');
  // Production has no statistics: the walk and the compare-and-set rewrite go through primary keys.
  const fresh = new Store(':memory:', key); t.after(() => fresh.close());
  for (const [statement, plan] of [[/^SELECT rowid AS migration_rowid,\* FROM tasks WHERE rowid>\?/, /^SEARCH tasks USING INTEGER PRIMARY KEY \(rowid>\?\)$/],
    [/^UPDATE tasks SET input=\? WHERE id=\? AND input=\?$/, /^SEARCH tasks USING INDEX sqlite_autoindex_tasks_1 \(id=\?\)$/]]) {
    const matched = [...prepared].filter(sql => statement.test(sql));
    assert.ok(matched.length, String(statement));
    for (const sql of matched) assert.match(fresh.all('EXPLAIN QUERY PLAN ' + sql).map(row => row.detail).join(' | '), plan, sql);
  }
});
