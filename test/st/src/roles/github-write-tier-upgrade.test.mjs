import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../../../../dist/storage/database.js';
import { defaultPermissions, githubWriteTier, tierFromTasksOnly } from '../../../../dist/roles/permissions.js';
import { ChannelServiceBindings } from '../../../../dist/channels/service-bindings.js';
import { serviceRole } from '../../../../dist/service-roles/roles.js';
import { roleConfiguration } from '../../../../dist/roles/definition.js';
import { taskAuthorizationFence } from '../../../../dist/tasks/management.js';
import { roleApi } from '../../../../dist/roles/api.js';

// #1540: a database shaped like production when the ladder shipped (2026-12-03) moves onto it without rewriting what groups
// and roles saved. The bindings, service-role rows and ceilings below are production's saved values; names are neutral.
const bindings = [
  // Groups that create tasks: their tasks could open pull requests, so they read as develop.
  ['dispatch-issues-actions', '{"delegation":"allow","project_tasks":"create","project_memory":"read","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"read","github_actions":"write","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'develop'],
  ['dispatch-trial', '{"delegation":"allow","project_tasks":"create","project_memory":"read","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"read","github_actions":"write","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'develop'],
  ['dispatch-all-writes-admin', '{"delegation":"allow","project_tasks":"create","project_memory":"write","project_configuration":"write","schedules":"write","github_issues":"write","github_pull_requests":"write","github_actions":"write","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'develop'],
  ['dispatch-issues-only', '{"delegation":"allow","project_tasks":"create","project_memory":"read","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"read","github_actions":"read","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'develop'],
  ['dispatch-all-writes', '{"delegation":"allow","project_tasks":"create","project_memory":"read","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"write","github_actions":"write","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'develop'],
  // A group that files Issues and creates no tasks: issue. No group had Contents write, so none reads as merge.
  ['users-issues-only', '{"delegation":"deny","project_tasks":"none","project_memory":"read","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"read","github_actions":"read","github_contents":"read","github_checks":"read","github_statuses":"read"}', 'issue'],
];
const serviceRoles = [
  ['management-assistant', 1, '{"computer":"allow","delegation":"allow","project_tasks":"write","project_memory":"write","project_configuration":"write","schedules":"write","github_issues":"write","github_pull_requests":"write","github_actions":"read","github_contents":"write","github_checks":"read","github_statuses":"read"}'],
  ['repository-assistant', 1, '{"computer":"deny","delegation":"deny","project_tasks":"none","project_memory":"none","project_configuration":"none","schedules":"none","github_issues":"read","github_pull_requests":"read","github_actions":"read","github_contents":"read","github_checks":"read","github_statuses":"read"}'],
  ['custom-issues', 0, '{"computer":"allow","delegation":"deny","project_tasks":"none","project_memory":"none","project_configuration":"none","schedules":"none","github_issues":"write","github_pull_requests":"read","github_actions":"read","github_contents":"read","github_checks":"read","github_statuses":"read"}'],
];
const ceilings = [['p1', 'develop'], ['p2', 'read'], ['p3', 'develop'], ['p4', 'develop'], ['p5', 'develop'], ['p6', 'develop'], ['p7', 'comment'], ['p8', 'comment']];
// Running tasks a group and the Manager created before the upgrade, as [task, source kind, source role, source principal].
const tasks = [['group-task', 'group_assistant', null, 'principal-dispatch-trial'], ['manager-task', 'role', 'manager', null]];
const taskRoles = ['manager', 'dev', 'reviewer'];
// What main computed for this database before groups and roles saved tiers (52454890). A running group turn stops when its
// binding's fence() moves (roles/conversation.ts), and a running task rebuilds its role sessions when its
// taskAuthorizationFence() moves (roles/run.ts) and refuses a pending result callback (channels/service.ts): equal values
// mean both carry on across the upgrade. A later change that moves a fence on purpose updates these values.
const previousFences = {
  bindings: {
    'dispatch-issues-actions': 'c56bb89cf0e660595c3c5e4f17d0044cda88c3e5fe97acf2b9754740be4a024e',
    'dispatch-trial': 'c4e980a5146bc845a534cee99809dffc86ea0e3cf23c5ed76ba396b03e641f51',
    'dispatch-all-writes-admin': 'dd22ebb61778e998edfd50a977af5baa3c815e0c4df2825f350fcd0797a292b4',
    'dispatch-issues-only': '4c1308411d40c4aab314f4928bb308b32dff0de8b095169540d2fb2e55ecbb82',
    'dispatch-all-writes': '50ec929b6dfdba00d4f816b386b136f1da187e050bf071196821a5016c9ca523',
    'users-issues-only': '9f16a2296c4fea9c549cc5d65372baf44311f8ae3541b31aab2e2674379123cf',
  },
  // Per task, the fence for manager, dev and reviewer.
  tasks: ['98dfbae1885b1c617bba88884fe2ca203ad521ac4d54601149b59f573e09fcd8,ad91418e3f45667da8c13af0ffdbd0bfd4e10fd72fa408889def39b26710c7dd,ad91418e3f45667da8c13af0ffdbd0bfd4e10fd72fa408889def39b26710c7dd',
    'c4d37bdead2f212f784875f2e064418124d0b7799e420b6ee6bc3443589ed2be,d298942854cb1a413fc2d00a2bf713c2648c457e6e357747baa20c00c5b159b1,d298942854cb1a413fc2d00a2bf713c2648c457e6e357747baa20c00c5b159b1'].join(';'),
};

test('a production-shaped database moves onto the ladder: ceilings migrate once, groups, service roles and built-in roles read as their tiers, nothing they saved is rewritten and binding and task fences stay what the previous release computed (#1540)', t => {
  const directory = mkdtempSync(join(tmpdir(), 'tier-upgrade-')), database = join(directory, 'control.sqlite'), key = randomBytes(32);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let store = new Store(database, key);
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  for (const [id, level] of ceilings) {
    store.run('INSERT INTO repositories VALUES(?,?,?,?)', id, 'fixture/' + id, '1', 'a');
    store.run("INSERT INTO policies(repository_id,enabled,capability_ceiling,auto_merge_policy) VALUES(?,1,?,'disallow')", id, level);
  }
  store.run("INSERT INTO trusted_organizations(owner_id,owner_login,trusted_by,trusted_at,development_enabled,updated_at,capability_ceiling) VALUES('o','org','u','now',0,'now','comment')");
  for (const [id, builtin, permissions] of serviceRoles)
    store.run("INSERT INTO service_roles(id,builtin,enabled,name,permissions,created_at,updated_at) VALUES(?,?,1,?,?,'now','now') ON CONFLICT(id) DO UPDATE SET permissions=excluded.permissions", id, builtin, id, permissions);
  // Bindings as saved; their chats and principals do not matter to what they may write, so foreign keys are off here only.
  store.db.exec('PRAGMA foreign_keys=OFF');
  for (const [id, permissions] of bindings)
    store.run(`INSERT INTO channel_service_bindings(id,chat_id,service_role_id,scope,principal_id,configured_by,owner_id,participation,permissions,enabled,revision,prompt,created_at,updated_at)
      VALUES(?,?,'group-assistant','repositories',?,'u','u','mentions',?,1,2,'',1,1)`, id, 'chat-' + id, 'principal-' + id, permissions);
  for (const [id, kind, role, principal] of tasks) {
    store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES(?,'p1','task.request','running',?,'{}')", id, id);
    store.run("INSERT INTO task_origins(task_id,source_kind,project_id,source_role,principal_id,owner_key,config_revision,created_at) VALUES(?,?,'p1',?,?,?,1,'now')", id, kind, role, principal, 'owner-' + id);
  }
  store.db.exec('PRAGMA foreign_keys=ON');
  // The database as the previous release left it: saved levels, no marker of the ladder's migration.
  store.run("DELETE FROM settings WHERE key='migration:1540:capability-ceiling-ladder'");
  const fence = id => new ChannelServiceBindings(store, undefined).fence('chat-' + id);
  const taskFences = () => tasks.map(([id]) => taskRoles.map(role => taskAuthorizationFence(store, store.get('SELECT * FROM tasks WHERE id=?', id), role)).join(',')).join(';');
  assert.deepEqual(Object.fromEntries(bindings.map(([id]) => [id, fence(id)])), previousFences.bindings, 'binding fences as the previous release computed them');
  assert.equal(taskFences(), previousFences.tasks, 'task authorization fences as the previous release computed them');
  store.close(); store = new Store(database, key); t.after(() => store.close());
  // Opening the database runs the upgrade; nothing either fence hashes moves.
  assert.equal(taskFences(), previousFences.tasks, 'task authorization fences are unchanged by the upgrade');

  // Ceilings: comment → issue, develop → merge, read stays; the trusted organization's default too.
  assert.deepEqual(store.all('SELECT capability_ceiling c, count(*) n FROM policies GROUP BY c ORDER BY c').map(row => [row.c, row.n]), [['issue', 2], ['merge', 5], ['read', 1]]);
  assert.equal(store.get("SELECT capability_ceiling FROM trusted_organizations WHERE owner_id='o'").capability_ceiling, 'issue');
  // Groups: five that create tasks read as develop, the one that only files Issues as issue; none gains merge.
  const view = new ChannelServiceBindings(store, undefined);
  for (const [id, permissions, tier] of bindings) {
    const row = store.get('SELECT * FROM channel_service_bindings WHERE id=?', id);
    assert.equal(row.permissions, permissions, `${id}: what the group saved is not rewritten`);
    assert.equal(githubWriteTier(view.permissions(row), 'assistant'), tier, id);
    assert.equal(fence(id), previousFences.bindings[id], `${id}: the authorization fence is unchanged`);
  }
  // Every production group that creates tasks also writes Issues, so none has a tier from its tasks alone.
  assert.deepEqual(bindings.filter(([id]) => tierFromTasksOnly(view.permissions(store.get('SELECT * FROM channel_service_bindings WHERE id=?', id)))), []);
  // One saved with read-only GitHub and task creation does: develop for its tasks, no github_write of its own until saved.
  const tasksOnly = { ...JSON.parse(bindings[0][1]), github_issues: 'read', github_actions: 'read' };
  assert.equal(githubWriteTier(tasksOnly, 'assistant'), 'develop');
  assert.equal(tierFromTasksOnly(tasksOnly), true);
  assert.equal(tierFromTasksOnly({ ...tasksOnly, github_write: 'develop' }), false);
  // Service roles: the management assistant is fixed at merge; the legacy rows only old migrations read.
  assert.equal(githubWriteTier(JSON.parse(serviceRole(store, 'management-assistant').permissions), 'assistant'), 'merge');
  assert.deepEqual(serviceRoles.slice(1).map(([id, , permissions]) => [id, githubWriteTier(JSON.parse(permissions), 'assistant')]), [['repository-assistant', 'read'], ['custom-issues', 'issue']]);
  // Built-in project roles (production has no custom ones): the Manager merges, every other role reads.
  const roles = roleConfiguration(store, 'p1').roles;
  assert.deepEqual(Object.fromEntries(roles.map(role => [role.role_id, githubWriteTier(role.permissions)])),
    Object.fromEntries(roles.map(role => [role.role_id, role.role_id === 'manager' ? 'merge' : 'read'])));
  assert.equal(githubWriteTier(defaultPermissions('manager', 'controller')), 'merge');
});

test('a change of a role\'s GitHub write tier is audited with its before and after tiers (#1540)', t => {
  const s = new Store(':memory:', randomBytes(32)); t.after(() => s.close());
  s.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  s.run("INSERT INTO repositories VALUES('r','fixture/r','o','a')");
  s.run("INSERT INTO policies(repository_id,enabled) VALUES('r',1)");
  const admin = { id: 'admin', role: 'project_admin', repositories: ['r'] }, url = new URL('http://local/api/repositories/r/roles');
  const current = roleApi(s, admin, 'GET', url, {}).configuration;
  const role = id => current.roles.find(r => r.role_id === id);
  roleApi(s, admin, 'PUT', url, { expected_revision: current.revision, roles: [
    { role_id: 'manager', permissions: { ...role('manager').permissions, github_write: 'develop' } },
    { role_id: 'dev', permissions: { ...role('dev').permissions, github_write: 'comment' } }] });
  const audited = s.all("SELECT resource_id FROM audit WHERE action='roles.github_write'").map(row => row.resource_id);
  assert.equal(audited.length, 1);
  assert.match(audited[0], /^1: /);
  assert.ok(audited[0].includes('manager merge -> develop') && audited[0].includes('dev read -> comment'), audited[0]);
});
