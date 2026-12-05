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
  assert.match(page.run(`projectBoardErrorMessage({ code: 'board_origin_required' })`), /公开看板独立域名/);
  assert.match(page.run(`projectBoardErrorMessage({ code: 'at_least_one_tab_required' })`), /至少需要保留 1 个/);
  assert.match(page.run(`projectBoardErrorMessage({ code: 'duplicate_branch_line_key' })`), /标识符不能重复/);
  assert.match(page.run(`accessOriginError({ code: 'board_origin_must_differ_from_console' })`), /不同的主机名/);
  assert.deepEqual(
    Array.from(page.run(`parseProjectBoardContributors('alice, bob\\nALICE，charlie  dave')`)),
    ['alice', 'bob', 'charlie', 'dave'],
  );
});

test('project board UI isolates super-admin visibility toggle into admin card and keeps ordinary project tab role-clean', async () => {
  const renderFor = async (role, overrides, mode = 'project') => {
    const payload = sampleBoardPayload(overrides);
    const page = loadConsole(scripts, (method, path) => {
      if (method === 'GET' && path === '/api/repositories/101/board') return [200, payload];
      return [200, {}];
    });
    const section = mode === 'admin' ? 'admin' : 'members';
    page.run(`
      me = { id: 'u-1', role: ${JSON.stringify(role)}, csrf_token: 'csrf' };
      current = { id: '101', canConfigure: ${JSON.stringify(payload.can_configure)}, repository: { id: '101', full_name: 'acme/alpha' }, section: ${JSON.stringify(section)} };
    `);
    const nodes = page.run(mode === 'admin'
      ? `(() => { const out = [adminBoardVisibilityCard()]; $('project-page').replaceChildren(...out); return out; })()`
      : `(() => { const out = projectBoardSection({ showVisibilityToggle: false }); $('project-page').replaceChildren(...out); return out; })()`);
    await settle();
    return nodes[0];
  };

  // Super admin sees visibility toggle and independent-origin settings link exclusively in #/projects/:id/admin.
  // When no independent board origin is configured: turning OFF remains enabled, while turning ON is disabled with clear hint.
  const adminRoot = await renderFor('super_admin', {
    can_configure: true,
    can_toggle_visibility: true,
    board: { ...sampleBoardPayload().board, state: 'origin_required', url: null },
    board_origin: { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null, console_origin: null },
  }, 'admin');
  const adminText = textOf(adminRoot);
  assert.match(adminText, /关闭公开看板/);
  assert.match(adminText, /待配置独立看板域名/);
  assert.match(adminText, /前往「全局设置/);
  const findBtn = (node, label) => {
    if (node.tagName === 'BUTTON' && node.textContent.trim() === label) return node;
    for (const c of node.children || []) { const hit = findBtn(c, label); if (hit) return hit; }
    return null;
  };
  assert.equal(findBtn(adminRoot, '关闭公开看板')?.disabled, false);

  const adminOffNoOrigin = await renderFor('super_admin', {
    can_configure: true,
    can_toggle_visibility: true,
    board: { ...sampleBoardPayload().board, enabled: false, state: 'off', url: null },
    board_origin: { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null, console_origin: null },
  }, 'admin');
  assert.equal(findBtn(adminOffNoOrigin, '开启公开看板')?.disabled, true);

  // Ordinary project board tab (members?tab=board) has NO visibility toggle and NO super-admin nagging banner for project_admin or super_admin.
  // Without independent board origin, manual collect is disabled while basic config remains editable.
  const memberRoot = await renderFor('project_admin', {
    can_configure: true,
    can_toggle_visibility: false,
    board: { ...sampleBoardPayload().board, state: 'origin_required', url: null },
    board_origin: { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null, console_origin: null },
  }, 'project');
  const memberText = textOf(memberRoot);
  assert.doesNotMatch(memberText, /关闭公开看板|开启公开看板/);
  assert.doesNotMatch(memberText, /前往「全局设置/);
  assert.doesNotMatch(memberText, /公开可见性开关由平台超级管理员管理/);
  assert.match(memberText, /立即重新采集/);
  assert.equal(findBtn(memberRoot, '立即重新采集')?.disabled, true);
  assert.match(memberText, /保存看板配置/);
  assert.equal(memberRoot.querySelector('fieldset').disabled, false);

  // Read-only viewer sees disabled form and no save/collect buttons.
  const roRoot = await renderFor('project_member', { can_configure: false, can_toggle_visibility: false }, 'project');
  const roText = textOf(roRoot);
  assert.doesNotMatch(roText, /关闭公开看板|开启公开看板|立即重新采集|保存看板配置/);
  assert.match(roText, /仅有只读权限/);
  assert.equal(roRoot.querySelector('fieldset').disabled, true);
});

test('project board UI renders project board scripts card and custom static-site tabs manager without legacy templates or version history', async () => {
  const sampleExt = {
    id: 'ext-1',
    repository_id: '101',
    slug: 'docs',
    title: '项目文档',
    sort_order: 10,
    enabled: true,
    command: 'bash "$BOARD_SCRIPTS_DIR/build.sh"',
    output_dir: 'dist',
    routing_mode: 'spa',
    revision: 4,
    triggers: {
      webhooks: [{ event: 'push', branch: 'main', paths: ['docs/**'] }],
      schedule: { cron: '30 2 * * *', timezone: 'Asia/Shanghai' },
      cooldown_ms: 300000,
    },
    runtime: {
      timeout_seconds: 180,
      secret_environment: 'board-obs',
      ssh_target_aliases: ['obs-jump'],
      github_read: true,
      max_output_bytes: 50 * 1024 * 1024,
    },
    next_scheduled_at: Date.parse('2026-12-05T02:30:00+08:00'),
    last_collected_at: Date.parse('2026-12-04T02:31:00+08:00'),
    last_status: 'succeeded',
    last_error: null,
    created_by: 'u-1',
    updated_by: 'u-1',
    created_at: '2026-12-03T10:00:00Z',
    updated_at: '2026-12-04T02:31:00Z',
  };
  const sampleDetail = {
    ...sampleExt,
    recent_runs: [],
  };

  const page = loadConsole(scripts, (method, path) => {
    if (method === 'GET' && path === '/api/repositories/101/board') return [200, sampleBoardPayload()];
    if (method === 'GET' && path === '/api/repositories/101/board/scripts') {
      return [200, {
        files: [{ path: 'build.sh', bytes: 88, executable: true, updated_at: '2026-12-04T02:00:00Z' }],
        total_bytes: 88,
        limits: { max_files: 200, max_file_bytes: 1024 * 1024, max_total_bytes: 16 * 1024 * 1024, max_path_length: 240 },
      }];
    }
    if (method === 'GET' && path === '/api/repositories/101/board/scripts?path=build.sh') {
      return [200, { script: { path: 'build.sh', content: '#!/usr/bin/env bash\necho ok\n', encoding: 'utf8', executable: true, bytes: 28, updated_at: '2026-12-04T02:00:00Z' } }];
    }
    if (method === 'GET' && path === '/api/repositories/101/board/extensions') return [200, { extensions: [sampleExt] }];
    if (method === 'GET' && path === '/api/repositories/101/board/extensions/docs') return [200, { extension: sampleDetail }];
    if (method === 'GET' && path === '/api/repositories/101/secrets') return [200, { environments: [{ name: 'board-obs', description: 'OBS readonly' }] }];
    if (method === 'GET' && path === '/api/repositories/101/ssh-targets') return [200, { targets: [{ alias: 'obs-jump', destination: 'u@host', verified: true }] }];
    return [200, {}];
  });

  assert.match(page.run(`boardExtensionErrorMessage({ code: 'board_origin_required' })`), /独立公开看板域名/);
  assert.match(page.run(`boardExtensionErrorMessage({ code: 'board_script_secret_blocked' })`), /疑似密钥/);
  assert.match(page.run(`boardExtensionErrorMessage({ code: 'board_output_index_missing' })`), /index\.html/);
  assert.match(page.run(`boardExtensionErrorMessage({ code: 'board_output_presigned_url_blocked' })`), /预签名 URL/);
  assert.match(page.run(`boardExtensionErrorMessage({ code: 'board_extension_output_limit_super_admin_only' })`), /50 MiB.*200 MiB/);
  assert.match(page.run(`boardExtensionTriggerSummary(${JSON.stringify(sampleExt.triggers)})`), /push\(docs\/\*\*\).*定时 30 2 \* \* \*/);
  assert.equal(page.run(`typeof BOARD_EXTENSION_TEMPLATES`), 'undefined');

  page.run(`
    me = { id: 'u-1', role: 'project_admin', csrf_token: 'csrf' };
    current = { id: '101', canConfigure: true, repository: { id: '101', full_name: 'acme/alpha' }, section: 'board' };
  `);
  const nodes = page.run(`(() => { const out = projectBoardSection(); $('project-page').replaceChildren(...out); return out; })()`);
  await settle();
  await settle();

  const text = textOf(nodes[0]);
  assert.match(text, /项目看板脚本/);
  assert.match(text, /build\.sh/);
  assert.match(text, /自定义静态标签/);
  assert.match(text, /项目文档/);
  assert.match(text, /SPA 回退/);
  assert.match(text, /密钥环境 board-obs/);
  assert.match(text, /SSH obs-jump/);
  assert.match(text, /新建静态标签/);
  assert.doesNotMatch(text, /声明式|launchpad\.board-tab\/v1|不可变版本历史/);

  const findButtons = (node, label, acc = []) => {
    if (node.tagName === 'BUTTON' && node.textContent.trim() === label) acc.push(node);
    for (const c of node.children || []) findButtons(c, label, acc);
    return acc;
  };
  const editButtons = findButtons(nodes[0], '编辑');
  assert.equal(editButtons.length, 2, 'should have edit buttons for both board script and static tab');

  // Open script editor.
  editButtons[0].click();
  await settle();
  await settle();
  assert.match(textOf(nodes[0]), /编辑脚本：build\.sh/);

  // Open static-tab editor.
  editButtons[1].click();
  await settle();
  await settle();
  const editorText = textOf(nodes[0]);
  assert.match(editorText, /编辑静态标签：项目文档/);
  assert.match(editorText, /静态站路由模式/);
  assert.match(editorText, /试跑当前草稿/);
  assert.match(editorText, /立即发布/);
  assert.doesNotMatch(editorText, /内置模板一键填充|不可变版本历史与回滚|回滚至此版本/);
});
