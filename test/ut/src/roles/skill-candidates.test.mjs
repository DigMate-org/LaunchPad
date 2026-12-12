// Unit tests for the skill-candidate scope gate and the draft lifecycle (src/roles/skill-candidates.ts).
//
// The three-level scope is the security boundary later knives build on, so these tests pin the
// whole matrix as pure functions: only `.agents/skills/<slug>/**` classifies editable, sibling
// skill directories stay readonly, and everything else (platform source, eval assets, `.github/`,
// traversal or absolute paths) is hardcoded no_access with no configuration input to widen it.
// The draft state machine is pinned together with its audit trail: created and withdrawn are the
// only reachable transitions, and every transition writes a skill_candidate_events row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import {
  classifySkillCandidatePath,
  createSkillCandidate,
  getSkillCandidate,
  listSkillCandidates,
  listSkillCandidateEvents,
  validateSkillCandidateProposal,
  withdrawSkillCandidate,
} from '../../../../dist/roles/skill-candidates.js';
import { createConsoleSkill, getSkill } from '../../../../dist/roles/skill-library.js';

const SLUG = 'deploy-ops';

function skillMd(name = SLUG, description = 'Deploy runbook skill.') {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# Body\n`;
}

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'skill-candidates-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'control.sqlite');
}

function seedStore(t) {
  const store = fixtureStore(database(t), randomBytes(32));
  t.after(() => store.close());
  store.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES(?,?,?,'{}',?)", 'acct-1', 'acct', 'github_app', new Date().toISOString());
  store.run('INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', '101', 'acme/alpha', 'owner-1', 'acct-1');
  const created = createConsoleSkill(store, '101', { slug: SLUG, files: [{ path: 'SKILL.md', content: skillMd() }] }, 'seeder');
  return { store, skillId: created.skill.id, latestVersion: created.skill.latest_version };
}

const outOfScopeMatrix = [
  ['platform source', 'src/server.ts'],
  ['platform package manifest', 'package.json'],
  ['sibling skill directory', '.agents/skills/other-skill/SKILL.md'],
  ['eval assets', 'test/eval/proposal.json'],
  ['scorer assets', 'test/ut/src/eval/eval-scoring.test.mjs'],
  ['github workflows', '.github/workflows/ci.yml'],
  ['rules directory', '.agents/rules/review.md'],
  ['docs', 'docs/design/evaluation-and-rsi.md'],
  ['skill root itself, not a file inside it', '.agents/skills/deploy-ops'],
  ['uppercase prefix escape', '.AGENTS/skills/deploy-ops/SKILL.md'],
];

test('scope classification pins the three-level matrix for one skill slug', () => {
  assert.equal(classifySkillCandidatePath(SLUG, '.agents/skills/deploy-ops/SKILL.md'), 'editable');
  assert.equal(classifySkillCandidatePath(SLUG, '.agents/skills/deploy-ops/references/runbook.md'), 'editable');
  assert.equal(classifySkillCandidatePath(SLUG, '.agents/skills/deploy-ops/scripts/run.sh'), 'editable');
  // Sibling skills are readable context, never writable.
  assert.equal(classifySkillCandidatePath(SLUG, '.agents/skills/other-skill/SKILL.md'), 'readonly');
  assert.equal(classifySkillCandidatePath(SLUG, '.agents/skills/other-skill/references/deep.md'), 'readonly');
  // Everything else is hardcoded no_access, for every location a proposal could try to reach.
  for (const [, path] of outOfScopeMatrix.filter(([label]) => !label.includes('sibling'))) {
    assert.equal(classifySkillCandidatePath(SLUG, path), 'no_access', path);
  }
  // NoAccess is not loosened by a differently-spelled slug, and the slug itself is validated.
  assert.equal(classifySkillCandidatePath(SLUG, '.agents/skills/deploy-ops/../other-skill/SKILL.md'), 'no_access');
});

test('proposal validation rejects every out-of-scope class with skill_candidate_invalid_scope', () => {
  for (const [label, path] of outOfScopeMatrix) {
    try {
      validateSkillCandidateProposal(SLUG, [{ path, content: 'x' }]);
      assert.fail(`${label} (${path}) was expected to be rejected`);
    } catch (error) {
      assert.equal(error.code, 'skill_candidate_invalid_scope', `${label} (${path}) must fail with skill_candidate_invalid_scope, got ${error.code}`);
      assert.equal(error.status, 400);
      assert.equal(error.field, 'files[0].path');
    }
  }
});

test('proposal validation keeps traversal, absolute and unsafe paths out with the file-level error', () => {
  for (const path of ['.agents/skills/deploy-ops/../../../src/server.ts', '/etc/passwd', '.agents/skills/deploy-ops/a//b.md', '.agents/skills/deploy-ops/./x.md']) {
    assert.throws(() => validateSkillCandidateProposal(SLUG, [{ path, content: 'x' }]), /invalid_skill_file/, path);
  }
});

test('a legal proposal validates against the full skill-library contract', () => {
  const proposal = validateSkillCandidateProposal(SLUG, [
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd() },
    { path: `.agents/skills/${SLUG}/references/runbook.md`, content: '# Runbook\n' },
  ]);
  assert.deepEqual(proposal.files.map(file => file.path), [`.agents/skills/${SLUG}/SKILL.md`, `.agents/skills/${SLUG}/references/runbook.md`]);
  assert.equal(proposal.name, SLUG);
  assert.equal(proposal.file_count, 2);
  assert.equal(proposal.total_bytes, Buffer.byteLength(skillMd()) + Buffer.byteLength('# Runbook\n'));
  // Deterministic identity: the same proposal always yields the same hash.
  const again = validateSkillCandidateProposal(SLUG, [
    { path: `.agents/skills/${SLUG}/references/runbook.md`, content: '# Runbook\n' },
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd() },
  ]);
  assert.equal(again.content_hash, proposal.content_hash);
  assert.throws(() => validateSkillCandidateProposal(SLUG, [
    { path: `.agents/skills/${SLUG}/notes.md`, content: 'no SKILL.md' },
  ]), /invalid_skill_frontmatter/);
  assert.throws(() => validateSkillCandidateProposal(SLUG, [
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: '---\nname: x\ndescription: y\n---\n\nno secret guard', path2: 'x' },
  ]), /unknown_field/);
});

test('the feature switch never widens the scope boundary: no_access stays no_access while enabled', t => {
  const { store } = seedStore(t);
  store.run("INSERT INTO settings VALUES('eval.skill_candidates_ui','1') ON CONFLICT(key) DO UPDATE SET value='1'");
  assert.throws(
    () => validateSkillCandidateProposal(SLUG, [{ path: 'src/server.ts', content: 'x' }]),
    /skill_candidate_invalid_scope/,
  );
  assert.equal(classifySkillCandidatePath(SLUG, '.github/workflows/ci.yml'), 'no_access');
});

test('draft lifecycle: create, list with status filter, withdraw, and the audit trail', t => {
  const { store, skillId, latestVersion } = seedStore(t);
  const before = getSkill(store, '101', skillId, { include_content: false }).skill.latest_version;

  const created = createSkillCandidate(store, '101', skillId, {
    files: [{ path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd(SLUG, 'Proposed v2.') }],
  }, 'admin-1');
  assert.equal(created.status, 'draft');
  assert.equal(created.skill_id, skillId);
  assert.equal(created.slug, SLUG);
  assert.equal(created.base_version, latestVersion);
  assert.equal(created.base_version_id, `${skillId}@${latestVersion}`);
  assert.deepEqual(created.files.map(file => file.path), [`.agents/skills/${SLUG}/SKILL.md`]);
  assert.ok(created.files[0].content.includes('Proposed v2.'));
  // The library is untouched: a candidate is a proposal, latest_version stays as it was.
  assert.equal(getSkill(store, '101', skillId, { include_content: false }).skill.latest_version, before);

  const events = listSkillCandidateEvents(store, '101', skillId, created.id);
  assert.deepEqual(events.map(event => [event.event, event.from_status, event.to_status]), [['created', null, 'draft']]);

  assert.equal(listSkillCandidates(store, '101', skillId).total, 1);
  assert.equal(listSkillCandidates(store, '101', skillId, { status: 'draft' }).total, 1);
  assert.equal(listSkillCandidates(store, '101', skillId, { status: 'rejected' }).total, 0);
  // Reserved states are valid filters (empty today); unknown ones are rejected.
  assert.equal(listSkillCandidates(store, '101', skillId, { status: 'evaluating' }).total, 0);
  assert.throws(() => listSkillCandidates(store, '101', skillId, { status: 'archived' }), /invalid_skill_candidate_status/);

  const withdrawn = withdrawSkillCandidate(store, '101', skillId, created.id, { reason: 'superseded by a newer proposal' }, 'admin-1');
  assert.equal(withdrawn.status, 'rejected');
  assert.equal(withdrawn.rejection_reason, 'superseded by a newer proposal');
  const eventsAfter = listSkillCandidateEvents(store, '101', skillId, created.id);
  assert.deepEqual(eventsAfter.map(event => event.event), ['created', 'withdrawn']);
  assert.deepEqual(eventsAfter[1].from_status, 'draft');
  assert.deepEqual(eventsAfter[1].to_status, 'rejected');

  // Rejected is terminal in this stage: no further transition, and the reason is required.
  assert.throws(() => withdrawSkillCandidate(store, '101', skillId, created.id, { reason: 'again' }, 'admin-1'), /skill_candidate_not_draft/);
  assert.equal(listSkillCandidates(store, '101', skillId, { status: 'rejected' }).total, 1);
  assert.equal(getSkill(store, '101', skillId, { include_content: false }).skill.latest_version, before);

  const audits = store.all("SELECT action FROM audit WHERE action LIKE 'skill_candidate%' ORDER BY rowid").map(row => row.action);
  assert.deepEqual(audits, ['skill_candidate.created', 'skill_candidate.withdrawn']);
});

test('withdraw requires a reason and candidates stay scoped to their skill and project', t => {
  const { store, skillId } = seedStore(t);
  const created = createSkillCandidate(store, '101', skillId, {
    files: [{ path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd() }],
  }, 'admin-1');
  assert.throws(() => withdrawSkillCandidate(store, '101', skillId, created.id, {}, 'admin-1'), /invalid_skill_candidate_reason/);
  assert.throws(() => withdrawSkillCandidate(store, '101', skillId, created.id, { reason: '' }, 'admin-1'), /invalid_skill_candidate_reason/);
  assert.throws(() => withdrawSkillCandidate(store, '101', skillId, created.id, { reason: 'x'.repeat(1001) }, 'admin-1'), /invalid_skill_candidate_reason/);
  // Cross-project and cross-skill reads find nothing: another project gets a 404 for the invisible
  // skill itself, and the candidate lookup is pinned to (repository, skill, candidate) all matching.
  assert.throws(() => listSkillCandidates(store, '201', skillId), /skill_not_found/);
  assert.throws(() => getSkillCandidate(store, '201', skillId, created.id), /skill_candidate_not_found/);
  assert.throws(() => getSkillCandidate(store, '101', skillId, 'missing-candidate'), /skill_candidate_not_found/);
});

test('candidate creation rejects unknown skills and pins file count and size caps', t => {
  const { store, skillId } = seedStore(t);
  assert.throws(() => createSkillCandidate(store, '101', 'console:101:missing', { files: [{ path: `.agents/skills/x/SKILL.md`, content: skillMd('x') }] }, 'admin-1'), /skill_not_found/);
  assert.throws(() => createSkillCandidate(store, '101', 'not-an-id', { files: [] }, 'admin-1'), /invalid_skill_id/);

  // 256 files ride the library cap (SKILL_MAX_FILES); 257 fail.
  const many = Array.from({ length: 257 }, (_, i) => ({
    path: `.agents/skills/${SLUG}/references/note-${i}.md`, content: `# Note ${i}\n`,
  }));
  many[0] = { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd() };
  assert.throws(() => createSkillCandidate(store, '101', skillId, { files: many }, 'admin-1'), /too_many_skill_files/);

  const large = [
    { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd() },
    { path: `.agents/skills/${SLUG}/references/big.md`, content: 'A'.repeat(512 * 1024 + 1) },
  ];
  assert.throws(() => createSkillCandidate(store, '101', skillId, { files: large }, 'admin-1'), /skill_file_too_large/);

  // A legal 256-file proposal still fits, and out-of-scope attempts leave an audit event.
  const ok = Array.from({ length: 256 }, (_, i) => ({
    path: `.agents/skills/${SLUG}/references/note-${i}.md`, content: `# Note ${i}\n`,
  }));
  ok[0] = { path: `.agents/skills/${SLUG}/SKILL.md`, content: skillMd() };
  const candidate = createSkillCandidate(store, '101', skillId, { files: ok }, 'admin-1');
  assert.equal(candidate.file_count, 256);

  try {
    createSkillCandidate(store, '101', skillId, { files: [{ path: '.github/workflows/steal.yml', content: 'x' }] }, 'admin-1');
    assert.fail('out-of-scope proposal was expected to be rejected');
  } catch (error) {
    assert.equal(error.code, 'skill_candidate_invalid_scope');
  }
  const audits = store.all("SELECT action FROM audit WHERE action LIKE 'skill_candidate%' ORDER BY rowid").map(row => row.action);
  assert.deepEqual(audits, ['skill_candidate.created', 'skill_candidate.scope_rejected']);
});
