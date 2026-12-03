import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js'];
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...(node.children || []).flatMap(textOf)].join(' ');

function sampleBoardPayload(overrides = {}) {
  return {
    board: {
      enabled: true,
      enabled_explicit: true,
      state: 'published',
      url: 'https://boards.example.com/boards/acme/alpha/',
      installed: true,
      private: false,
      last_collected_at: Date.parse('2026-12-03T10:00:00Z'),
      last_error: null,
      revision: 3,
      updated_at: '2026-12-03T10:00:00Z',
      updated_by: 'u-admin',
      config: {
        title_label: '社区测试',
        stale_days: 20,
        review_sla_days: 4,
        pr_idle_days: 10,
        branch_lines: [{ key: 'release-1', ref: 'release/1.0' }],
        internal_contributors: ['alice', 'bob'],
        builtin_tabs: [
          { id: 'overview', enabled: true },
          { id: 'issues', enabled: true },
          { id: 'prs', enabled: false },
          { id: 'ci', enabled: true },
        ],
      },
    },
    board_origin: {
      origin: 'https://boards.example.com',
      source: 'console',
      saved_origin: 'https://boards.example.com',
      checked_at: '2026-12-03T09:00:00Z',
      deployment_origin: null,
      console_origin: 'https://bot.example.com',
    },
    can_configure: true,
    can_toggle_visibility: true,
    limits: {
      title_label_max: 64,
      stale_days: [1, 3650],
      review_sla_days: [1, 365],
      pr_idle_days: [1, 3650],
      max_branch_lines: 20,
      max_internal_contributors: 500,
    },
    ...overrides,
  };
}

test('project board UI maps server error codes cleanly and parses contributor lists', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  assert.match(page.run(`projectBoardErrorMessage({ code: 'board_config_revision_conflict' })`), /版本已变化/);
  assert.match(page.run(`projectBoardErrorMessage({ code: 'at_least_one_tab_required' })`), /至少需要保留 1 个/);
  assert.match(page.run(`projectBoardErrorMessage({ code: 'duplicate_branch_line_key' })`), /标识符不能重复/);
  assert.match(page.run(`accessOriginError({ code: 'board_origin_must_differ_from_console' })`), /不同的主机名/);
  assert.deepEqual(
    Array.from(page.run(`parseProjectBoardContributors('alice, bob\\nALICE，charlie  dave')`)),
    ['alice', 'bob', 'charlie', 'dave'],
  );
});

test('project board UI enforces role visibility boundaries for super_admin, project_admin, and read-only viewers', async () => {
  const renderFor = async (role, overrides) => {
    const payload = sampleBoardPayload(overrides);
    const page = loadConsole(scripts, (method, path) => {
      if (method === 'GET' && path === '/api/repositories/101/board') return [200, payload];
      return [200, {}];
    });
    page.run(`
      me = { id: 'u-1', role: ${JSON.stringify(role)}, csrf_token: 'csrf' };
      current = { id: '101', canConfigure: ${JSON.stringify(payload.can_configure)}, repository: { id: '101', full_name: 'acme/alpha' }, section: 'board' };
    `);
    const nodes = page.run(`(() => { const out = projectBoardSection(); $('project-page').replaceChildren(...out); return out; })()`);
    await settle();
    return nodes[0];
  };

  // Super admin sees visibility toggle, manual collect, and editable form.
  const superRoot = await renderFor('super_admin', { can_configure: true, can_toggle_visibility: true });
  const superText = textOf(superRoot);
  assert.match(superText, /关闭公开看板/);
  assert.match(superText, /立即重新采集/);
  assert.match(superText, /保存看板配置/);
  assert.match(superText, /https:\/\/boards\.example\.com\/boards\/acme\/alpha\//);
  assert.equal(superRoot.querySelector('fieldset').disabled, false);

  // Project admin does NOT see visibility toggle or super-admin settings link, but can edit config & collect.
  const memberRoot = await renderFor('project_admin', {
    can_configure: true,
    can_toggle_visibility: false,
    board_origin: { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null, console_origin: null },
  });
  const memberText = textOf(memberRoot);
  assert.doesNotMatch(memberText, /关闭公开看板|开启公开看板/);
  assert.doesNotMatch(memberText, /前往「全局设置/);
  assert.match(memberText, /公开可见性开关由平台超级管理员管理/);
  assert.match(memberText, /立即重新采集/);
  assert.match(memberText, /保存看板配置/);
  assert.equal(memberRoot.querySelector('fieldset').disabled, false);

  // Read-only viewer sees disabled form and no save/collect buttons.
  const roRoot = await renderFor('project_member', { can_configure: false, can_toggle_visibility: false });
  const roText = textOf(roRoot);
  assert.doesNotMatch(roText, /关闭公开看板|开启公开看板|立即重新采集|保存看板配置/);
  assert.match(roText, /仅有只读权限/);
  assert.equal(roRoot.querySelector('fieldset').disabled, true);
});
