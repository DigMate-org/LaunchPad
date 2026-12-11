// Console sandbox tests for the experimental skill-candidate surface (static/project/skill-candidates.js).
//
// The red line under test: the default-off flag keeps the console byte-identical with its pre-flag
// layout — no candidates tab, no candidate view, and not a single request to a candidate endpoint —
// while the persistent toggle card stays reachable for super admins (it is the only way back in).
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js'];
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');
const walk = (node, visit) => { visit(node); for (const child of node.children || []) walk(child, visit); };
const findByTestId = (node, testid) => {
  let hit = null;
  walk(node, current => { if (!hit && current.dataset?.testid === testid) hit = current; });
  return hit;
};

const sampleSkills = [
  { id: 'console:101:deploy-ops', slug: 'deploy-ops', name: '部署运维', origin: 'console', latest_version: 2 },
  { id: 'builtin:pr-checklist', slug: 'pr-checklist', name: 'PR 检查清单', origin: 'builtin', latest_version: 1 },
];
const sampleCandidates = [
  { id: 'cand-1', repository_id: '101', skill_id: 'console:101:deploy-ops', slug: 'deploy-ops', skill_origin: 'console',
    base_version_id: 'console:101:deploy-ops@2', base_version: 2, name: '部署运维', description: '提案描述',
    status: 'draft', rejection_reason: null, file_count: 1, total_bytes: 120, content_hash: 'ab'.repeat(32),
    created_at: '2026-12-10T00:00:00Z', created_by: 'u-1', updated_at: '2026-12-10T00:00:00Z', updated_by: 'u-1' },
];

function adminConsole({ flagOn = false, hash = '#/projects/101/admin', onApi = null } = {}) {
  const calls = [];
  const page = loadConsole(scripts, (method, path, body) => {
    calls.push({ method, path, body });
    const custom = onApi?.(method, path, body);
    if (custom) return custom;
    if (method === 'GET' && path === '/api/repositories/101/board') return [200, { board: { enabled: false, installed: true }, board_origin: {} }];
    if (method === 'GET' && path === '/api/users') return [200, { users: [] }];
    if (method === 'GET' && path === '/api/project-admin-assignments') return [200, { assignments: [], organization_assignments: [], organizations: [] }];
    if (method === 'GET' && path.startsWith('/api/tasks?')) return [200, { summary: { active: 0 } }];
    return [200, {}];
  });
  page.run(`
    me = { id: 'u-1', role: 'super_admin', csrf_token: 'csrf'${flagOn ? ', eval_skill_candidates_ui: true' : ''} };
    current = { id: '101', section: 'admin', repository: { id: '101', full_name: 'acme/alpha', owner_id: 'owner-1' },
      policy: { enabled: 1 }, account: null, installed: null, environment: null, rules: null };
    renderToken = 1;
    location.hash = ${JSON.stringify(hash)};
  `);
  return { page, calls };
}

const drawAdmin = page => page.run(`(() => { const out = projectAdminSection(); $('project-page').replaceChildren(...out); return out; })()`);

test('flag off: the super-admin page keeps its baseline tabs, never asks a candidate endpoint, and the toggle card stays reachable', async () => {
  const { page, calls } = adminConsole({ flagOn: false });
  assert.equal(page.run('skillCandidatesUiEnabled()'), false);
  const nodes = drawAdmin(page);
  const root = page.run("$('project-page')");
  const testIds = nodes[0].querySelectorAll('[data-testid]').map(node => node.getAttribute('data-testid'));
  assert.deepEqual(
    testIds.filter(id => id.startsWith('admin-tab-')),
    ['admin-tab-controls', 'admin-tab-compute', 'admin-tab-ssh'],
  );
  // The toggle card is the only addition and carries the experimental badge plus the risk note.
  const flagCard = findByTestId(root, 'admin-skill-candidates-flag');
  assert.ok(flagCard, 'the toggle card stays reachable while off');
  assert.match(textOf(flagCard), /实验版 · 研发中/);
  assert.match(textOf(flagCard), /已关闭（默认关闭）/);
  assert.match(textOf(flagCard), /latest_version/);
  assert.equal(findByTestId(root, 'admin-skill-candidates'), null);
  await settle();
  assert.deepEqual(calls.filter(call => call.path.includes('/candidates')).map(call => call.path), []);
});

test('flag off: a stale ?tab=skill-candidates address falls back to the controls tab without candidate content', () => {
  const { page } = adminConsole({ flagOn: false, hash: '#/projects/101/admin?tab=skill-candidates' });
  const nodes = drawAdmin(page);
  const root = page.run("$('project-page')");
  assert.equal(nodes[0].querySelector('[aria-current=page]')?.getAttribute('data-testid'), 'admin-tab-controls');
  assert.equal(findByTestId(root, 'admin-skill-candidates'), null);
});

test('flag on: the candidates tab renders with the experimental banner, the skill picker and the list', async () => {
  const { page, calls } = adminConsole({
    flagOn: true,
    hash: '#/projects/101/admin?tab=skill-candidates',
    onApi: (method, path) => {
      if (method === 'GET' && path === '/api/repositories/101/skills?limit=100') return [200, { skills: sampleSkills, total: 2, next_offset: null }];
      if (method === 'GET' && path.startsWith('/api/repositories/101/skills/console%3A101%3Adeploy-ops/candidates')) {
        return [200, { skill_id: 'console:101:deploy-ops', candidates: sampleCandidates, total: 1, next_offset: null }];
      }
      return null;
    },
  });
  const nodes = drawAdmin(page);
  assert.equal(nodes[0].querySelector('[aria-current=page]')?.getAttribute('data-testid'), 'admin-tab-skill-candidates');
  const root = page.run("$('project-page')");
  const tab = findByTestId(root, 'admin-skill-candidates');
  assert.ok(tab);
  assert.match(textOf(tab), /实验版 · 研发中/);
  await settle();
  // The picker auto-selects its first skill and the work area lists that skill's candidates.
  const listing = textOf(findByTestId(root, 'admin-skill-candidates-list'));
  assert.ok(listing.includes('部署运维'), 'candidate name renders');
  assert.ok(listing.includes('草稿'), 'status label renders');
  assert.ok(listing.includes('v2'), 'baseline version renders');
  const listCall = calls.find(call => call.path.includes('/candidates?'));
  assert.match(listCall.path, /skills\/console%3A101%3Adeploy-ops\/candidates/);
  assert.match(listCall.path, /status=|limit=50/);
});
