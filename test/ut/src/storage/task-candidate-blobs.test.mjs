import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Store } from '../../../../dist/storage/database.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { beginRun, traceSource } from '../../../../dist/tasks/trace.js';
import { blobValue, historyData, resolvedTaskCandidate, runSnapshot, storedInput, storedTaskCandidate } from '../../../../dist/storage/payloads.js';
import { mergeTargetContextFiles } from '../../../../dist/tasks/request.js';
import { storedContextFileNames } from '../../../../dist/tasks/acceptance.js';

// #1403: a submitted candidate keeps the file lists of its code and files artifacts as blobs, in the task_records row
// and in its task_history copy; a task's context files are a blob too. Readers that need the files get them back.
const files = (count, sha = 'a') => Array.from({ length: count }, (_, i) => ({ path: `src/module-${i}/file-${i}.ts`, sha: sha.repeat(40), status: 'modified' }));
function fixture(t) {
  const store = new Store(':memory:', Buffer.alloc(32, 4)); t.after(() => store.close());
  store.run("INSERT INTO accounts VALUES('a','a','github_app','1','{}','now')");
  store.run("INSERT INTO repositories VALUES('101','fixture/project','o','a')");
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt) VALUES('t','101','development.issue','running','Fixture','{}',1)");
  return store;
}
const candidateArtifacts = () => [
  { kind: 'report', reference: 'task:t:report', version: 'r1', content: { summary: 'done', files: files(60, 'r') } },
  { kind: 'code', reference: 'task:t:candidate', version: 'b'.repeat(40), content: { files: files(60), snapshot_files: files(80, 'c'), skipped_files: [], local_sha: 'd'.repeat(40), source_workspace_id: 'w'.repeat(48) } },
];

test('a candidate keeps its large file lists as blobs and reads back exactly as submitted', t => {
  const store = fixture(t), candidate = { id: 'c', revision: 1, artifacts: candidateArtifacts(), evidence: [], claims: {} };
  const stored = storedTaskCandidate(store, candidate, '101'), content = stored.artifacts[1].content;
  assert.ok(content.files.$blob && content.snapshot_files.$blob, 'the code artifact file lists are blobs');
  assert.deepEqual(content.skipped_files, [], 'a small list stays');
  assert.deepEqual([content.local_sha, content.source_workspace_id], ['d'.repeat(40), 'w'.repeat(48)], 'small fields stay in the row');
  assert.ok(Array.isArray(stored.artifacts[0].content.files), 'a report artifact is left as it is');
  assert.equal(JSON.stringify(resolvedTaskCandidate(store, stored)), JSON.stringify(candidate), 'read back in the same shape and key order');
  const small = { id: 'c', artifacts: [{ kind: 'code', content: { files: files(1) } }] };
  assert.equal(storedTaskCandidate(store, small, '101'), small, 'nothing to move: the same object');
  assert.equal(resolvedTaskCandidate(store, small), small);
});

test('submit stores the lists as blobs in the row and the history copy; get() does not expand them, readers do', t => {
  const store = fixture(t), records = new TaskRecords(store);
  records.contract('t', { goal: 'Change files', scope: ['code'], criteria: ['Files change'], endpoint: 'pull_request', source: 'request' });
  const evidence = [{ source: 'executor', version: 'v1', verified: false, result: 'ok' }];
  const submitted = records.submit('t', candidateArtifacts(), evidence, { summary: 'done' });
  assert.ok(Array.isArray(submitted.artifacts[1].content.files), 'the caller gets the candidate it submitted');
  const row = JSON.parse(store.get("SELECT candidate FROM task_records WHERE task_id='t'").candidate);
  assert.ok(row.artifacts[1].content.files.$blob && row.artifacts[1].content.snapshot_files.$blob);
  assert.ok(store.get("SELECT length(candidate) n FROM task_records WHERE task_id='t'").n < JSON.stringify(submitted).length / 2, 'the code file lists left the row');
  const history = store.get("SELECT * FROM task_history WHERE task_id='t' AND type='candidate'");
  assert.equal(JSON.parse(history.data).artifacts[1].content.files.$blob, row.artifacts[1].content.files.$blob, 'the history copy shares the blobs');
  assert.equal(historyData(store, history), JSON.stringify(submitted), 'the history reads back as the full candidate');
  assert.ok(traceSource(store, 't', 'task_history:' + history.id).data.artifacts[1].content.files.length === 60);
  const record = records.get('t');
  assert.ok(record.candidate.artifacts[1].content.files.$blob, 'get() leaves the references for small-field readers');
  assert.equal(record.candidate.id, submitted.id);
  assert.equal(records.submit('t', candidateArtifacts(), evidence, { summary: 'done' }).id, submitted.id, 'the id hashes the full artifacts');
  // A run's context snapshot keeps the candidate as stored; its source view gives the files back.
  const run = beginRun(store, { id: 't' }, 'execution', { prompt: 'p' });
  const stored = JSON.parse(runSnapshot(store, store.get('SELECT context_snapshot FROM task_runs WHERE id=?', run.id).context_snapshot));
  assert.ok(stored.data.input_candidate.artifacts[1].content.files.$blob, 'the snapshot keeps the references');
  assert.deepEqual(traceSource(store, 't', `task_runs:${run.id}:context`).data.input_candidate.artifacts[1].content.files, files(60));
});

test('context files kept as a blob are merged, inherited and listed as the files they stand for', t => {
  const store = fixture(t), big = { 'object.json': JSON.stringify({ body: 'x'.repeat(3000) }), 'comments.json': '[]' };
  const stored = JSON.parse(storedInput(store, { request: 'r', context_files: big }, '101'));
  assert.ok(stored.context_files.$blob, 'large context files become a blob');
  assert.equal(storedInput(store, stored, '101'), JSON.stringify(stored), 'a reference is kept as it is, never wrapped again');
  // A later round merges the target's files over the stored ones, then stores the merged map.
  const merged = mergeTargetContextFiles(store, stored, { 'files.json': '[]' });
  assert.deepEqual(Object.keys(merged), ['object.json', 'comments.json', 'files.json']);
  const again = JSON.parse(storedInput(store, { ...stored, context_files: merged }, '101'));
  assert.deepEqual(blobValue(store, again.context_files), merged);
  // Acceptance lists the files of a task and of its parent by their names.
  assert.deepEqual(storedContextFileNames(store, stored, { context_files: { 'parent.md': 'p' } }), ['../context/object.json', '../context/comments.json', '../context/parent.md']);
  assert.equal(createHash('sha256').update(JSON.stringify(big)).digest('hex'), stored.context_files.$blob);
});
