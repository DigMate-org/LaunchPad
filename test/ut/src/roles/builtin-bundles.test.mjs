import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../../dist/storage/database.js';
import { roleConfiguration, resolveRole, saveConfiguration, skillFiles } from '../../../../dist/roles/definition.js';
import { roleApi } from '../../../../dist/roles/api.js';
import {
  loadBuiltinBundles,
  defaultProjectRoleBundleIds,
  defaultProjectRoleSkillSlugs,
  defaultServiceRoleBundleIds,
  defaultServiceRoleSkillSlugs,
  projectBuiltinSkillPresets,
  serviceBuiltinSkills,
  detectBuiltinSkillUpgrades,
} from '../../../../dist/roles/builtin-bundles.js';
import { createConsoleSkill, updateConsoleSkill, syncBuiltinSkills, listSkills, deleteProjectSkill } from '../../../../dist/roles/skill-library.js';
import { migrateSkillsToLibraryV3, migrateRoleBundlesToDirectSkillRefs } from '../../../../dist/roles/skill-migration.js';
import {
  listServiceRoles,
  managementAssistant,
  groupAssistant,
  serviceRole,
  serviceRoleStorage,
  updateServiceRole,
} from '../../../../dist/service-roles/roles.js';
import {
  parseStoredServiceSkillIds,
  resolveServiceRoleSkills,
  readSkill,
} from '../../../../dist/service-roles/skills.js';
import {
  ChannelServiceBindings,
  serviceBindingStorage,
} from '../../../../dist/channels/service-bindings.js';
import { ChannelEmployees } from '../../../../dist/channels/employees.js';
import { channelStorage } from '../../../../dist/channels/storage.js';
import { identityStorage } from '../../../../dist/identity/storage.js';
import { digest } from '../../../../dist/core/security.js';
import { normalizePermissions } from '../../../../dist/roles/permissions.js';

function baseStore(t) {
  const s = new Store(':memory:', randomBytes(32));
  t.after(() => s.close());
  s.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','github_app','1','{}','now')");
  s.run("INSERT INTO repositories VALUES('r','fixture/bundles','o','a')");
  s.run(
    "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m','r','https://fixture.invalid/v1','fixture',?,'now')",
    s.secrets.seal({ value: 'fixture' }, 'model:m'),
  );
  s.run("INSERT INTO policies(repository_id,model_id,enabled) VALUES('r','m',1)");
  return s;
}

const adminActor = { id: 'admin', role: 'super_admin', repositoryIds: ['r'] };

test('skills/bundles.json declares built-in quick-select presets and exact default direct skill bindings (#1359, #1541, #1555)', () => {
  const bundles = loadBuiltinBundles();
  const legacyProject = ['planning', 'ci-gates', 'dev-practices'];
  const repositoryPresets = ['repository-bootstrap', 'repository-development', 'repository-review'];
  assert.deepEqual(bundles.map(b => b.id), [...legacyProject, 'feishu-cards', 'public-board', ...repositoryPresets]);
  assert.deepEqual(projectBuiltinSkillPresets().map(p => p.id), [...legacyProject, ...repositoryPresets]);
  assert.deepEqual(defaultProjectRoleBundleIds('manager'), ['planning', 'ci-gates', 'repository-bootstrap', 'repository-review']);
  assert.deepEqual(defaultProjectRoleSkillSlugs('manager'), ['roadmap-decomposition', 'layered-ci-gates', 'repository-bootstrap', 'repository-review']);
  assert.deepEqual(defaultProjectRoleSkillSlugs('dev'), ['layered-ci-gates', 'test-driven-development', 'systematic-debugging', 'repository-development']);
  assert.deepEqual(defaultProjectRoleSkillSlugs('reviewer'), ['layered-ci-gates', 'repository-review']);
  assert.deepEqual(defaultProjectRoleSkillSlugs('test'), ['test-driven-development', 'systematic-debugging', 'repository-development']);
  assert.deepEqual(defaultProjectRoleSkillSlugs('ux'), []);
  assert.deepEqual(defaultProjectRoleSkillSlugs('qa'), []);
  assert.deepEqual(defaultServiceRoleBundleIds(managementAssistant), ['ci-gates', 'feishu-cards', 'public-board', 'repository-bootstrap']);
  assert.deepEqual(defaultServiceRoleSkillSlugs(managementAssistant), ['layered-ci-gates', 'feishu-cards', 'public-board-customization', 'repository-bootstrap']);
  assert.deepEqual(defaultServiceRoleSkillSlugs(groupAssistant), ['feishu-cards']);
  assert.deepEqual(serviceBuiltinSkills().find(s => s.id === 'feishu-cards').channels, ['feishu']);
  assert.equal(serviceBuiltinSkills().find(s => s.id === 'public-board-customization').name, '公开看板定制');
});

test('direct role skill_refs work, enforce deletion protection, and reject conflicting slug versions with 400 skill_version_conflict (#1555)', t => {
  const s = baseStore(t);
  const v1 = createConsoleSkill(s, 'r', {
    slug: 'deploy-flow',
    files: [{ path: 'SKILL.md', content: '---\nname: deploy-flow\ndescription: v1 deploy.\n---\nStep 1.' }],
  }, 'admin');
  const v2 = createConsoleSkill(s, 'r', {
    slug: 'extra-check',
    files: [{ path: 'SKILL.md', content: '---\nname: extra-check\ndescription: Extra checks.\n---\nCheck logs.' }],
  }, 'admin');

  const updatedDeploy = updateConsoleSkill(s, 'r', v1.skill.id, {
    expected_version: 1,
    files: [{ path: 'SKILL.md', content: '---\nname: deploy-flow\ndescription: v2 deploy.\n---\nStep 2.' }],
  }, 'admin');
  assert.equal(updatedDeploy.version.version, 2);

  // Direct binding with duplicate exact ref (deduped cleanly) + built-in skill.
  const ok = saveConfiguration(s, 'r', {
    expected_revision: 0,
    roles: [{
      role_id: 'dev',
      skill_refs: [
        { skill_id: v1.skill.id, version: 1 },
        { skill_id: v1.skill.id, version: 1 },
        { skill_id: v2.skill.id, version: 1 },
        { skill_id: 'builtin:layered-ci-gates', version: 1 },
      ],
    }],
  }, 'admin');
  assert.deepEqual(
    ok.roles.find(r => r.role_id === 'dev').skill_refs.map(r => `${r.skill_id}@${r.version}`),
    [`${v1.skill.id}@1`, `${v2.skill.id}@1`, 'builtin:layered-ci-gates@1'],
  );
  assert.deepEqual(ok.skills, []);
  const devSnap = resolveRole(s, 'r', 'dev', 'task.request').snapshot.skills;
  assert.ok(devSnap.files.some(f => f.path === 'project/deploy-flow/SKILL.md'));
  assert.ok(devSnap.files.some(f => f.path === 'project/extra-check/SKILL.md'));
  assert.ok(devSnap.files.some(f => f.path === 'defaults/layered-ci-gates/SKILL.md'));

  // Deletion protection rejects deleting a skill referenced directly in role.skill_refs.
  assert.throws(
    () => deleteProjectSkill(s, 'r', v1.skill.id, 2, 'admin'),
    err => err.status === 409 && err.code === 'skill_in_use',
  );

  // Conflicting versions of the same slug directly on the same role -> 400 skill_version_conflict.
  assert.throws(() => saveConfiguration(s, 'r', {
    expected_revision: ok.revision,
    roles: [{
      role_id: 'dev',
      skill_refs: [
        { skill_id: v1.skill.id, version: 1 },
        { skill_id: v1.skill.id, version: 2 },
      ],
    }],
  }, 'admin'), err => err.status === 400 && err.code === 'skill_version_conflict' && err.detail?.slug === 'deploy-flow');
});

test('follows_default auto-follows latest built-in skill versions while custom projects pin v1 in skill_refs and surface skill_upgrades (#1555)', async t => {
  const s = baseStore(t);
  s.run("INSERT INTO repositories VALUES('r2','fixture/custom','o','a')");
  s.run(
    "INSERT INTO models(id,repository_id,api_url,model_name,api_key,updated_at) VALUES('m2','r2','https://fixture.invalid/v1','fixture',?,'now')",
    s.secrets.seal({ value: 'fixture' }, 'model:m2'),
  );
  s.run("INSERT INTO policies(repository_id,model_id,enabled) VALUES('r2','m2',1)");
  const customSaved = saveConfiguration(s, 'r2', {
    expected_revision: 0,
    roles: [{ role_id: 'dev', responsibility: 'Custom developer responsibility.' }],
  }, 'admin');
  assert.equal(customSaved.follows_default, undefined);
  assert.equal(customSaved.skills.length, 0);
  assert.equal(
    customSaved.roles.find(r => r.role_id === 'dev').skill_refs.find(sr => sr.skill_id === 'builtin:test-driven-development').version,
    1,
  );

  const dir = await mkdtemp(join(tmpdir(), 'builtin-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'test-driven-development'), { recursive: true });
  await writeFile(
    join(dir, 'test-driven-development', 'SKILL.md'),
    '---\nname: test-driven-development\ndescription: Upgraded TDD workflow v2.\n---\n# TDD v2\nAlways write a failing test first.\n',
    'utf8',
  );
  const synced = syncBuiltinSkills(s, { root: dir, imageTag: 'v2.0.0' });
  assert.equal(synced.updated, 1);

  // 1. follows_default project `r` automatically resolves v2 without any manual migration.
  const defaultCfg = roleConfiguration(s, 'r');
  assert.equal(defaultCfg.follows_default, true);
  assert.equal(
    defaultCfg.roles.find(r => r.role_id === 'dev').skill_refs.find(i => i.skill_id === 'builtin:test-driven-development').version,
    2,
  );
  const rView = roleApi(s, adminActor, 'GET', new URL('http://local/api/repositories/r/roles'), {});
  assert.deepEqual(rView.skill_upgrades, []);

  // 2. Saved custom project `r2` stays pinned to v1 and reports an explicit skill_upgrades notice.
  const customCfg = roleConfiguration(s, 'r2');
  assert.equal(
    customCfg.roles.find(r => r.role_id === 'dev').skill_refs.find(i => i.skill_id === 'builtin:test-driven-development').version,
    1,
  );
  const upgrades = detectBuiltinSkillUpgrades(s, customCfg.roles);
  assert.equal(upgrades.length, 1);
  assert.equal(upgrades[0].skill_id, 'builtin:test-driven-development');
  assert.equal(upgrades[0].pinned_version, 1);
  assert.equal(upgrades[0].latest_version, 2);
  assert.deepEqual(upgrades[0].role_ids, ['dev', 'test']);

  const r2View = roleApi(s, { ...adminActor, repositoryIds: ['r2'] }, 'GET', new URL('http://local/api/repositories/r2/roles'), {});
  assert.equal(r2View.skill_upgrades.length, 1);

  // 3. One-click upgrade saves v2 cleanly and clears the upgrade notice.
  const upgradedRoles = customCfg.roles
    .filter(r => r.skill_refs.some(sr => sr.skill_id === 'builtin:test-driven-development'))
    .map(r => ({
      role_id: r.role_id,
      skill_refs: r.skill_refs.map(sr => sr.skill_id === 'builtin:test-driven-development'
        ? { skill_id: sr.skill_id, version: 2 }
        : { skill_id: sr.skill_id, version: sr.version }),
    }));
  saveConfiguration(s, 'r2', { expected_revision: customCfg.revision, roles: upgradedRoles }, 'admin');
  const r2After = roleApi(s, { ...adminActor, repositoryIds: ['r2'] }, 'GET', new URL('http://local/api/repositories/r2/roles'), {});
  assert.deepEqual(r2After.skill_upgrades, []);
  const devFiles = skillFiles(s, 'r2', resolveRole(s, 'r2', 'dev', 'task.request').snapshot.skills);
  assert.match(devFiles.find(f => f.path === 'defaults/test-driven-development/SKILL.md').content, /# TDD v2/);
});

test('service roles configure direct skill_ids, accept legacy skill_bundle_ids, and filter Feishu-only skills on Web console turns (#1555)', t => {
  const s = baseStore(t);
  serviceRoleStorage(s);

  const webDefault = resolveServiceRoleSkills(s, null, managementAssistant, 'web');
  assert.deepEqual(webDefault.skillIds, ['layered-ci-gates', 'public-board-customization', 'repository-bootstrap']);
  assert.deepEqual(webDefault.skills.map(sk => sk.slug), webDefault.skillIds);
  assert.match(readSkill({ path: 'repository-bootstrap/scripts/scaffold.mjs' }, webDefault).content, /function main\(/);
  assert.match(readSkill({ path: 'repository-bootstrap/templates/node-ts/.github/workflows/checks.yml' }, webDefault).content, /merge_group/);

  const feishuDefault = resolveServiceRoleSkills(s, null, managementAssistant, 'feishu');
  assert.deepEqual(feishuDefault.skillIds, ['layered-ci-gates', 'feishu-cards', 'public-board-customization', 'repository-bootstrap']);
  assert.deepEqual(feishuDefault.skills.map(sk => sk.slug), feishuDefault.skillIds);
  assert.match(readSkill({ path: 'feishu-cards/SKILL.md' }, feishuDefault).content, /feishu/i);
  assert.throws(() => readSkill({ path: 'feishu-cards/SKILL.md' }, webDefault), err => err.status === 400 && err.code === 'skill_file_not_found');

  const listBefore = listServiceRoles(s);
  assert.ok(listBefore.skills.some(sk => sk.id === 'feishu-cards' && sk.channels?.includes('feishu')));
  const mgmt = serviceRole(s, managementAssistant);
  const updated = updateServiceRole(s, 'admin', managementAssistant, { expected_revision: mgmt.revision, skill_ids: [] });
  assert.deepEqual(updated.skill_ids, []);
  assert.deepEqual(updated.effective_skill_ids, []);
  const rowEmpty = serviceRole(s, managementAssistant);
  const webEmpty = resolveServiceRoleSkills(s, parseStoredServiceSkillIds(rowEmpty.skill_ids, rowEmpty.skill_bundle_ids), managementAssistant, 'web');
  assert.deepEqual(webEmpty.skills, []);

  assert.throws(() => updateServiceRole(s, 'admin', managementAssistant, {
    expected_revision: updated.revision,
    skill_ids: ['non-existent-skill'],
  }), err => err.status === 400 && err.code === 'skill_not_found');

  // Legacy skill_bundle_ids input expands seamlessly into direct skill_ids.
  const viaLegacy = updateServiceRole(s, 'admin', managementAssistant, {
    expected_revision: updated.revision,
    skill_bundle_ids: ['dev-practices'],
  });
  assert.deepEqual(viaLegacy.skill_ids, ['test-driven-development', 'systematic-debugging']);

  const restored = updateServiceRole(s, 'admin', managementAssistant, { expected_revision: viaLegacy.revision, skill_ids: null });
  assert.equal(restored.skill_ids, null);
  assert.deepEqual(restored.effective_skill_ids, ['layered-ci-gates', 'feishu-cards', 'public-board-customization', 'repository-bootstrap']);
});

test('startup migration:1359 migrates legacy inline/repository bundles to library, backfills built-in bundles, preserves snapshots/revisions and leaves follows_default untouched', t => {
  const s = baseStore(t);
  s.run("INSERT INTO repositories VALUES('r_default','fixture/default','o','a')");
  s.run("INSERT INTO policies(repository_id,model_id,enabled) VALUES('r_default','m',1)");

  const looseFiles = [{ path: 'guide.md', content: 'Always verify DB migrations.', sha256: 'sha-loose', bytes: 28 }];
  const validMd = '---\nname: team-check\ndescription: Valid team checklist.\n---\n# Team Check\nRun lint.';
  const validFiles = [{ path: 'SKILL.md', content: validMd, sha256: 'sha-valid', bytes: Buffer.byteLength(validMd) }];
  const repoMd = '---\nname: repo-skill\ndescription: Pinned repo skill.\n---\n# Repo Skill\nFollow repo conventions.';
  const repoFiles = [{ path: '.agents/skills/repo-skill/SKILL.md', content: repoMd, sha256: 'sha-repo', bytes: Buffer.byteLength(repoMd) }];

  s.run('INSERT INTO skill_bundle_revisions VALUES(?,?,?,?,?,?,?)', 'r', 'loose-kit', 1, JSON.stringify({ type: 'inline', commit: null }), JSON.stringify(looseFiles), 'hash-loose', '2026-01-01T00:00:00Z');
  s.run('INSERT INTO skill_bundle_revisions VALUES(?,?,?,?,?,?,?)', 'r', 'valid-kit', 1, JSON.stringify({ type: 'inline', commit: null }), JSON.stringify(validFiles), 'hash-valid', '2026-01-01T00:00:00Z');
  s.run('INSERT INTO skill_bundle_revisions VALUES(?,?,?,?,?,?,?)', 'r', 'repo-kit', 1, JSON.stringify({ type: 'repository', path_root: '.agents/skills', commit: 'a'.repeat(40), paths: ['.agents/skills/repo-skill/SKILL.md'] }), JSON.stringify(repoFiles), 'hash-repo', '2026-01-01T00:00:00Z');

  const preConfig = {
    schema: 2,
    revision: 1,
    enabled: true,
    controller: { role: 'manager', entries: { development: true, request: true, review: true, actions: true } },
    skills: [
      { id: 'loose-kit', revision: 1, content_hash: 'hash-loose', source: { type: 'inline', commit: null }, files: [{ path: 'guide.md', sha256: 'sha-loose', bytes: 28 }] },
      { id: 'valid-kit', revision: 1, content_hash: 'hash-valid', source: { type: 'inline', commit: null }, files: [{ path: 'SKILL.md', sha256: 'sha-valid', bytes: Buffer.byteLength(validMd) }] },
      { id: 'repo-kit', revision: 1, content_hash: 'hash-repo', source: { type: 'repository', path_root: '.agents/skills', commit: 'a'.repeat(40), paths: ['.agents/skills/repo-skill/SKILL.md'] }, files: [{ path: '.agents/skills/repo-skill/SKILL.md', sha256: 'sha-repo', bytes: Buffer.byteLength(repoMd) }] },
    ],
    roles: [
      { role_id: 'manager', revision: 1, enabled: true, kind: 'controller', name: 'Manager', responsibility: 'Manage', persona_prompt: 'Manage', model_profile_ref: null, skill_bundle_ref: { id: 'valid-kit', revision: 1, content_hash: 'hash-valid' }, harness_ref: { id: 'pi', version: '1.4.0' }, permissions: normalizePermissions({}), environment_profile_ref: { id: 'control-session', version: '1.0.0' }, budget_policy_ref: { id: 'entry-default', version: '1.0.0' }, output_schema_ref: { id: 'delivery-nomination', version: '1.0.0' } },
      { role_id: 'dev', revision: 1, enabled: true, kind: 'writer', name: 'Developer', responsibility: 'Code', persona_prompt: 'Code', model_profile_ref: null, skill_bundle_ref: { id: 'loose-kit', revision: 1, content_hash: 'hash-loose' }, harness_ref: { id: 'pi', version: '1.4.0' }, permissions: normalizePermissions({}), environment_profile_ref: { id: 'task-workspace', version: '1.0.0' }, budget_policy_ref: { id: 'entry-default', version: '1.0.0' }, output_schema_ref: { id: 'entry-delivery', version: '1.0.0' } },
      { role_id: 'reviewer', revision: 1, enabled: true, kind: 'observer', name: 'Reviewer', responsibility: 'Review', persona_prompt: 'Review', model_profile_ref: null, skill_bundle_ref: { id: 'repo-kit', revision: 1, content_hash: 'hash-repo' }, harness_ref: { id: 'pi', version: '1.4.0' }, permissions: normalizePermissions({}), environment_profile_ref: { id: 'candidate-checkout', version: '1.0.0' }, budget_policy_ref: { id: 'entry-default', version: '1.0.0' }, output_schema_ref: { id: 'role-findings', version: '1.0.0' } },
      { role_id: 'qa', revision: 1, enabled: true, kind: 'evaluator', name: 'Independent QA', responsibility: 'QA', persona_prompt: 'QA', model_profile_ref: null, skill_bundle_ref: null, harness_ref: { id: 'pi', version: '1.4.0' }, permissions: normalizePermissions({}), environment_profile_ref: { id: 'evaluation-checkout', version: '1.0.0' }, budget_policy_ref: { id: 'entry-default', version: '1.0.0' }, output_schema_ref: { id: 'acceptance-verdict', version: '1.0.0' } },
    ],
  };
  const preConfigJson = JSON.stringify(preConfig);
  s.run("INSERT INTO settings VALUES('roles:r',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", preConfigJson);
  s.run('INSERT INTO role_config_revisions VALUES(?,?,?,?,?,?)', 'r', 1, preConfigJson, 'pre-hash', 'admin', '2026-01-01T00:00:00Z');
  const frozenSnapshot = JSON.stringify({ schema: 2, role_id: 'dev', frozen: true });
  s.run('INSERT INTO role_snapshots VALUES(?,?,?,?,?,?,?)', 'snap-legacy-1', 'r', 'dev', 1, 1, frozenSnapshot, '2026-01-01T00:00:00Z');
  const followMarker = JSON.stringify({ schema: 2, revision: 1, follows_default: true });
  s.run("INSERT INTO settings VALUES('roles:r_default',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", followMarker);

  s.run("DELETE FROM settings WHERE key='migration:1359:skill-bundles-v3'");
  migrateSkillsToLibraryV3(s);

  // 1. Historical role_snapshot and revision 1 are preserved byte-for-byte.
  assert.equal(s.get("SELECT snapshot FROM role_snapshots WHERE id='snap-legacy-1'").snapshot, frozenSnapshot);
  assert.equal(s.get("SELECT config FROM role_config_revisions WHERE repository_id='r' AND revision=1").config, preConfigJson);

  // 2. r_default stays untouched as follows_default.
  assert.equal(s.get("SELECT value FROM settings WHERE key='roles:r_default'").value, followMarker);

  // 3. Migrated custom project has revision 2 with library bundles + backfilled built-in bundles.
  const after = roleConfiguration(s, 'r');
  assert.equal(after.revision, 2);
  assert.equal(after.updated_by, 'migration:1359');
  const looseBundle = after.skills.find(b => b.id === 'loose-kit');
  assert.equal(looseBundle.source.type, 'library');
  assert.equal(looseBundle.source.migrated_needs_review, true);
  const validBundle = after.skills.find(b => b.id === 'valid-kit');
  assert.equal(validBundle.source.type, 'library');
  assert.equal(validBundle.source.migrated_needs_review, undefined);
  const repoBundle = after.skills.find(b => b.id === 'repo-kit');
  assert.equal(repoBundle.source.type, 'library');
  assert.ok(after.skills.some(b => b.id === 'planning' && b.origin === 'builtin'));
  assert.ok(after.skills.some(b => b.id === 'ci-gates' && b.origin === 'builtin'));
  assert.ok(after.skills.some(b => b.id === 'dev-practices' && b.origin === 'builtin'));

  assert.deepEqual(after.roles.find(r => r.role_id === 'manager').skill_bundle_refs.map(r => r.id), ['valid-kit', 'planning', 'ci-gates']);
  assert.deepEqual(after.roles.find(r => r.role_id === 'dev').skill_bundle_refs.map(r => r.id), ['loose-kit', 'ci-gates', 'dev-practices']);
  assert.deepEqual(after.roles.find(r => r.role_id === 'reviewer').skill_bundle_refs.map(r => r.id), ['repo-kit', 'ci-gates']);
  assert.deepEqual(after.roles.find(r => r.role_id === 'qa').skill_bundle_refs, []);

  const projectLib = listSkills(s, 'r', { include_builtin: false });
  assert.equal(projectLib.total, 3);

  // 4. Migration is strictly one-shot / idempotent.
  migrateSkillsToLibraryV3(s);
  assert.equal(roleConfiguration(s, 'r').revision, 2);

  // 5. Running migration:1555 flattens all bundles losslessly into direct skill_refs, preserves history, and produces a re-savable config.
  s.run("DELETE FROM settings WHERE key='migration:1555:direct-skill-refs'");
  migrateRoleBundlesToDirectSkillRefs(s);
  assert.equal(s.get("SELECT snapshot FROM role_snapshots WHERE id='snap-legacy-1'").snapshot, frozenSnapshot);
  assert.equal(s.get("SELECT config FROM role_config_revisions WHERE repository_id='r' AND revision=1").config, preConfigJson);
  assert.equal(s.get("SELECT value FROM settings WHERE key='roles:r_default'").value, followMarker);

  const flattened = roleConfiguration(s, 'r');
  assert.equal(flattened.revision, 3);
  assert.equal(flattened.updated_by, 'migration:1555');
  assert.deepEqual(flattened.skills, []);
  assert.deepEqual(
    flattened.roles.find(r => r.role_id === 'manager').skill_refs.map(ref => ref.slug),
    ['valid-kit', 'roadmap-decomposition', 'layered-ci-gates'],
  );
  assert.deepEqual(
    flattened.roles.find(r => r.role_id === 'dev').skill_refs.map(ref => ref.slug),
    ['loose-kit', 'layered-ci-gates', 'test-driven-development', 'systematic-debugging'],
  );
  assert.deepEqual(
    flattened.roles.find(r => r.role_id === 'reviewer').skill_refs.map(ref => ref.slug),
    ['repo-skill', 'layered-ci-gates'],
  );
  assert.deepEqual(flattened.roles.find(r => r.role_id === 'qa').skill_refs, []);
  assert.ok(flattened.roles.every(r => r.skill_bundle_ref === null && r.skill_bundle_refs.length === 0));

  // Idempotent on repeat and re-savable through saveConfiguration without errors.
  migrateRoleBundlesToDirectSkillRefs(s);
  assert.equal(roleConfiguration(s, 'r').revision, 3);
  const resaved = saveConfiguration(s, 'r', {
    expected_revision: 3,
    roles: [{ role_id: 'dev', responsibility: 'Edited after migration.' }],
  }, 'admin');
  assert.equal(resaved.revision, 4);
  assert.deepEqual(
    resaved.roles.find(r => r.role_id === 'dev').skill_refs.map(ref => ref.slug),
    ['loose-kit', 'layered-ci-gates', 'test-driven-development', 'systematic-debugging'],
  );

  // 6. Duplicate-slug conflict during flattening keeps first binding and records dropped skill_id@version in audit.
  const dupSkill = createConsoleSkill(s, 'r', {
    slug: 'layered-ci-gates',
    files: [{ path: 'SKILL.md', content: '---\nname: layered-ci-gates\ndescription: Custom override.\n---\n# Custom' }],
  }, 'admin');
  const conflictConfig = {
    ...resaved,
    revision: 5,
    skills: [
      { id: 'b-builtin', name: 'b-builtin', source: { type: 'library', items: [{ skill_id: 'builtin:layered-ci-gates', version: 1 }] } },
      { id: 'b-console', name: 'b-console', source: { type: 'library', items: [{ skill_id: dupSkill.skill.id, version: dupSkill.version.version }] } },
    ],
    roles: resaved.roles.map(r => r.role_id === 'dev'
      ? { ...r, skill_refs: [], skill_bundle_ref: { id: 'b-builtin' }, skill_bundle_refs: [{ id: 'b-builtin' }, { id: 'b-console' }] }
      : r),
  };
  s.run("UPDATE settings SET value=? WHERE key='roles:r'", JSON.stringify(conflictConfig));
  s.run("DELETE FROM settings WHERE key='migration:1555:direct-skill-refs'");
  migrateRoleBundlesToDirectSkillRefs(s);
  const afterConflict = roleConfiguration(s, 'r');
  assert.deepEqual(
    afterConflict.roles.find(r => r.role_id === 'dev').skill_refs.map(ref => ref.skill_id),
    ['builtin:layered-ci-gates'],
  );
  const conflictAudit = s.get("SELECT user_id, resource_id FROM audit WHERE action='roles.skill_refs_migration_conflicts' AND repository_id='r' ORDER BY id DESC LIMIT 1");
  assert.equal(conflictAudit?.user_id, 'migration:1555');
  assert.match(String(conflictAudit?.resource_id ?? ''), new RegExp(`dev:layered-ci-gates:${dupSkill.skill.id}@${dupSkill.version.version}`));
});

test('independent pre-upgrade regression: adding skill_bundle_ids column preserves ChannelServiceBindings.fence() byte-for-byte (#1359)', t => {
  const s = new Store(':memory:', randomBytes(32));
  t.after(() => s.close());
  identityStorage(s);
  channelStorage(s);
  serviceRoleStorage(s);

  // Construct a genuine pre-#1359 `channel_service_bindings` table WITHOUT `skill_bundle_ids`.
  s.db.exec(`
    DROP TABLE IF EXISTS channel_service_bindings;
    CREATE TABLE channel_service_bindings(
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL UNIQUE,
      service_role_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      principal_id TEXT NOT NULL UNIQUE,
      configured_by TEXT NOT NULL,
      participation TEXT NOT NULL DEFAULT 'mentions',
      enabled INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1,
      migrated_from TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      owner_id TEXT NOT NULL DEFAULT '',
      permissions TEXT,
      model_id TEXT,
      prompt TEXT,
      harness TEXT NOT NULL DEFAULT 'pi'
    );
  `);
  const now = Date.now();
  s.run("INSERT INTO users(id,username,password_hash,role,active) VALUES('p-owner','owner','hash','super_admin',1)");
  s.run("UPDATE principals SET authorization_revision=3 WHERE id='p-owner'");
  s.run("INSERT INTO principals(id,kind,authorization_revision,active) VALUES('p-group','service',7,1)");
  s.run(
    "INSERT INTO channel_connectors(id,provider,app_id,installation_tenant,bot_open_id,application_type,transport,credential_ref,enabled,revision,created_at) VALUES('conn-1','feishu','cli_1','t1','ou_bot','self_built','websocket','cred-1',1,1,?)",
    now,
  );
  s.run(
    "INSERT INTO channel_chats(id,provider,app_id,installation_tenant,chat_id,chat_type,connector_id,state,revision,context_revision,created_at,last_received_at) VALUES('chat-1','feishu','cli_1','t1','oc_1','group','conn-1','active',1,5,?,?)",
    now, now,
  );
  const perms = normalizePermissions({ github_issues: 'read', github_pull_requests: 'read', project_tasks: 'read' }, true);
  s.run(
    `INSERT INTO channel_service_bindings(id,chat_id,service_role_id,scope,principal_id,configured_by,participation,enabled,revision,migrated_from,created_at,updated_at,owner_id,permissions,model_id,prompt,harness)
     VALUES('bind-1','chat-1','group-assistant','repositories','p-group','p-owner','mentions',1,4,NULL,?,?,'p-owner',?,NULL,'Custom group prompt','pi')`,
    now, now,
    JSON.stringify(perms),
  );
  s.run(
    `INSERT INTO scoped_grants(id,principal_id,tenant_id,project_id,scope,role,capabilities,source,grantor_id,policy,evidence,verified_at)
     VALUES('grant-1','p-group','t1','repo-1','project','service','["tasks.read"]','explicit_delegation','p-owner','channel_service_binding','channel:chat-1',?)`,
    now,
  );
  s.run("INSERT INTO settings VALUES('channel_service_bindings_migrated','2026-01-01T00:00:00Z') ON CONFLICT(key) DO NOTHING");
  s.run("INSERT INTO settings VALUES('migration:1249:group-assistant-inline','2026-01-01T00:00:00Z') ON CONFLICT(key) DO NOTHING");

  // Independently compute the pre-#1359 fence formula before serviceBindingStorage alters the schema.
  const expectedFence = digest(JSON.stringify({
    context: 5,
    binding: ['bind-1', 4, 1, 7],
    role: ['group-assistant', 1, JSON.stringify(perms)],
    grants: [['grant-1', 3]],
  }));
  const bindings = new ChannelServiceBindings(s, new ChannelEmployees(s));
  const beforeUpgradeFence = bindings.fence('chat-1');
  assert.equal(beforeUpgradeFence, expectedFence, 'pre-upgrade fence matches independent SHA-256 formula');

  serviceBindingStorage(s);

  const row = s.get("SELECT * FROM channel_service_bindings WHERE chat_id='chat-1'");
  assert.equal(row.revision, 4, 'untouched binding revision must not change on schema upgrade');
  assert.equal(row.skill_ids, null, 'existing binding defaults to NULL (follows built-in group defaults)');
  assert.equal(row.skill_bundle_ids, null, 'legacy column remains NULL on untouched upgraded binding');

  const actualFence = bindings.fence('chat-1');
  assert.equal(actualFence, expectedFence, 'ChannelServiceBindings.fence() must remain byte-for-byte identical after upgrading schema');

  // Legacy saved skill_bundle_ids expands seamlessly to direct skill_ids without bumping revision or fence.
  s.run("UPDATE channel_service_bindings SET skill_bundle_ids=? WHERE chat_id='chat-1'", JSON.stringify(['ci-gates', 'feishu-cards']));
  const expandedView = bindings.view(s.get("SELECT * FROM channel_service_bindings WHERE chat_id='chat-1'"));
  assert.deepEqual(expandedView.skill_ids, ['layered-ci-gates', 'feishu-cards']);
  assert.equal(bindings.fence('chat-1'), expectedFence);
});

test('legacy repository-assistant binding keeps default feishu-cards and conflicting inline bundle paths are rejected (#1359, #1555)', t => {
  const s = baseStore(t);

  // 1. Untouched pre-#1249 group binding carrying legacy `repository-assistant` service_role_id with NULL skill_ids.
  assert.deepEqual(defaultServiceRoleSkillSlugs('repository-assistant'), ['feishu-cards']);
  const legacyGroupSkills = resolveServiceRoleSkills(s, null, 'repository-assistant', 'feishu');
  assert.deepEqual(legacyGroupSkills.skillIds, ['feishu-cards']);
  assert.deepEqual(legacyGroupSkills.skills.map(sk => sk.slug), ['feishu-cards']);
  assert.ok(legacyGroupSkills.files.some(f => f.path === 'feishu-cards/SKILL.md'));
  assert.ok(!legacyGroupSkills.files.some(f => f.path.endsWith('LICENSE')));

  // 2. Two bound legacy inline bundles with conflicting content at the same path (`SKILL.md`) are rejected at save time.
  const cfg = roleConfiguration(s, 'r');
  assert.throws(
    () => saveConfiguration(s, 'r', {
      expected_revision: cfg.revision,
      skills: [
        { id: 'legacy-a', source: { type: 'inline', files: [{ path: 'SKILL.md', content: '# Bundle A\n' }] } },
        { id: 'legacy-b', source: { type: 'inline', files: [{ path: 'SKILL.md', content: '# Bundle B\n' }] } },
      ],
      roles: [{ role_id: 'dev', skill_bundle_refs: [{ id: 'legacy-a' }, { id: 'legacy-b' }] }],
    }, 'admin'),
    err => err?.status === 400 && err?.code === 'skill_version_conflict',
  );
});
