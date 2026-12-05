import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { emptyRepositoryFixture } from '../../../fixtures/empty-repository-helpers.mjs';
import { Store } from '../../../../dist/storage/database.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { githubWrite } from '../../../../dist/github/write.js';
import { projectCeiling } from '../../../../dist/projects/ceiling.js';
import { taskPermissions } from '../../../../dist/tasks/configuration.js';
import { actionsWorkflowOn } from '../../../../dist/actions/storage.js';

// One capability ceiling per project (#850): a tier of the GitHub write ladder (#1540) bounds everything the bot may write there.

test('upgrading gives each project the narrowest level its switches and writes allow, and keeps what it could write', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ceiling-')), database = join(directory, 'control.sqlite'), key = randomBytes(32);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let store = new Store(database, key);
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  const projects = { develop: [1, 1, 0, '{}'], review: [1, 0, 0, '{}'], actions: [0, 0, 1, '{}'], reply: [0, 0, 0, '{"reply":{"enabled":true}}'], quiet: [0, 0, 0, '{}'],
    'develop-only': [0, 1, 0, '{"review.pr":{"writes":["reply"]}}'] };
  for (const [id, [review, development, actions, work]] of Object.entries(projects)) {
    store.run('INSERT INTO repositories VALUES(?,?,?,?)', id, 'fixture/' + id, '1', 'a');
    // A policy from before #850: its switches and writes, and no ceiling yet.
    store.run('INSERT INTO policies(repository_id,enabled,review_enabled,development_enabled,actions_failures_enabled,work_settings,capability_ceiling) VALUES(?,1,?,?,?,?,NULL)', id, review, development, actions, work);
  }
  store.close(); store = new Store(database, key);
  const ceilings = Object.fromEntries(Object.keys(projects).map(id => [id, store.get('SELECT capability_ceiling FROM policies WHERE repository_id=?', id).capability_ceiling]));
  // Levels derived from the switches are tiers of the ladder: reviewing wrote every Issue and PR (issue), developing merged too (merge).
  assert.deepEqual(ceilings, { develop: 'merge', review: 'issue', actions: 'issue', reply: 'issue', quiet: 'read', 'develop-only': 'merge' });
  // The former switches now say what the ceiling says.
  assert.deepEqual(store.all("SELECT review_enabled r,development_enabled d FROM policies WHERE repository_id IN ('develop','quiet') ORDER BY repository_id").map(row => [row.r, row.d]), [[1, 1], [0, 0]]);
  assert.equal(actionsWorkflowOn(store, 'actions'), true);
  assert.equal(actionsWorkflowOn(store, 'quiet'), false);
  // Handling a failure reruns a run and files an Issue (#1540): the switch takes effect from issue, not comment.
  store.run("UPDATE policies SET capability_ceiling='comment' WHERE repository_id='actions'");
  assert.equal(actionsWorkflowOn(store, 'actions'), false);
  store.run("UPDATE policies SET capability_ceiling='issue' WHERE repository_id='actions'");
  assert.equal(actionsWorkflowOn(store, 'actions'), true);
  // Generic tasks write nothing unless explicitly granted; legacy task.development inherits code+pull_request at develop.
  assert.deepEqual(taskPermissions(store, { repository_id: 'develop', kind: 'task.request', input: '{}' }).writes, ['code']);
  assert.deepEqual(taskPermissions(store, { repository_id: 'develop', kind: 'task.development', input: '{}' }).writes, ['code', 'pull_request']);
  assert.equal(store.get("SELECT count(*) n FROM audit WHERE action='policy.capability_ceiling_migrated'").n, 6);
  // It happens once.
  store.close(); store = new Store(database, key); t.after(() => store.close());
  assert.equal(store.get("SELECT count(*) n FROM audit WHERE action='policy.capability_ceiling_migrated'").n, 6);
});

test('ceilings saved before the ladder keep what they allowed: comment becomes issue, develop merge, once, trusted organizations too (#1540)', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ceiling-ladder-')), database = join(directory, 'control.sqlite'), key = randomBytes(32);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let store = new Store(database, key);
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  for (const [id, level] of [['p-read', 'read'], ['p-comment', 'comment'], ['p-develop', 'develop']]) {
    store.run('INSERT INTO repositories VALUES(?,?,?,?)', id, 'fixture/' + id, '1', 'a');
    store.run('INSERT INTO policies(repository_id,enabled,capability_ceiling) VALUES(?,1,?)', id, level);
  }
  store.run("INSERT INTO trusted_organizations(owner_id,owner_login,trusted_by,trusted_at,development_enabled,updated_at,capability_ceiling) VALUES('o1','org-one','u','now',0,'now','comment'),('o2','org-two','u','now',1,'now','develop')");
  // The database as an older release left it: saved levels, and no marker of the ladder's migration.
  store.run("DELETE FROM settings WHERE key='migration:1540:capability-ceiling-ladder'");
  store.close(); store = new Store(database, key);
  const ceilings = () => Object.fromEntries(store.all("SELECT repository_id,capability_ceiling FROM policies ORDER BY repository_id").map(row => [row.repository_id, row.capability_ceiling]));
  assert.deepEqual(ceilings(), { 'p-comment': 'issue', 'p-develop': 'merge', 'p-read': 'read' });
  assert.deepEqual(store.all('SELECT owner_id,capability_ceiling FROM trusted_organizations ORDER BY owner_id').map(row => [row.owner_id, row.capability_ceiling]), [['o1', 'issue'], ['o2', 'merge']]);
  assert.deepEqual(store.all("SELECT repository_id,resource_id FROM audit WHERE action='policy.capability_ceiling_migrated' ORDER BY repository_id").map(row => [row.repository_id, row.resource_id]),
    [['p-comment', 'comment -> issue'], ['p-develop', 'develop -> merge']]);
  // Once: a comment saved afterwards is the new comment tier and stays.
  store.run("UPDATE policies SET capability_ceiling='comment' WHERE repository_id='p-read'");
  store.close(); store = new Store(database, key); t.after(() => store.close());
  assert.deepEqual(ceilings(), { 'p-comment': 'issue', 'p-develop': 'merge', 'p-read': 'comment' });
});

test('the policy API sets the ceiling, older switches move it, and task permissions stay under it', async t => {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin); await repository(admin, a.id, '101');
  const policy = change => admin('/api/repositories/101/policy', 'PATCH', change);
  // The test repository starts with reviews off. Its bot account cannot handle Actions failures, so that stays off (#851).
  assert.equal((await admin('/api/repositories/101/policy')).value.policy.capability_ceiling, 'read');
  assert.equal((await admin('/api/repositories/101/policy')).value.policy.actions_failures_enabled, 0);
  let saved = await policy({ capability_ceiling: 'comment' });
  assert.equal(saved.status, 200); assert.equal(saved.value.policy.capability_ceiling, 'comment');
  assert.deepEqual([saved.value.policy.review_enabled, saved.value.policy.development_enabled], [1, 0]);
  assert.deepEqual(taskPermissions(h.store, { repository_id: '101', kind: 'task.request', input: '{}' }).writes, []);
  assert.deepEqual(taskPermissions(h.store, { repository_id: '101', kind: 'release.notes', input: '{}' }).writes, ['release_notes']);
  saved = await policy({ capability_ceiling: 'develop' });
  assert.deepEqual([saved.value.policy.review_enabled, saved.value.policy.development_enabled], [1, 1]);
  assert.deepEqual(taskPermissions(h.store, { repository_id: '101', kind: 'task.request', input: '{}' }).writes, ['code']);
  assert.deepEqual(taskPermissions(h.store, { repository_id: '101', kind: 'task.development', input: '{}' }).writes, ['code', 'pull_request']);
  saved = await policy({ capability_ceiling: 'merge' });
  assert.deepEqual([saved.value.policy.capability_ceiling, saved.value.policy.review_enabled, saved.value.policy.development_enabled], ['merge', 1, 1]);
  // The former switches still work, in what they meant before the ladder: development off keeps every Issue and PR write
  // (issue), development on merges too (merge), reviews off is read, reviews on is issue.
  assert.equal((await policy({ development_enabled: false })).value.policy.capability_ceiling, 'issue');
  assert.equal((await policy({ development_enabled: true })).value.policy.capability_ceiling, 'merge');
  assert.equal((await policy({ review_enabled: false })).value.policy.capability_ceiling, 'read');
  assert.equal((await policy({ review_enabled: true })).value.policy.capability_ceiling, 'issue');
  // Refused: a level that does not exist (the command schema lists the five), both forms at once, development without reviews.
  assert.equal((await policy({ capability_ceiling: 'admin' })).status, 400);
  for (const change of [{ capability_ceiling: 'develop', development_enabled: true }, { review_enabled: false, development_enabled: true }])
    assert.equal((await policy(change)).value.error, 'invalid_capability_ceiling', JSON.stringify(change));
  assert.equal(projectCeiling(h.store, '101'), 'issue');
  // "Allow direct branch writes" (#1540): a boolean of its own, off by default, audited with both values.
  assert.equal((await admin('/api/repositories/101/policy')).value.policy.direct_branch_writes, 0);
  for (const value of ['yes', 1, null]) {
    const refused = await policy({ direct_branch_writes: value });
    assert.equal(refused.status, 400, JSON.stringify(value));
  }
  assert.equal((await policy({ direct_branch_writes: 'yes' })).value.error, 'invalid_management_arguments', 'the command schema types it');
  assert.equal((await policy({ direct_branch_writes: true })).value.policy.direct_branch_writes, 1);
  assert.equal((await policy({ direct_branch_writes: true })).status, 200);
  assert.equal((await policy({ direct_branch_writes: false })).value.policy.direct_branch_writes, 0);
  assert.deepEqual(h.store.all("SELECT resource_id FROM audit WHERE action='policy.direct_branch_writes' AND repository_id='101' ORDER BY rowid").map(row => row.resource_id), ['false -> true', 'true -> false']);
  assert.deepEqual(h.store.all("SELECT resource_id FROM audit WHERE action='policy.capability_ceiling' AND repository_id='101' ORDER BY rowid").map(row => row.resource_id),
    // Starting the project (issue) and the test repository's reviews off (read), then each change above.
    ['read -> issue', 'issue -> read', 'read -> comment', 'comment -> develop', 'develop -> merge', 'merge -> issue', 'issue -> merge', 'merge -> read', 'read -> issue']);
});

test('github_write refuses what the ceiling does not allow, for every caller, before anything reaches GitHub', async t => {
  const store = new Store(':memory:', Buffer.alloc(32, 7)); t.after(() => store.close());
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,?,'now')", store.secrets.seal({ token: 'fixture-token' }, 'account:a'));
  store.run("INSERT INTO repositories VALUES('r','fixture/r','1','a')"); store.run("INSERT INTO policies(repository_id,enabled,capability_ceiling,direct_branch_writes) VALUES('r',1,'develop',1)");
  const repository = store.get("SELECT * FROM repositories WHERE id='r'");
  // The caller's own tier allows everything; only the ceiling refuses.
  const write = args => githubWrite({ store, repository, redactor: new Redactor(), guard: async () => {}, apiUrl: 'http://127.0.0.1:9', scope: 'test', actor: { kind: 'manager', role: 'manager' }, tier: () => 'merge' }, args);
  const merge = await write({ method: 'PUT', path: '/pulls/7/merge', key: 'merge' });
  assert.equal(merge.error, 'capability_ceiling'); assert.equal(merge.needed, 'merge'); assert.equal(merge.ceiling, 'develop'); assert.match(merge.detail, /可合并/);
  assert.equal((await write({ method: 'PUT', path: '/contents/docs/a.md', key: 'file', body: { message: 'm', content: 'YQ==' } })).error, 'capability_ceiling');
  store.run("UPDATE policies SET capability_ceiling='read'");
  const comment = await write({ method: 'POST', path: '/issues/5/comments', key: 'comment', body: { body: 'hello' } });
  assert.equal(comment.error, 'capability_ceiling'); assert.equal(comment.needed, 'comment'); assert.equal(comment.ceiling, 'read');
  assert.deepEqual(store.all('SELECT state,error FROM github_writes ORDER BY rowid').map(row => [row.state, row.error]),
    [['refused', 'capability_ceiling'], ['refused', 'capability_ceiling'], ['refused', 'capability_ceiling']]);
});

test('lowering the ceiling stops a development task before its next tool call instead of cancelling it; raising it lets it be retried', async t => {
  const h = await emptyRepositoryFixture(t, { taskKind: 'task.development' });
  assert.equal((await h.admin('/api/repositories/101/policy', 'PATCH', { capability_ceiling: 'comment' })).status, 200);
  const task = await h.run();
  assert.equal(task.status, 'waiting_permission'); assert.equal(task.error_code, 'capability_ceiling_lowered');
  const fault = h.store.all('SELECT content FROM task_logs WHERE task_id=?', h.taskId).map(row => JSON.parse(row.content)).find(entry => entry.type === 'fault');
  assert.match(fault.detail, /可评论.*可开 PR/);
  // Each tier says what it allows, with its title.
  assert.match(fault.detail, /「可评论」\(comment，可以在 Issue 和 PR 上评论、发检视和行内评论\)/);
  assert.match(fault.detail, /「可开 PR」\(develop，另外可以改代码（经控制面推 bot 分支）、开 PR/);
  assert.equal((await h.admin('/api/repositories/101/policy', 'PATCH', { capability_ceiling: 'develop' })).status, 200);
  const retried = await h.admin('/api/tasks/' + h.taskId + '/retry', 'POST', {});
  assert.equal(retried.status, 201, JSON.stringify(retried.value));
});
