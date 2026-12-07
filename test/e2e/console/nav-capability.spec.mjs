import { switchConsoleProject } from '../helpers/console-scope-picker.mjs';
import { test, expect } from '@playwright/test';
import { harness, setup, account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { clickAccountMenuEntry, openAccountMenu } from '../helpers/console-navigation.mjs';

async function login(page, h, password, hash = '#/projects') {
  await page.goto(h.admin + '/' + hash);
  await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click(); await expect(page.locator('#workspace')).toBeVisible();
}

test('the shared shell groups projects by organization and keeps the selected project permission state in the nav', async ({ page }) => {
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101'); await repository(admin, a.id, '102');
    // Two owners can install repositories with the same name; the picker has to show which organization a project came from.
    for (const [id, full, owner] of [['101', 'alpha/project-101', 'alpha'], ['102', 'beta/project-102', 'beta']]) {
      h.store.run('UPDATE repositories SET full_name=? WHERE id=?', full, id);
      h.store.run('UPDATE installed_repositories SET full_name=?, owner_login=? WHERE repository_id=?', full, owner, id);
    }
    // A bot account with read-only role has real access gaps, and the installation snapshot the console already reads reports them.
    h.store.run('UPDATE installed_repositories SET permissions=? WHERE repository_id=?', JSON.stringify({ pull: true }), '101');
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, h, password, '#/projects/101/overview');
    // The searchable list keeps the organization grouping without reading permission snapshots per option.
    await expect(page.locator('#console-scope-projects [role=group]')).toHaveCount(2);
    await expect(page.locator('#console-scope-org-0 [role=option]')).toHaveText(['project-101']);
    await expect(page.locator('#console-scope-org-1 [role=option]')).toHaveText(['project-102']);
    // The sidebar scope picker names the organization and the project, and a project whose permissions are short of a feature says so there.
    await expect(page.locator('#console-project')).toContainText('project-101');
    await expect(page.locator('#console-project')).toContainText('alpha');
    const permission = page.locator('#console-permission [data-permission]');
    await expect(permission).toBeVisible(); await expect(permission).toContainText('权限不足');
    // The badge opens the same gap dialog the project list uses, and Escape returns to it.
    await permission.click();
    const gapDialog = page.getByRole('dialog', { name: '权限与事件缺口 · alpha/project-101', exact: true });
    await expect(gapDialog).toContainText('权限与事件缺口 · alpha/project-101');
    await page.keyboard.press('Escape'); await expect(gapDialog).toBeHidden();
    await expect(permission).toBeFocused();
    // Switching to a project whose snapshot has not answered yet must clear the previous project's badge at once: the
    // badge names a project and opens its dialog, so keeping it would describe something other than the scope text.
    // The snapshot is delayed here, because an assertion that retries cannot tell a cleared badge from a late answer.
    await page.route('**/api/installations?repository_id=102', async route => { await new Promise(resolve => setTimeout(resolve, 2500)); await route.continue(); });
    await page.evaluate(() => {
      const pageEl = document.querySelector('#project-page'), transitions = [];
      const observer = new MutationObserver(() => transitions.push(!!pageEl.querySelector('.project-head')));
      observer.observe(pageEl, { childList: true, subtree: true });
      window.navCapabilityTransitions = { observer, transitions };
    });
    const read102 = page.waitForResponse(response => new URL(response.url()).pathname === '/api/installations' && new URL(response.url()).searchParams.get('repository_id') === '102');
    await switchConsoleProject(page, '102');
    await expect(page.locator('#console-project')).toContainText('project-102');
    await expect(page.locator('#console-project')).toContainText('beta');
    await expect(page.locator('.workbench-top .workbench-tabs')).toHaveAttribute('data-project-id', '102');
    expect(await page.locator('#console-permission [data-permission]').count()).toBe(0);
    await read102;
    expect(await page.evaluate(() => window.navCapabilityTransitions.transitions)).toContain(false);
    await page.evaluate(() => window.navCapabilityTransitions.observer.disconnect());
    await page.unroute('**/api/installations?repository_id=102');
    // Re-reading the installation list drops the snapshot the navigation cached earlier, so the badge on returning to
    // the project comes from the new read instead of the page session's first answer.
    let snapshotReads = 0;
    page.on('request', request => { if (/\/api\/installations\?repository_id=101$/.test(request.url())) snapshotReads += 1; });
    // The sync answers here, so the assertion tests the order of the clear rather than the harness's missing installation
    // client: before the answer the cache still holds the old row, after it the bar reads the project again.
    await page.route('**/api/installations/sync', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: [] }) }));
    await switchConsoleProject(page, '');
    await page.goto(h.admin + '/#/settings/projects');
    const sync = page.getByRole('button', { name: '同步安装列表', exact: true });
    await expect(sync).toBeVisible(); await sync.click(); await expect(sync).toBeEnabled();
    await page.evaluate(() => { location.hash = '#/projects/101/overview'; });
    await expect(page.locator('#console-permission [data-permission]')).toBeVisible();
    expect(snapshotReads).toBeGreaterThanOrEqual(1);
    // A project with nothing missing keeps the scope clean of any permission badge.
    await page.goto(h.admin + '/#/projects/102/overview');
    await expect(page.locator('#console-project')).toContainText('project-102');
    await expect(page.locator('#console-permission [data-permission]')).toHaveCount(0);
    // No breakpoint gains a page-level horizontal scrollbar from the scope text and badge.
    for (const width of [390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(h.admin + '/#/projects/101/overview');
      await expect(page.locator('#console-permission [data-permission]')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (width < 768) expect(await page.locator('#console-mobile-nav a').count()).toBe(4);
    }
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('a background permission check reaches the scope bar without a fresh project read', async ({ page }) => {
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    h.store.run('UPDATE repositories SET full_name=? WHERE id=?', 'alpha/project-101', '101');
    h.store.run('UPDATE installed_repositories SET full_name=?, owner_login=? WHERE repository_id=?', 'alpha/project-101', 'alpha', '101');
    h.store.run('UPDATE installed_repositories SET permissions=? WHERE repository_id=?', JSON.stringify({ pull: true }), '101');
    // Grants older than the freshness window make the list run the background check by itself when it opens.
    h.store.run('UPDATE installed_repositories SET permissions_at=? WHERE repository_id=?', '2020-01-01T00:00:00.000Z', '101');
    await page.route('**/api/installations/permissions/check', route => route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ repositories: [{ id: '101', full_name: 'alpha/project-101', owner_login: 'alpha', access_gaps: [] }] })
    }));
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, h, password, '#/projects/101/overview');
    const badge = page.locator('#console-permission [data-permission]');
    await expect(badge).toBeVisible();
    // Open the list so the check answers, then come back: the bar has to show what the check returned, not the row it
    // cached before that answer. A fresh project read would bring the old gap back, so no read may be needed here.
    await page.evaluate(() => { location.hash = '#/projects'; });
    await expect(page.locator('#rows .project-list-row')).toHaveCount(1);
    await page.evaluate(() => { location.hash = '#/projects/101/overview'; });
    await expect(page.locator('#console-project')).toContainText('project-101');
    await expect(badge).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test('a sync that answers after a project was opened still reaches the scope bar', async ({ page }) => {
  const h = await harness(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const { admin, password } = await setup(h), a = await account(admin);
    await repository(admin, a.id, '101');
    h.store.run('UPDATE repositories SET full_name=? WHERE id=?', 'alpha/project-101', '101');
    h.store.run('UPDATE installed_repositories SET full_name=?, owner_login=? WHERE repository_id=?', 'alpha/project-101', 'alpha', '101');
    h.store.run('UPDATE installed_repositories SET permissions=? WHERE repository_id=?', JSON.stringify({ pull: true }), '101');
    // The GitHub round trip is modelled here: the snapshot only loses its gap once the sync has answered.
    let synced = false;
    await page.route('**/api/installations/sync', async route => {
      await new Promise(resolve => setTimeout(resolve, 1500));
      synced = true;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: [] }) });
    });
    await page.route('**/api/installations?repository_id=101', route => synced
      ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ repositories: [{ id: '101', full_name: 'alpha/project-101', owner_login: 'alpha', access_gaps: [] }] }) })
      : route.continue());
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, h, password, '#/projects/101/overview');
    const badge = page.locator('#console-permission [data-permission]');
    await expect(badge).toBeVisible();
    // Open the list, start the sync, and open the project again while the answer is still in flight: that read caches
    // the pre-sync row, so the answer itself has to drop it after it lands, not before it starts.
    await page.goto(h.admin + '/#/settings/projects');
    await page.getByRole('button', { name: '同步安装列表', exact: true }).click();
    await page.evaluate(() => { location.hash = '#/projects/101/overview'; });
    await expect(badge).toBeVisible();
    await expect(badge).toHaveCount(0, { timeout: 15000 });
    expect(errors).toEqual([]);
  } finally { await h.stop(); }
});

test.describe('admin-area', () => {
  async function login(page, h, username, password, hash = '#/projects') {
    await page.goto(h.admin + '/' + hash);
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#workspace')).toBeVisible();
    await expect(page.locator('#rows .row')).toHaveCount(1);
  }

  // #550, #1369: the platform pages (系统初始化, 安装档案, 机器人账号) live under 全局设置, the one entry only a super
  // administrator has: the desktop sidebar pins it and the phone's account menu carries it. 存储 is a personal page too.
  test('#550 #1369 全局设置是超管唯一多出的入口：桌面侧栏与手机账号菜单都能进入，项目管理员都看不到', async ({ page, browser }) => {
    test.setTimeout(90000);
    const h = await harness();
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      const memberPassword = testPassword();
      expect((await admin('/api/users', 'POST', { username: 'admin-area-member', password: memberPassword, repository_ids: ['101'] })).status).toBe(201);

      // Super administrator: 全局设置 lists the 8 consolidated platform pages across 3 groups, and reruns onboarding via header action.
      await page.setViewportSize({ width: 1440, height: 900 });
      await login(page, h, 'administrator', password);
      await page.locator('.console-settings-nav').getByRole('link', { name: '全局设置', exact: true }).click();
      await expect(page).toHaveURL(/#\/settings\/access$/);
      const platformNav = page.getByRole('navigation', { name: '全局设置类别' });
      await expect(platformNav.getByRole('link')).toHaveText(['公网与外部接入', 'GitHub 连接', '飞书连接', '模型与管理助手', '虚拟电脑与工具', '计算节点与 SSH 主机', '项目与用户', '系统运维']);
      await page.getByTestId('settings-rerun-onboarding').click();
      await expect(page).toHaveURL(/#\/settings\/onboarding/);
      await expect(page.locator('#onboarding-panel')).toBeVisible();
      // 个人设置 for a super administrator matches other roles (including 组织飞书应用 & 存储); visiting #/storage opens
      // the project storage view in #storage-panel, while legacy #/settings/storage still opens 全局设置 → 系统运维.
      await page.locator('#console-sidebar #identity').getByRole('link', { name: '个人设置', exact: true }).click();
      const superPersonalNav = page.getByRole('navigation', { name: '个人设置类别' });
      await expect(superPersonalNav.getByRole('link')).toHaveText(['身份与权限', 'Agent API 与 Skill', '个人助手记忆', '飞书绑定', '组织飞书应用', '飞书会话', '外部执行端', '存储']);
      await superPersonalNav.getByRole('link', { name: '存储', exact: true }).click();
      await expect(page).toHaveURL(/#\/storage$/);
      await expect(page.locator('#storage-panel')).toBeVisible();
      await expect(page.locator('#settings-panel')).toBeHidden();
      await expect(page.locator('#console-sidebar #identity').getByRole('link', { name: '个人设置', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(superPersonalNav.getByRole('link', { name: '存储', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect.poll(() => page.locator('#storage-panel .side-card > :is(h2,h3)').allInnerTexts()).toEqual(['存储', '按项目', '项目电脑']);
      await page.goto(h.admin + '/#/settings/storage');
      await expect(page).toHaveURL(/#\/settings\/operations$/);
      await expect(page.locator('.console-settings-nav').getByRole('link', { name: '全局设置', exact: true })).toHaveAttribute('aria-current', 'page');

      // On the phone the account menu carries both settings entries.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(h.admin + '/#/projects');
      await clickAccountMenuEntry(page, '全局设置', ['Agent API 与 Skill', '个人设置', '全局设置']);
      await expect(page).toHaveURL(/#\/settings\/access$/);
      const picker = page.getByLabel('当前页面', { exact: true });
      await expect(picker).toBeVisible();
      for (const key of ['access', 'github', 'feishu', 'models', 'computers', 'nodes', 'projects', 'operations']) {
        await expect(picker.locator(`option[value="#/settings/${key}"]`)).toHaveCount(1);
      }
      await page.getByTestId('settings-rerun-onboarding').click();
      await expect(page.locator('#onboarding-panel')).toBeVisible();
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);

      // Project administrator: no 全局设置 anywhere, and the platform pages stay closed.
      const context = await browser.newContext(), member = await context.newPage();
      try {
        await member.setViewportSize({ width: 1440, height: 900 });
        await login(member, h, 'admin-area-member', memberPassword);
        await expect(member.locator('.console-settings-nav a')).toHaveText(['Agent API 与 Skill']);
        await expect(member.locator('#console-sidebar #identity').getByRole('link', { name: '个人设置', exact: true })).toBeVisible();
        await expect(member.locator('#console-sidebar').getByRole('link', { name: '全局设置', exact: true })).toHaveCount(0);
        await expect(member.locator('#console-sidebar').getByRole('button', { name: '仓库事件', exact: true })).toHaveCount(0);
        // A typed platform address falls back to the project list (the server refuses its reads anyway).
        await member.goto(h.admin + '/#/settings/onboarding');
        await expect(member.locator('#rows .row')).toHaveCount(1);
        await expect(member.locator('#onboarding-panel')).toBeHidden();
        await expect(member.locator('#settings-panel')).toBeHidden();

        await member.setViewportSize({ width: 390, height: 844 });
        await member.goto(h.admin + '/#/projects');
        await openAccountMenu(member, ['Agent API 与 Skill', '个人设置']);
        await expect(member.locator('#console-account-settings')).toBeHidden();
        await expect(member.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);

        // Remaining management addresses still open. #/events is not a page.
        await member.goto(h.admin + '/#/costs');
        await expect(member.getByRole('heading', { name: '用量与成本', exact: true })).toBeVisible();
        await member.goto(h.admin + '/#/events');
        const missing = member.locator('[data-page-not-found="console"]');
        await expect(missing).toBeVisible();
        await expect(missing.getByRole('heading', { name: '找不到这个页面', exact: true })).toBeVisible();
        await expect(member.locator('[data-delivery-record]')).toHaveCount(0);
        await expect(member.getByRole('button', { name: '查看详情', exact: true })).toHaveCount(0);
      } finally { await context.close(); }
    } finally { await h.stop(); }
  });
});

test.describe('primary-nav', () => {
  async function login(page, h, username, password, hash = '#/projects') {
    await page.goto(h.admin + '/' + hash);
    await page.getByLabel('用户名', { exact: true }).fill(username);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#workspace')).toBeVisible();
  }

  async function visiblePrimaryCaptions(page) {
    return page.locator('#console-sidebar').evaluate(root => {
      const nodes = [...root.querySelectorAll('.console-primary-nav [data-tab], .console-primary-nav a, .console-settings-nav a, #identity [data-console-nav]')]
        .filter(node => {
          const style = getComputedStyle(node);
          return style.display !== 'none' && style.visibility !== 'hidden' && !node.hidden && node.getClientRects().length;
        });
      return nodes.map(node => (node.textContent || '').trim()).filter(Boolean);
    });
  }

  // #549, #1369: a project administrator's navigation is a super administrator's without 全局设置. Every page the retired
  // 更多功能 directory used to hold has a visible entry: 用量与成本 in the sidebar and the phone bar, 存储 under 个人设置.
  test('#549 #1369 项目管理员侧栏没有更多功能，用量与成本和存储有可见入口，1440/768/390 无横向溢出', async ({ page }) => {
    test.setTimeout(90000);
    const h = await harness();
    try {
      const { admin } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');
      const password = testPassword();
      const created = await admin('/api/users', 'POST', { username: 'nav-member', password, repository_ids: ['101'] });
      expect(created.status).toBe(201);
      // 组织飞书应用 depends on a capability, not the role, so it is left out of the comparison.
      const personal = ['身份与权限', 'Agent API 与 Skill', '个人助手记忆', '飞书绑定', '飞书会话', '外部执行端', '存储'], withoutApps = names => names.filter(name => name !== '组织飞书应用');

      await page.setViewportSize({ width: 1440, height: 900 });
      await login(page, h, 'nav-member', password);
      expect(await visiblePrimaryCaptions(page)).toEqual(['项目', '待处理', '管理助手', '用量与成本', 'Agent API 与 Skill', '个人设置']);
      for (const name of ['更多功能', '存储', '全局设置']) await expect(page.locator('#console-sidebar').getByRole('link', { name, exact: true })).toHaveCount(0);
      await expect(page.locator('#console-sidebar').getByRole('button', { name: '仓库事件', exact: true })).toHaveCount(0);
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(1440);

      const sidebar = page.locator('#console-sidebar');
      await sidebar.getByRole('link', { name: '用量与成本', exact: true }).click();
      await expect(page).toHaveURL(/#\/costs$/);
      await expect(page.getByRole('heading', { name: '用量与成本', exact: true })).toBeVisible();
      await expect(sidebar.getByRole('link', { name: '用量与成本', exact: true })).toHaveAttribute('aria-current', 'page');
      // #615: 个人设置 opens #/identity; its category bar now ends with 存储, the projects this administrator holds.
      await sidebar.getByRole('link', { name: '个人设置', exact: true }).click();
      await expect(page).toHaveURL(/#\/identity$/);
      const categories = page.getByRole('navigation', { name: '个人设置类别' });
      await expect(categories.getByRole('link', { name: '存储', exact: true })).toBeVisible();
      expect(withoutApps(await categories.getByRole('link').allInnerTexts())).toEqual(personal);
      await categories.getByRole('link', { name: '存储', exact: true }).click();
      await expect(page).toHaveURL(/#\/storage$/);
      await expect(page.locator('#storage-panel')).toContainText('这里统计');
      await expect(page.locator('#settings-panel')).toBeHidden();
      // The page stays inside 个人设置: same pinned entry, same category bar, and no second bar inside the page.
      await expect(categories.getByRole('link', { name: '存储', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(sidebar.getByRole('link', { name: '个人设置', exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(page.locator('#storage-panel nav')).toHaveCount(0);
      await expect(page.locator('#page-title')).toHaveText('存储');

      await page.setViewportSize({ width: 768, height: 900 });
      await expect(page.locator('#console-sidebar')).toBeVisible();
      expect(await visiblePrimaryCaptions(page)).toEqual(['项目', '待处理', '管理助手', '用量与成本', 'Agent API 与 Skill', '个人设置']);
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(768);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(h.admin + '/#/projects');
      await expect(page.locator('#console-sidebar')).toBeHidden();
      await expect(page.locator('#console-mobile-nav')).toBeVisible();
      await expect(page.locator('#console-mobile-nav a')).toHaveText(['项目', '待处理', '助手', '用量与成本']);
      const boxes = await page.locator('#console-mobile-nav a').evaluateAll(nodes =>
        nodes.map(n => ({ width: n.getBoundingClientRect().width, height: n.getBoundingClientRect().height })));
      expect(boxes.every(b => b.width >= 44 && b.height >= 44)).toBe(true);
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);
      await page.locator('#console-mobile-nav').getByRole('link', { name: '用量与成本', exact: true }).click();
      await expect(page.getByRole('heading', { name: '用量与成本', exact: true })).toBeVisible();
      // The phone reaches 个人设置 from the account menu, and 存储 from its page picker.
      await page.locator('#console-account').click();
      await page.locator('#console-account-menu').getByRole('link', { name: '个人设置', exact: true }).click();
      await expect(page).toHaveURL(/#\/identity$/);
      const picker = page.getByLabel('当前页面', { exact: true });
      await expect(picker.locator('option[value="#/storage"]')).toHaveText('存储');
      expect(withoutApps(await picker.locator('option').allInnerTexts())).toEqual(personal);
      await picker.selectOption('#/storage');
      await expect(page.locator('#storage-panel')).toContainText('这里统计');
      await expect(page.locator('#settings-panel')).toBeHidden();
      await expect(picker).toHaveValue('#/storage');
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);
    } finally { await h.stop(); }
  });
});

test.describe('nav-shell', () => {
  test('scope work links open real pages and the assistant deep link survives reload', async({page})=>{
    const h=await harness(),errors=[];page.on('pageerror',e=>errors.push(e.message));
    try {
      const {admin,password}=await setup(h),a=await account(admin);await repository(admin,a.id,'101');
      await page.goto(h.admin+'/#/projects/101/overview');await page.getByLabel('用户名',{exact:true}).fill('administrator');await page.getByLabel('密码',{exact:true}).fill(password);await page.getByRole('button',{name:'登录',exact:true}).click();await expect(page.locator('.workspace-overview')).toBeVisible();
      for(const [key,caption] of [['release','发版本'],['knowledge','项目知识'],['activity','运行状态'],['overview','项目总览']]) {
        await page.locator('#tabs').getByRole('link',{name:caption,exact:true}).click();await expect(page).toHaveURL(new RegExp('#/projects/101/'+key+'$'));
        await expect(page.locator('#project-page .project-content > .console-state-loading')).toHaveCount(0);
        await expect(page.locator('#tabs [aria-current=page]')).toHaveText(caption);await expect(page.locator('#console-secondary-nav')).toBeHidden();
      }
      await page.locator('#tabs').getByRole('link',{name:'管理助手',exact:true}).click();await expect(page.locator('#management-chat')).toBeVisible();await expect(page).toHaveURL(/#\/projects\/101\/management$/);
      await page.reload();await expect(page.locator('#management-chat')).toBeVisible();await expect(page.locator('#tabs [aria-current=page]')).toHaveText('管理助手');
      expect(errors).toEqual([]);
    }finally{await h.stop();}
  });
});
