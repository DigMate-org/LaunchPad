import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = [
  'static/app.js',
  'static/views.js',
  'static/costs.js',
  'static/project.js',
  'static/settings.js',
  'static/onboarding.js',
  'static/channel-console.js',
  'static/identity.js',
];

const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');
const clone = value => JSON.parse(JSON.stringify(value));

test('Global Settings exposes exactly 8 consolidated pages across 3 groups for super_admin and zero for non-super-admins', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  page.run("me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' };");
  assert.deepEqual(
    clone(page.run('visibleSettingsGroups()')),
    [
      ['接入与连接', [['access', '公网与外部接入'], ['github', 'GitHub 连接'], ['feishu', '飞书连接']]],
      ['模型与算力', [['models', '模型与管理助手'], ['computers', '虚拟电脑与工具'], ['nodes', '计算节点与 SSH 主机']]],
      ['治理与运维', [['projects', '项目与用户'], ['operations', '系统运维']]],
    ],
  );
  assert.equal(page.run('visibleSettingsSections().length'), 8);
  assert.equal(page.run("visibleSettingsSections().some(([k]) => k === 'onboarding')"), false);

  // Non-super-admins see zero Global Settings entries and renderSettings refuses to fetch any global endpoint.
  page.run("me = { id: 'u2', role: 'project_admin', csrf_token: 'csrf' }; location.hash = '#/settings/access';");
  assert.deepEqual(clone(page.run('visibleSettingsGroups()')), []);
  assert.deepEqual(clone(page.run('visibleSettingsSections()')), []);
});

test('renderSettings never fetches global APIs for project_admin', async () => {
  const page = loadConsole(scripts, (method, path) => {
    throw new Error(`Unexpected global read: ${method} ${path}`);
  });
  page.run("me = { id: 'u2', role: 'project_admin', csrf_token: 'csrf' }; location.hash = '#/settings/models';");
  await page.run('renderSettings(renderVersion)');
  assert.equal(page.requests.length, 0);
  assert.equal(page.$('settings-panel').children.length, 0);
});

test('normalizeSettingsHash and settingsRoute preserve full backward compatibility for every legacy global address', () => {
  const page = loadConsole(scripts, () => [200, {}]);
  page.run("me = { id: 'u1', role: 'super_admin', csrf_token: 'csrf' };");
  const expected = [
    ['#/settings/external', '#/settings/access', { section: 'access', subtab: null, id: null }],
    ['#/settings/general', '#/settings/access', { section: 'access', subtab: null, id: null }],
    ['#/settings/accounts', '#/settings/github', { section: 'github', subtab: null, id: null }],
    ['#/settings/installations', '#/settings/github', { section: 'github', subtab: null, id: null }],
    ['#/settings/github?tab=accounts', '#/settings/github', { section: 'github', subtab: null, id: null }],
    ['#/settings/github?tab=installations', '#/settings/github', { section: 'github', subtab: null, id: null }],
    ['#/settings/management-assistant', '#/settings/models?tab=assistant', { section: 'models', subtab: 'assistant', id: null }],
    ['#/settings/service-roles', '#/settings/models?tab=assistant', { section: 'models', subtab: 'assistant', id: null }],
    ['#/settings/memory-consolidation', '#/settings/models?tab=memory', { section: 'models', subtab: 'memory', id: null }],
    ['#/settings/work-computers', '#/settings/computers', { section: 'computers', subtab: 'work', id: null }],
    ['#/settings/assistant-computers', '#/settings/computers?tab=assistant', { section: 'computers', subtab: 'assistant', id: null }],
    ['#/settings/agent-tools', '#/settings/computers?tab=tools', { section: 'computers', subtab: 'tools', id: null }],
    ['#/settings/compute-nodes', '#/settings/nodes', { section: 'nodes', subtab: 'compute', id: null }],
    ['#/settings/ssh-targets', '#/settings/nodes?tab=ssh', { section: 'nodes', subtab: 'ssh', id: null }],
    ['#/settings/users', '#/settings/projects?tab=users', { section: 'projects', subtab: 'users', id: null }],
    ['#/settings/storage', '#/settings/operations', { section: 'operations', subtab: 'storage', id: null }],
    ['#/settings/feedback', '#/settings/operations?tab=feedback', { section: 'operations', subtab: 'feedback', id: null }],
  ];
  for (const [legacy, canonical, resolved] of expected) {
    assert.equal(page.run(`normalizeSettingsHash(${JSON.stringify(legacy)})`), canonical, legacy);
    assert.deepEqual(clone(page.run(`settingsRoute(${JSON.stringify(legacy)})`)), resolved, legacy);
    assert.deepEqual(clone(page.run(`settingsRoute(${JSON.stringify(canonical)})`)), resolved, canonical);
  }
  // Detail addresses and onboarding steps remain intact without losing their id or step.
  for (const [detail, resolved] of [
    ['#/settings/accounts/acc-1', { section: 'github', subtab: 'accounts', id: 'acc-1' }],
    ['#/settings/installations/github.com/123/77', { section: 'github', subtab: 'installations', id: 'github.com/123/77' }],
    ['#/settings/users/user-9', { section: 'projects', subtab: 'users', id: 'user-9' }],
    ['#/settings/feedback/fb-7', { section: 'operations', subtab: 'feedback', id: 'fb-7' }],
    ['#/settings/projects/hidden.0', { section: 'projects', subtab: 'projects', id: 'hidden.0' }],
    ['#/settings/onboarding/2', { section: 'onboarding', subtab: null, id: null }],
  ]) {
    assert.equal(page.run(`normalizeSettingsHash(${JSON.stringify(detail)})`), null, detail);
    assert.deepEqual(clone(page.run(`settingsRoute(${JSON.stringify(detail)})`)), resolved, detail);
  }
  // Unknown / prototype keys fall back safely to the first section (access).
  for (const bad of ['#/settings/__proto__', '#/settings/constructor', '#/settings/does-not-exist']) {
    assert.deepEqual(clone(page.run(`settingsRoute(${JSON.stringify(bad)})`)), { section: 'access', subtab: null, id: null }, bad);
  }
});

test('route() isolates #/settings/* to super_admin, redirects project_admin #/settings/storage to #/storage, and keeps #/settings/computers/<id> legacy redirect', async () => {
  const page = loadConsole(scripts, (method, path) => {
    if (path === '/api/storage') return [200, { refreshed_at: '2026-12-04T00:00:00Z', alerts: [], projects: [] }];
    if (path.startsWith('/api/repositories')) return [200, { repositories: [], syncs: [] }];
    if (path === '/api/identity') return [200, { actor: {}, scopes: [], tenants: [], identities: [], github_connection: null }];
    if (path === '/api/channels/bindings') return [200, { bindings: [], can_manage_applications: false }];
    if (path === '/api/auth/github/status') return [200, { enabled: false }];
    return [200, {}];
  });
  page.run(`
    $('list-panel').className = 'list-panel';
    history.replaceState = (_s, _t, url) => { location.hash = String(url); };
    var syncConsoleShell = () => {};
    var restoreConsolePosition = () => {};
    var announcePage = () => {};
  `);

  // Non-super-admin #/settings/storage -> #/storage inside #storage-panel (#settings-panel stays hidden).
  page.run("me = { id: 'u2', role: 'project_admin', username: 'member', csrf_token: 'csrf' }; location.hash = '#/settings/storage';");
  await page.run('route()');
  assert.equal(page.run('location.hash'), '#/storage');
  assert.equal(page.run('tab'), 'storage');
  assert.equal(page.$('storage-panel').hidden, false);
  assert.equal(page.$('settings-panel').hidden, true);
  assert.match(textOf(page.$('storage-panel')), /这里统计/);

  // Non-super-admin visiting any other #/settings/* falls back to projects with #settings-panel hidden.
  for (const blocked of ['#/settings/access', '#/settings/models', '#/settings/onboarding/2', '#/settings/operations']) {
    page.run(`location.hash = ${JSON.stringify(blocked)};`);
    await page.run('route()');
    assert.equal(page.run('tab'), 'projects', blocked);
    assert.equal(page.$('settings-panel').hidden, true, blocked);
  }

  // Super-admin visiting #/storage stays on Personal Settings -> 存储 inside #storage-panel (consistent with other roles),
  // while legacy #/settings/storage still redirects cleanly to Global Settings -> 系统运维 (#/settings/operations).
  page.run("me = { id: 'u1', role: 'super_admin', username: 'administrator', csrf_token: 'csrf' }; location.hash = '#/storage';");
  await page.run('route()');
  assert.equal(page.run('location.hash'), '#/storage');
  assert.equal(page.run('tab'), 'storage');
  assert.equal(page.$('storage-panel').hidden, false);
  assert.equal(page.$('settings-panel').hidden, true);
  assert.match(textOf(page.$('storage-panel')), /这里统计/);

  page.run("location.hash = '#/settings/storage';");
  await page.run('route()');
  assert.equal(page.run('location.hash'), '#/settings/operations');
  assert.equal(page.run('tab'), 'settings');

  // Legacy #/settings/computers/<id> still redirects to #/projects/<id>/machine, while malformed id stays unknown.
  assert.equal(page.run("unknownAddress('#/settings/computers/%E0%A4%A')"), true);
  assert.equal(page.run("unknownAddress('#/settings/computers')"), false);
  assert.equal(page.run("unknownAddress('#/storage')"), false);
  assert.equal(page.run("unknownAddress('#/identity/memory')"), false);
});

test('Personal Settings keeps 个人助手记忆 (#/identity/memory) separate and exposes 存储 & 组织飞书应用 consistently for super_admin and project_admin', async () => {
  let canManageApps = false;
  const page = loadConsole(scripts, (method, path) => {
    if (path === '/api/identity') return [200, { actor: { authorization_revision: 1 }, scopes: [], tenants: [], identities: [], github_connection: null, can_manage_org_github_apps: false }];
    if (path === '/api/channels/bindings') return [200, { bindings: [], can_manage_applications: canManageApps }];
    if (path === '/api/auth/github/status') return [200, { enabled: false }];
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  page.run(`
    renderAssistantMemoryBrowser = opts => { const d = element('section', opts.title, 'mc-browser'); return d; };
    renderConsolidationSection = opts => { const d = element('section', opts.title, 'mc-consolidation'); return d; };
    me = { id: 'u2', role: 'project_admin', username: 'member', csrf_token: 'csrf' };
    tab = 'identity';
    location.hash = '#/identity';
  `);
  const memberNav = page.run('personalSettingsNav()');
  assert.deepEqual(
    memberNav.querySelectorAll('a').map(a => [a.textContent, a.href]),
    [
      ['身份与权限', '#/identity'],
      ['Agent API 与 Skill', '#/identity/agent-tokens'],
      ['个人助手记忆', '#/identity/memory'],
      ['飞书绑定', '#/identity/feishu'],
      ['飞书会话', '#/conversations'],
      ['外部执行端', '#/external'],
      ['存储', '#/storage'],
    ],
  );

  // Super-admin personal nav matches non-super-admins: keeps 存储 and follows can_manage_applications for 组织飞书应用.
  canManageApps = true;
  page.run("me = { id: 'u1', role: 'super_admin', username: 'administrator', csrf_token: 'csrf' };");
  page.run('personalSettingsNav()');
  await new Promise(resolve => setTimeout(resolve, 0));
  const superNav = page.run('personalSettingsNav()');
  assert.deepEqual(
    superNav.querySelectorAll('a').map(a => [a.textContent, a.href]),
    [
      ['身份与权限', '#/identity'],
      ['Agent API 与 Skill', '#/identity/agent-tokens'],
      ['个人助手记忆', '#/identity/memory'],
      ['飞书绑定', '#/identity/feishu'],
      ['组织飞书应用', '#/identity/feishu-apps'],
      ['飞书会话', '#/conversations'],
      ['外部执行端', '#/external'],
      ['存储', '#/storage'],
    ],
  );

  // #/identity does NOT mount personal memory cards anymore.
  await page.run('renderIdentity()');
  assert.equal(page.$('identity-panel').querySelector('.identity-personal-memory'), null);

  // #/identity/memory mounts personal memory cards directly without re-fetching /api/identity.
  const countBefore = page.requests.length;
  page.run("location.hash = '#/identity/memory';");
  await page.run('renderIdentity()');
  assert.equal(page.requests.length, countBefore, 'personal memory page does not fetch /api/identity');
  assert.ok(page.$('identity-panel').querySelector('.identity-personal-memory'));
  assert.match(textOf(page.$('identity-panel')), /个人管理助手夜间记忆整理/);
  assert.match(textOf(page.$('identity-panel')), /个人管理助手私有记忆/);
  assert.equal(page.run('personalSettingsNav()').querySelector('a[aria-current=page]').textContent, '个人助手记忆');
  assert.equal(page.run('pageTitleFor(false, null)'), '个人助手记忆');
});

test('Personal Settings & Identity expose 组织 GitHub App (#/identity/github-apps) consistently for every role holding trusted org management capability', async () => {
  const page = loadConsole(scripts, (method, path) => {
    if (path === '/api/channels/bindings') return [200, { bindings: [], can_manage_applications: false }];
    if (path === '/api/identity') return [200, { actor: { authorization_revision: 1 }, scopes: [], tenants: [], identities: [], github_connection: null, can_manage_org_github_apps: true }];
    if (path === '/api/auth/github/status') return [200, { enabled: false }];
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  for (const role of ['project_admin', 'super_admin']) {
    page.run(`resetPersonalApps(); me = { id: 'u-${role}', role: '${role}', username: '${role}', csrf_token: 'csrf', can_manage_org_github_apps: true }; tab = 'identity'; location.hash = '#/identity/github-apps';`);
    const nav = page.run('personalSettingsNav()');
    assert.deepEqual(
      nav.querySelectorAll('a').map(a => [a.textContent, a.href]),
      [
        ['身份与权限', '#/identity'],
        ['Agent API 与 Skill', '#/identity/agent-tokens'],
        ['个人助手记忆', '#/identity/memory'],
        ['组织 GitHub App', '#/identity/github-apps'],
        ['飞书绑定', '#/identity/feishu'],
        ['飞书会话', '#/conversations'],
        ['外部执行端', '#/external'],
        ['存储', '#/storage'],
      ],
      role,
    );
    assert.equal(nav.querySelector('a[aria-current=page]').textContent, '组织 GitHub App', role);

    // Identity overview renders the same "管理组织专属 GitHub App" CTA for both roles.
    page.run("location.hash = '#/identity';");
    await page.run('renderIdentity()');
    const cta = page.$('identity-panel').querySelector('[data-testid=identity-org-github-apps-link]');
    assert.ok(cta, `${role} sees org github apps link on identity page`);
    assert.equal(cta.href, '#/identity/github-apps', role);
  }
  assert.equal(page.run("location.hash = '#/identity/github-apps'; pageTitleFor(false, null)"), '组织 GitHub App');
  assert.equal(page.run("unknownAddress('#/identity/github-apps')"), false);
  assert.equal(page.run("unknownAddress('#/identity/github-apps/acc-org-1')"), false);

  // Without can_manage_org_github_apps on another route, the entry stays hidden for both roles.
  for (const role of ['project_admin', 'super_admin']) {
    page.run(`resetPersonalApps(); me = { id: 'u-plain-${role}', role: '${role}', username: 'plain', csrf_token: 'csrf', can_manage_org_github_apps: false }; location.hash = '#/identity';`);
    const plainNav = page.run('personalSettingsNav()');
    assert.equal(plainNav.querySelectorAll('a').some(a => a.href === '#/identity/github-apps'), false, role);
  }

  // Project account card shows unified guidance & link for both super_admin and project_admin when no other account covers the repo.
  for (const role of ['project_admin', 'super_admin']) {
    page.run(`
      me = { id: 'u-proj-${role}', role: '${role}', username: '${role}', csrf_token: 'csrf' };
      current = {
        id: '101',
        canConfigure: true,
        repository: { id: '101', full_name: 'acme/alpha', account_id: 'acc-1' },
        account: { id: 'acc-1', name: 'Platform App', type: 'github_app', app_id: '100', app_slug: 'platform-bot' },
        installed: { installed: true, installation_id: '77' },
        availableAccounts: [{ account_id: 'acc-1', account_name: 'Platform App', account_type: 'github_app', ready: true }],
      };
    `);
    const cardNode = page.run('projectAccountCard()');
    const guideLink = cardNode.querySelector('[data-testid=project-account-switch-guide] a');
    assert.ok(guideLink, `${role} sees unified guide link`);
    assert.equal(guideLink.textContent, '前往组织 GitHub App', role);
    assert.equal(guideLink.href, '#/identity/github-apps', role);
  }
});
