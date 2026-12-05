import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../../../dist/storage/database.js';
import { configuredCommandTimeout } from '../../../../dist/agent/command.js';
import { PayloadMigration, migrationKey } from '../../../../dist/storage/migration.js';
import { captureTaskConfiguration, executionModel, executionRuleFiles, taskConfiguration, trustedTaskRuleFiles } from '../../../../dist/tasks/configuration.js';

const sha = 'a'.repeat(40);
const rules = { 'AGENTS.md': 'Repository rules.\n'.repeat(4096) };
const overrides = JSON.stringify({ '.bot/guide.md': 'Pinned project guidance.' });
const snapshotRow = (store, id) => store.get('SELECT * FROM task_execution_configs WHERE task_id=?', id);
function fixture(t) {
  const store = new Store(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','now')");
  store.run("INSERT INTO repositories VALUES('101','owner/repo','owner','a')");
  store.run("INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','101','http://localhost/v1','fixture',?,'now')",
    store.secrets.seal({ value: 'fixture-key' }, 'model:m'));
  store.run("INSERT INTO policies(repository_id,model_id,enabled,rule_overrides) VALUES('101','m',1,?)", overrides);
  return store;
}
function task(store, id, revision = 1) {
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'101','task.request','queued','Fixture',?)",
    id, JSON.stringify({ configuration_revision: revision }));
  return store.get('SELECT * FROM tasks WHERE id=?', id);
}

test('normal task captures share rule and role blobs across independent frozen revisions', t => {
  const store = fixture(t), first = task(store, 'first'), second = task(store, 'second', 2);
  captureTaskConfiguration(store, first.id);
  captureTaskConfiguration(store, second.id);
  assert.deepEqual(executionRuleFiles(store, first, rules, sha), rules);
  assert.deepEqual(executionRuleFiles(store, second, { ...rules }, sha), rules);
  const rows = [first, second].map(row => snapshotRow(store, row.id));
  const [one, two] = rows.map(row => JSON.parse(row.snapshot));
  for (const key of ['roles', 'rule_files']) {
    assert.equal(one[key], undefined);
    assert.equal(two[key], undefined);
    assert.match(one[key + '_ref'], /^[0-9a-f]{64}$/);
    assert.equal(one[key + '_ref'], two[key + '_ref']);
    assert.equal(store.get('SELECT count(*) n FROM trajectory_blobs WHERE sha256=?', one[key + '_ref']).n, 1);
  }
  assert.equal(one.policy.rule_overrides_ref, two.policy.rule_overrides_ref);
  assert.doesNotMatch(rows[0].snapshot, /Repository rules|Pinned project guidance/);
  assert.deepEqual(rows.map(row => row.revision), [1, 2]);
  assert.deepEqual(taskConfiguration(store, first).roles, taskConfiguration(store, second).roles);
  assert.deepEqual(trustedTaskRuleFiles(store, first), { sha, files: rules });
  assert.equal(executionModel(store, first).model, 'fixture');
  assert.equal(taskConfiguration(store, first).policy.rule_overrides, overrides);

  const withClaude = { ...rules, 'CLAUDE.md': 'Additional guidance.' };
  assert.deepEqual(executionRuleFiles(store, second, withClaude, 'b'.repeat(40)), withClaude);
  const revised = JSON.parse(snapshotRow(store, second.id).snapshot);
  assert.equal(revised.roles_ref, two.roles_ref);
  assert.notEqual(revised.rule_files_ref, two.rule_files_ref);
  assert.deepEqual(trustedTaskRuleFiles(store, first), { sha, files: rules });
  assert.deepEqual(trustedTaskRuleFiles(store, second), { sha, files: withClaude });
});

test('background migration preserves frozen roles, command limits, and the same SQL metadata query', async t => {
  const store = fixture(t);
  const old = task(store, 'old', 3), second = task(store, 'old-again', 4), current = task(store, 'current');
  captureTaskConfiguration(store, current.id);
  const saved = {
    roles: { schema: 2, roles: [{ role_id: 'dev', budget_policy_ref: { id: 'bounded', command_timeout_seconds: 45 } }] },
    rule_files: rules, rule_trusted: true, rule_sha: sha,
    policy: { repository_id: '101', base_branch: 'main', rule_overrides: overrides },
    model: { id: 'm' }, permissions: { writes: ['comment'] }, credentials: 'sealed value',
  };
  for (const [row, revision] of [[old, 3], [second, 4]])
    store.run("INSERT INTO task_execution_configs VALUES(?,?,?,'then')", row.id, revision, JSON.stringify(saved));
  const sql = () => store.all(`SELECT c.task_id,c.revision,c.created_at,json_extract(c.snapshot,'$.model.id') AS model,
    json_extract(c.snapshot,'$.policy.base_branch') AS branch,json_extract(c.snapshot,'$.rule_trusted') AS trusted
    FROM task_execution_configs c JOIN tasks t ON t.id=c.task_id WHERE t.repository_id=? ORDER BY c.task_id`, '101');
  const read = () => [old, second, current].map(row => taskConfiguration(store, row));
  const metadata = sql(), before = read(), currentText = snapshotRow(store, current.id).snapshot;
  assert.equal(configuredCommandTimeout(store, old, 'dev'), 45);
  const phase = () => JSON.parse(store.get('SELECT value FROM settings WHERE key=?', migrationKey)?.value ?? '{}').phases?.task_execution_configs;
  const migration = new PayloadMigration(store, { pauseMs: 1, idleMs: 60_000 });
  migration.start();
  try {
    for (let i = 0; i < 500 && !phase()?.finished_at; i++) await new Promise(resolve => setTimeout(resolve, 10));
  } finally { await migration.stop(); }
  assert.ok(phase()?.finished_at);
  assert.deepEqual([phase().migrated, phase().skipped, phase().failed], [2, 1, 0]);
  assert.ok(phase().bytes > 100_000);
  assert.deepEqual(read(), before);
  assert.deepEqual(sql(), metadata);
  assert.equal(configuredCommandTimeout(store, old, 'dev'), 45);
  assert.deepEqual(trustedTaskRuleFiles(store, old), { sha, files: rules });
  assert.equal(snapshotRow(store, current.id).snapshot, currentText);
  assert.equal(snapshotRow(store, old.id).snapshot, snapshotRow(store, second.id).snapshot);
  assert.doesNotMatch(snapshotRow(store, old.id).snapshot, /Repository rules|Pinned project guidance|command_timeout_seconds/);
});
