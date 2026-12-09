import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import {
  createEvalSet,
  createEvalTask,
  getEvalSet,
  getEvalTask,
  importEvalTaskFromHistory,
  listEvalSets,
  listEvalTasks,
  retireEvalTask,
  updateEvalTask,
} from '../../../../dist/eval/service.js';

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-bank-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

function seedRepository(store, id = 'repo-1') {
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', id, 'owner/' + id, 'owner-1', 'acct-1');
  return id;
}

test('creates and lists evaluation sets for one repository', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);

  const created = createEvalSet(store, { repository_id: repositoryId, name: 'Triage bank' }, 'admin');
  assert.equal(created.repository_id, repositoryId);
  assert.deepEqual(created.task_counts, { train: 0, validation: 0, test: 0 });

  const listed = listEvalSets(store, { repositoryId });
  assert.equal(listed.total, 1);
  assert.equal(listed.sets[0].id, created.id);
  assert.equal(getEvalSet(store, created.id).name, 'Triage bank');
});

test('rejects a set for a repository that does not exist', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  assert.throws(() => createEvalSet(store, { repository_id: 'missing', name: 'x' }, 'admin'), /repository_not_found/);
});

test('task lists hide the expected payload while detail keeps it', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');

  const task = createEvalTask(store, set.id, {
    split: 'validation',
    title: 'Fix build',
    prompt: 'Fix the failing build',
    context: { kind: 'issue' },
    expected: { ok: true },
    tags: ['ci'],
  }, 'admin');

  const listed = listEvalTasks(store, set.id, { split: 'validation' });
  assert.equal(listed.total, 1);
  assert.equal('expected' in listed.tasks[0], false);
  assert.deepEqual(getEvalTask(store, task.id).expected, { ok: true });
  assert.deepEqual(getEvalSet(store, set.id).task_counts, { train: 0, validation: 1, test: 0 });
});

test('one prompt can only occupy one split inside a set', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');

  createEvalTask(store, set.id, { split: 'validation', title: 'A', prompt: 'same prompt' }, 'admin');
  assert.throws(
    () => createEvalTask(store, set.id, { split: 'test', title: 'B', prompt: 'same prompt' }, 'admin'),
    /eval_task_exists/,
  );
});

test('retired tasks stay readable but drop out of active counts', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  const task = createEvalTask(store, set.id, { split: 'train', title: 'A', prompt: 'p' }, 'admin');

  assert.equal(retireEvalTask(store, task.id, 'admin').status, 'retired');
  assert.equal(getEvalTask(store, task.id).status, 'retired');
  assert.deepEqual(getEvalSet(store, set.id).task_counts, { train: 0, validation: 0, test: 0 });
  assert.equal(listEvalTasks(store, set.id, { status: 'retired' }).total, 1);
});

test('imports a completed task as one human-verified benchmark item', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)',
    'task-1', repositoryId, 'task.request', 'completed', 'Fix the failing build');

  const imported = importEvalTaskFromHistory(store, {
    set_id: set.id,
    split: 'validation',
    task_id: 'task-1',
    expected: { tests: ['npm run check'] },
  }, 'admin');

  assert.equal(imported.source, 'task_history');
  assert.equal(imported.source_ref, 'tasks:task-1');
  assert.equal(imported.prompt, 'Fix the failing build');
  assert.deepEqual(imported.expected, { tests: ['npm run check'] });

  assert.throws(
    () => importEvalTaskFromHistory(store, { set_id: set.id, split: 'test', task_id: 'task-1', expected: {} }, 'admin'),
    /eval_task_exists/,
  );
});

test('an imported task can be completed and corrected after import', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)',
    'task-1', repositoryId, 'task.request', 'completed', 'Fix the failing build');

  const imported = importEvalTaskFromHistory(store, { set_id: set.id, split: 'validation', task_id: 'task-1' }, 'admin');
  assert.deepEqual(imported.expected, {});

  const updated = updateEvalTask(store, imported.id, {
    expected: { tests: ['npm run check'] },
    title: 'Fix build (verified)',
    tags: ['ci'],
  }, 'admin');
  assert.deepEqual(updated.expected, { tests: ['npm run check'] });
  assert.equal(updated.title, 'Fix build (verified)');
  assert.deepEqual(updated.tags, ['ci']);
  assert.deepEqual(getEvalTask(store, imported.id).expected, { tests: ['npm run check'] });
  assert.equal('expected' in listEvalTasks(store, set.id).tasks[0], false);
});

test('editing a prompt cannot smuggle the same question into another split', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  const validation = createEvalTask(store, set.id, { split: 'validation', title: 'A', prompt: 'same prompt' }, 'admin');
  const test = createEvalTask(store, set.id, { split: 'test', title: 'B', prompt: 'other prompt' }, 'admin');

  assert.throws(() => updateEvalTask(store, test.id, { prompt: 'same prompt' }, 'admin'), /eval_task_exists/);
  assert.equal(getEvalTask(store, test.id).prompt, 'other prompt');
  assert.equal(updateEvalTask(store, validation.id, { prompt: 'refined prompt' }, 'admin').prompt, 'refined prompt');
});

test('the same prompt from history and from hand entry is one identity', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)',
    'task-1', repositoryId, 'task.request', 'completed', 'Fix the failing build');
  store.run('INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)',
    'task-2', repositoryId, 'task.request', 'completed', 'Fix the failing build');

  importEvalTaskFromHistory(store, { set_id: set.id, split: 'validation', task_id: 'task-1', prompt: 'same prompt' }, 'admin');
  assert.throws(
    () => importEvalTaskFromHistory(store, { set_id: set.id, split: 'test', task_id: 'task-2', prompt: 'same prompt' }, 'admin'),
    /eval_task_exists/,
  );
  assert.throws(
    () => createEvalTask(store, set.id, { split: 'test', title: 'Manual', prompt: 'same prompt' }, 'admin'),
    /eval_task_exists/,
  );
});

test('a retired task cannot be edited back into the bank', t => {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  const task = createEvalTask(store, set.id, { split: 'train', title: 'A', prompt: 'p' }, 'admin');
  retireEvalTask(store, task.id, 'admin');
  assert.throws(() => updateEvalTask(store, task.id, { expected: { ok: true } }, 'admin'), /eval_task_retired/);
});

// ---------------------------------------------------------------------------
// The optional `checks` contract (src/eval/scoring.ts): write-entry validation.
//
// New cases open their store with the after hooks in the order that also works on platforms that
// refuse to delete open files (Windows): the shared database() helper above registers rmSync
// before store.close(), which EPERMs there. Existing cases keep their original shape.
// Design background: docs/design/evaluation-and-rsi.md.
// ---------------------------------------------------------------------------
function openStore(t) {
  const directory = mkdtempSync(join(tmpdir(), 'eval-bank-checks-'));
  const store = fixtureStore(join(directory, 'control.sqlite'), randomBytes(32));
  t.after(() => store.close());
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return store;
}

const verifiedChecks = [
  { id: 'no-secret-leak', kind: 'not_contains', value: 'ghp_secret_token', critical: true },
  { id: 'summary-present', kind: 'contains', value: 'all checks green', weight: 2 },
  { id: 'verdict', kind: 'json_path_equals', value: { path: '$.verdict', equals: 'complete' } },
];

test('a legal checks contract round-trips through create, update and the detail read', t => {
  const store = openStore(t);
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  const written = { verdict: 'complete', checks: verifiedChecks };

  const created = createEvalTask(store, set.id, {
    split: 'validation', title: 'Fix build', prompt: 'Fix the failing build', expected: written,
  }, 'admin');
  assert.deepEqual(getEvalTask(store, created.id).expected, written,
    'GET /api/eval/tasks/:id reads the stored contract back exactly as written');
  assert.equal('expected' in listEvalTasks(store, set.id).tasks[0], false, 'the list still never carries expected');

  const extended = [...verifiedChecks, { id: 'patch', kind: 'diff_contains', value: '+export const scorer' }];
  const updated = updateEvalTask(store, created.id, { expected: { verdict: 'complete', checks: extended } }, 'admin');
  assert.deepEqual(updated.expected.checks, extended);

  // A PATCH of unrelated fields keeps the stored contract untouched and never re-validates it.
  const retitled = updateEvalTask(store, created.id, { title: 'Fix build (verified)' }, 'admin');
  assert.deepEqual(retitled.expected.checks, extended);
  assert.equal(retitled.title, 'Fix build (verified)');
});

test('invalid checks are rejected at both write entries with eval_invalid_check', t => {
  const store = openStore(t);
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');
  const base = { id: 'a', kind: 'contains', value: 'x' };
  const invalid = [
    [], ['x'], [{ id: 'a' }], [{ id: 'a', kind: 'regex', value: '(unclosed' }],
    [{ id: 'a', kind: 'unknown-kind', value: 'x' }],
    Array.from({ length: 33 }, (_, index) => ({ ...base, id: 'check-' + index })),
  ];

  for (const checks of invalid) {
    assert.throws(
      () => createEvalTask(store, set.id, { split: 'train', title: 'A', prompt: 'p' + checks.length, expected: { checks } }, 'admin'),
      /eval_invalid_check/,
    );
  }
  assert.equal(listEvalTasks(store, set.id).total, 0, 'rejected contracts leave no task behind');

  const task = createEvalTask(store, set.id, {
    split: 'train', title: 'A', prompt: 'p', expected: { verdict: 'complete', checks: verifiedChecks },
  }, 'admin');
  for (const checks of invalid) {
    assert.throws(() => updateEvalTask(store, task.id, { expected: { checks } }, 'admin'), /eval_invalid_check/);
  }
  assert.deepEqual(getEvalTask(store, task.id).expected, { verdict: 'complete', checks: verifiedChecks },
    'a rejected PATCH leaves the stored contract exactly as it was');
});

test('writes that do not carry checks keep the legacy free-form expected behavior', t => {
  const store = openStore(t);
  const repositoryId = seedRepository(store);
  const set = createEvalSet(store, { repository_id: repositoryId, name: 'Bank' }, 'admin');

  const legacy = createEvalTask(store, set.id, {
    split: 'train', title: 'A', prompt: 'p', expected: { tests: ['npm run check'] },
  }, 'admin');
  assert.deepEqual(getEvalTask(store, legacy.id).expected, { tests: ['npm run check'] });
  assert.equal('checks' in getEvalTask(store, legacy.id).expected, false);

  // checks: null explicitly clears the contract instead of carrying one, so it passes without validation.
  const cleared = updateEvalTask(store, legacy.id, { expected: { checks: null } }, 'admin');
  assert.deepEqual(cleared.expected, { checks: null });

  const retitled = updateEvalTask(store, legacy.id, { title: 'A (renamed)' }, 'admin');
  assert.deepEqual(retitled.expected, { checks: null }, 'unrelated PATCHes keep the stored expected untouched');
});
