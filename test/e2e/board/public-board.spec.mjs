import { test, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { calendarRuns, publicBoardFixture, scheduledNightly } from '../../fixtures/public-board-fixtures.mjs';
import { testPassword } from '../../fixtures/helpers.mjs';
import { Onboarding } from '../../../dist/onboarding/service.js';

test.use({ locale: 'zh-CN' });

test('public dashboard and repository board show generic data without console login (#938)', async ({ page }) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  // The browser and collectors use only this test's local services.
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  const capture = async (name, focus) => {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      // Charts are drawn again at the new width shortly after a resize.
      await page.waitForTimeout(400);
      if (focus) await focus.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} ${width}`).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  try {
    scheduledNightly(f.state);
    await f.hook('browser-first'); await f.boards.drain();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.boardOrigin + '/dashboard/');
    const repoLink = page.getByRole('link', { name: /octo\/hello/ }).first();
    await expect(repoLink).toBeVisible();
    await expect(page.locator('a[href*="github.io"]')).toHaveCount(0);
    // The gate pages and the template examples are gone; the sidebar leads to the repository boards instead.
    const sidebar = page.locator('[data-sidebar="sidebar"]').first();
    for (const text of ['质量门禁', '接入门禁']) await expect(sidebar.getByText(text, { exact: true })).toHaveCount(0);
    await capture('dashboard');
    await page.goto(f.boardOrigin + '/dashboard/#/about');
    await expect(page.locator('main').getByText('单仓看板', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'docker/control-plane.Dockerfile' })).toHaveAttribute('href', 'https://github.com/agent-CI-Infra/bot/blob/main/docker/control-plane.Dockerfile');
    await expect(page.getByText('质量门禁')).toHaveCount(0);
    await capture('about');
    for (const route of ['gate', 'gate-onboarding', 'sign-in', 'tasks', 'users', 'chats', 'apps', 'settings']) {
      await page.goto(f.boardOrigin + `/dashboard/#/${route}`);
      await expect(page.getByRole('link', { name: /octo\/hello/ })).toHaveCount(0);
      await expect(page.getByRole('heading', { level: 1 }).first()).not.toHaveText(/门禁|Sign in|Tasks|Users|Chats|Apps|Settings/);
    }
    await page.goto(f.boardOrigin + '/dashboard/');
    await page.getByRole('link', { name: '单仓看板', exact: true }).click();
    await expect(page).toHaveURL(f.boardOrigin + '/boards/');
    await page.locator('a.card').click();
    await expect(page.locator('#repo-link')).toHaveText('octo/hello');
    await expect(page.locator('#tabs a')).toHaveText(['总览', 'Issue', 'PR', 'CI']);
    await expect(page.locator('#meta')).not.toContainText('载入中');
    await expect(page.locator('#tab-overview')).toContainText('流水线');
    await expect(page.locator('#tab-overview')).toContainText('CI');
    await capture('board-overview');
    await page.locator('[data-tab="ci"]').click();
    await expect(page.locator('#tab-ci')).toBeVisible();
    await expect(page.locator('#tab-ci')).toContainText('Workflow 健康');
    // Each workflow's duration spread and the job that fails most often.
    const nightlyRow = page.locator('#tab-ci tr', { hasText: 'Nightly' }).first();
    await expect(nightlyRow).toContainText('unit ×1');
    await expect(page.locator('#tab-ci')).not.toContainText('质量门禁');
    // The scheduled workflow's runs: the first reported metric over the runs, a ring for the failed one, the runs below.
    const scheduled = page.locator('#tab-ci .card', { has: page.locator('[data-sched-chart]') });
    await expect(scheduled).toContainText('Nightly');
    await expect(scheduled.locator('svg circle.trend-dot')).toHaveCount(7);
    await expect(scheduled.locator('svg circle.sched-miss')).toHaveCount(1);
    await expect(scheduled.locator('select[data-sched-metric]')).toHaveValue('m:tests');
    await expect(scheduled.locator('tbody tr').first()).toContainText('1,222');
    await scheduled.locator('select[data-sched-metric]').selectOption('duration');
    await expect(page.locator('#tab-ci .card', { has: page.locator('[data-sched-chart]') }).locator('thead')).toContainText('运行耗时');
    await page.locator('#tab-ci select[data-sched-metric]').selectOption('m:tests');
    await capture('board-ci', page.locator('#tab-ci [data-sched-chart]'));
    await capture('board-ci-workflows', page.locator('#tab-ci h2', { hasText: 'Workflow 健康' }));
    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('the Actions calendar shows run details and keeps the date a reader scrolled to', async ({ page }, testInfo) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const firstSnapshot = Promise.withResolvers(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    f.state.failRunBackfill = true;
    calendarRuns(f.state);
    await f.hook('run-calendar'); await f.boards.drain();
    // An existing board can serve a schema 2 snapshot until its next collection.
    const legacy = (await f.get('/boards/octo/hello/data/snapshot.json')).data;
    legacy.schema_version = 2;
    legacy.sections.ci.data.lanes = { zone: 'Asia/Shanghai', days: ['2026-01-01'], lanes: {}, order: [] };
    await page.route('**/data/snapshot.json?*', async route => {
      await firstSnapshot.promise;
      await route.fulfill({ json: legacy });
    }, { times: 1 });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.boardOrigin + '/boards/');
    await page.locator('a.card').click();
    await page.locator('[data-tab="ci"]').click();
    await expect(page.locator('[data-tab="ci"]')).toHaveAttribute('aria-current', 'page');
    firstSnapshot.resolve();
    const calendar = page.getByRole('table', { name: '近 30 天运行记录' });
    await expect(page.locator('#tab-ci')).toContainText('Workflow 健康');
    expect(errors).toEqual([]);
    await expect(calendar).toHaveCount(0);
    await page.getByRole('button', { name: '刷新视图' }).click();
    await expect(calendar.getByRole('rowheader')).toHaveText(['PR', '合并队列', 'Daily', '版本', '主干', '其他']);
    const latestAttempt = calendar.getByRole('link', { name: /Build packages · pull_request/ });
    await expect(latestAttempt).toHaveText('45s');
    await expect(latestAttempt).toHaveClass(/success/);
    await latestAttempt.hover();
    await expect(page.locator('#tooltip')).toContainText('分支 topic · bcdef01');
    await latestAttempt.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(latestAttempt).toBeFocused();
    await expect(page.locator('#tooltip')).toContainText('23:59:00（Asia/Shanghai）');
    await expect(calendar.locator('.ci-run.failure').first()).toBeVisible();
    await expect(calendar.locator('td.uncollected').first()).toBeVisible();
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.locator('.ci-calendar').scrollIntoViewIfNeeded();
      await page.mouse.move(1, 1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await latestAttempt.hover();
      await expect(page.locator('#tooltip')).toBeVisible();
    }
    const scroll = page.locator('.ci-lanes-scroll');
    await expect.poll(() => scroll.evaluate(el => el.scrollWidth > el.clientWidth && el.scrollLeft === 0)).toBe(true);
    await scroll.hover();
    await page.mouse.wheel(-200, 0);
    await expect.poll(() => scroll.evaluate(el => el.scrollLeft)).toBeLessThan(-50);
    const away = await scroll.evaluate(el => el.scrollLeft);
    const oldTable = await calendar.elementHandle();
    await page.getByRole('button', { name: '刷新视图' }).click();
    await expect.poll(() => oldTable.evaluate(el => el.isConnected)).toBe(false);
    expect(await scroll.evaluate(el => el.scrollLeft)).toBeCloseTo(away, 0);
  } finally { firstSnapshot.resolve(); for (const fn of cleanup.reverse()) await fn(); }
});

test('repository list switches replace legacy board execution and control public visibility before activation', async ({ page }) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  try {
    f.state.private = true; f.h.store.run('UPDATE installed_repositories SET private=1');
    f.h.store.run(`INSERT INTO installed_repositories(account_id,repository_id,full_name,owner_id,owner_login,private,installed,synced_at)
      VALUES(?,'202','octo/public-project','10','octo',0,1,?)`, f.owner.id, new Date().toISOString());
    await page.goto(f.h.admin + '/#/settings/projects');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const row = id => page.locator(`.global-project-row[data-repository-id="${id}"]`);
    const privateSwitch = row('101').getByRole('switch', { name: 'octo/hello 看板', exact: true });
    const publicSwitch = row('202').getByRole('switch', { name: 'octo/public-project 看板', exact: true });
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(privateSwitch).toBeEnabled();
    await expect(publicSwitch).toHaveAttribute('aria-checked', 'true');
    let writes = 0;
    page.on('request', request => { if (request.method() === 'PATCH' && /\/api\/installations\/\d+\/board$/.test(request.url())) writes++; });
    await privateSwitch.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('项目：octo/hello'); await expect(dialog).toContainText('允许无需登录访问');
    for (const width of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width)).toBe(true);
      await expect(dialog.getByRole('button', {name: '取消', exact: true})).toBeInViewport();
    }
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'false'); expect(writes).toBe(0);
    await dialog.getByRole('button', {name: '取消', exact: true}).click();
    await expect(row('101').getByRole('status')).toHaveText('已取消公开看板变更'); expect(writes).toBe(0);
    await expect(row('101')).toContainText('未启动');
    // Gate onboarding is gone (#931): the row offers no CI entry of its own.
    await expect(row('101').getByRole('button', { name: '接入门禁', exact: true })).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 }); await row('101').scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width)).toBe(true);
    }
    await page.setViewportSize({ width: 1920, height: 900 });
    await page.route('**/api/installations/101/board', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"temporary_unavailable"}' }));
    await privateSwitch.click();
    await dialog.getByRole('button', {name: '开启公开看板', exact: true}).click();
    await expect(row('101').getByRole('status')).toContainText('看板保存失败');
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'false');
    await page.unroute('**/api/installations/101/board');
    await publicSwitch.click(); await dialog.getByRole('button', {name: '关闭公开看板', exact: true}).click(); await expect(publicSwitch).toHaveAttribute('aria-checked', 'false');
    await privateSwitch.click(); await dialog.getByRole('button', {name: '开启公开看板', exact: true}).click(); await expect(privateSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(row('101').getByRole('status')).toHaveText('看板已开启；数据公开可访问');
    await f.boards.drain(); await page.reload();
    await expect(row('101').getByRole('link', { name: '查看看板', exact: true })).toBeVisible({ timeout: 10000 });
    expect((await f.get('/boards/octo/hello/data/snapshot.json')).status).toBe(200);
    await page.reload(); await expect(privateSwitch).toHaveAttribute('aria-checked', 'true'); await expect(publicSwitch).toHaveAttribute('aria-checked', 'false');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(privateSwitch).toBeVisible();
    const previousWrites = writes;
    await privateSwitch.click(); await expect(dialog).toContainText('保存后停止对外提供本项目看板');
    await dialog.getByRole('button', {name: '取消', exact: true}).click();
    await expect(privateSwitch).toHaveAttribute('aria-checked', 'true'); expect(writes).toBe(previousWrites);
    await privateSwitch.click(); await dialog.getByRole('button', {name: '关闭公开看板', exact: true}).click(); await expect(privateSwitch).toHaveAttribute('aria-checked', 'false');
    expect((await f.get('/boards/octo/hello/data/snapshot.json')).status).toBe(404);
    expect((await f.get('/dashboard/data/index.json')).data.repos).toEqual([]);
    expect(f.h.store.get('SELECT count(*) n FROM repositories').n).toBe(0);
    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('a public-board choice cannot write after leaving the page that opened it', async ({ page }) => {
  const cleanup = [], f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  try {
    f.state.private = true; f.h.store.run('UPDATE installed_repositories SET private=1');
    await page.goto(f.h.admin + '/#/settings/projects');
    await page.getByLabel('用户名', { exact: true }).fill('administrator'); await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    let writes = 0; page.on('request', request => { if (request.method() === 'PATCH' && request.url().endsWith('/api/installations/101/board')) writes++; });
    await page.getByRole('switch', { name: 'octo/hello 看板', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '开启公开看板？', exact: true }); await expect(dialog).toBeVisible();
    await page.evaluate(() => { location.hash = '#/costs'; }); await expect(page).toHaveURL(/#\/costs$/);
    await dialog.getByRole('button', { name: '开启公开看板', exact: true }).click(); await expect(dialog).toHaveCount(0);
    expect(writes).toBe(0); expect((await f.get('/boards/octo/hello/data/snapshot.json')).status).toBe(404);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('project board settings customize title, branch lines, thresholds and tab visibility/order across super_admin and project_admin', async ({ page }) => {
  const cleanup = [];
  let listenerUrl = '';
  const f = await publicBoardFixture(
    { after: fn => cleanup.push(fn) },
    undefined,
    { independentOrigin: false },
    store => ({
      onboarding: new Onboarding(store, {
        probe: async url => {
          const parsed = new URL(url);
          if (parsed.origin !== 'https://boards.example.com') return { status: 502, body: 'unreachable' };
          const res = await fetch(listenerUrl + parsed.pathname + parsed.search, {
            headers: { Connection: 'close' },
          });
          return { status: res.status, body: await res.text() };
        },
      }),
    }),
  );
  listenerUrl = f.h.webhook;
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  try {
    // Activate octo/hello as a managed project and seed a project_admin scoped to repo 101.
    const activated = await f.admin('/api/installations/101/activate', 'POST', { account_id: f.owner.id });
    expect(activated.status).toBe(201);
    const editorPassword = testPassword();
    const editorRes = await f.admin('/api/users', 'POST', {
      username: 'board-editor',
      password: editorPassword,
      role: 'project_admin',
      repository_ids: ['101'],
    });
    expect(editorRes.status).toBe(201);

    // Add a release/1.2 CI run so branch_lines customization shows the branch-line switcher on the CI tab.
    const now = new Date().toISOString();
    f.state.extraRuns.push({
      id: 950,
      name: 'Release CI',
      workflow_id: 21,
      event: 'push',
      status: 'completed',
      conclusion: 'success',
      head_branch: 'release/1.2',
      head_sha: 'b'.repeat(40),
      run_attempt: 1,
      created_at: now,
      run_started_at: now,
      updated_at: now,
      html_url: 'https://github.com/octo/hello/actions/runs/950',
      pull_requests: [],
    });

    // 1. Super admin configures and clears independent board origin on #/settings/access.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/settings/access');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    const boardOriginCard = page.locator('#settings-panel .side-card').filter({
      has: page.getByRole('heading', { name: '公开看板独立域名', exact: true }),
    });
    await expect(boardOriginCard).toContainText('未配置（公开看板未启用）');
    // Without an independent board origin, console host serves 404 on board paths (no single-domain fallback).
    expect((await fetch(f.h.webhook + '/boards/octo/hello/')).status).toBe(404);
    await boardOriginCard.getByLabel('公开看板独立 HTTPS 域名', { exact: true }).fill('https://boards.example.com');
    await boardOriginCard.getByRole('button', { name: '检查并保存', exact: true }).click();
    await expect(boardOriginCard).toContainText('https://boards.example.com');
    await expect(boardOriginCard).toContainText('控制台已验证地址');
    await boardOriginCard.getByRole('button', { name: '清除独立域名', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '清除', exact: true }).click();
    await expect(boardOriginCard).toContainText('未配置（公开看板未启用）');
    expect((await fetch(f.h.webhook + '/boards/octo/hello/')).status).toBe(404);

    // Point independent board origin at local http://localhost:<port> so the browser can exercise the live public board.
    const localBoardOrigin = f.h.webhook.replace('://127.0.0.1:', '://localhost:');
    f.h.store.run(
      "INSERT OR REPLACE INTO settings(key, value) VALUES('public_board.origin', ?)",
      JSON.stringify({ origin: localBoardOrigin, checked_at: new Date().toISOString() }),
    );

    // 2. Super admin customizes project board settings on #/projects/101/members?tab=board (legacy #/projects/101/board redirects).
    await page.goto(f.h.admin + '/#/projects/101/board');
    await expect(page).toHaveURL(/#\/projects\/101\/members\?tab=board$/);
    await expect(page.getByRole('heading', { name: '公开状态与访问入口', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: '基础看板配置', exact: true })).toBeVisible();
    // Visibility toggle is strictly isolated inside #/projects/101/admin (#1555).
    await expect(page.getByRole('button', { name: '关闭公开看板', exact: true })).toHaveCount(0);
    await expect(page.locator('.project-board-page a[href="#/settings/access"]')).toHaveCount(0);

    const maxTitle = 'A'.repeat(64);
    await page.getByLabel('看板副标题 / 部署标签', { exact: true }).fill(maxTitle);
    await page.getByLabel('陈旧 Issue 天数', { exact: true }).fill('45');
    await page.getByLabel('PR 待评审超期天数', { exact: true }).fill('5');
    await page.getByLabel('PR 闲置天数', { exact: true }).fill('21');
    await page.getByRole('button', { name: '添加分支线', exact: true }).click();
    await page.getByLabel('标识符 #1', { exact: true }).fill('release-1-2');
    await page.getByLabel('分支名 #1', { exact: true }).fill('release/1.2');
    await page.getByLabel('GitHub 用户名列表', { exact: true }).fill('alice\nbob');

    // Hide Issue tab and move CI tab to the top.
    await page.locator('[data-board-tab="issues"] input[type="checkbox"]').uncheck();
    for (let i = 0; i < 3; i++) {
      await page.locator('[data-board-tab="ci"] button[data-move="up"]').click();
    }

    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `board-settings-${width}`).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.getByRole('button', { name: '保存看板配置', exact: true }).click();
    await expect(page.locator('.project-board-page .flash')).toContainText('看板配置已保存');
    await page.reload();
    await expect(page.getByLabel('看板副标题 / 部署标签', { exact: true })).toHaveValue(maxTitle);
    await expect(page.getByLabel('标识符 #1', { exact: true })).toHaveValue('release-1-2');
    await f.boards.drain();

    // Super admin controls public visibility inside #/projects/101/admin.
    await page.goto(f.h.admin + '/#/projects/101/admin');
    await expect(page.getByTestId('admin-board-visibility').getByRole('button', { name: '关闭公开看板', exact: true })).toBeVisible();

    // 3. Single-repo public board & /boards/ index render max-length title_label without horizontal overflow at 390px and 1440px,
    // plus customized tab order/visibility, branch lines, and legacy 404 manifest fallback.
    await page.goto(localBoardOrigin + '/boards/');
    await expect(page.locator('.card .label')).toHaveText(maxTitle);
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `boards-index-${width}`).toBe(true);
    }
    await page.goto(localBoardOrigin + '/boards/octo/hello/');
    await expect(page.locator('.brand-title')).toHaveText(`${maxTitle} · GitHub 状态看板`);
    await expect(page.locator('#tabs a')).toHaveText(['CI', '总览', 'PR']);
    await expect(page.locator('[data-tab="ci"]')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('#tab-ci')).toBeVisible();
    await expect(page.locator('#tab-ci [data-line="main"]')).toBeVisible();
    await expect(page.locator('#tab-ci [data-line="release-1-2"]')).toBeVisible();
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `board-max-title-${width}`).toBe(true);
    }

    // Navigating to a hidden tab hash snaps cleanly to the first enabled tab (#ci).
    await page.goto(localBoardOrigin + '/boards/octo/hello/#issues');
    await expect(page.locator('[data-tab="ci"]')).toHaveAttribute('aria-current', 'page');
    await expect(page).toHaveURL(/#ci$/);

    // Legacy snapshot fallback: when manifest.json returns 404, all 4 built-in tabs still render cleanly.
    await page.route('**/data/manifest.json?*', route => route.fulfill({ status: 404, body: 'not found' }), { times: 1 });
    await page.goto(localBoardOrigin + '/boards/octo/hello/');
    await expect(page.locator('#tabs a')).toHaveText(['总览', 'Issue', 'PR', 'CI']);

    // 4. project_admin can manage basic config and reset defaults, but sees no visibility toggle or global settings link.
    await page.context().clearCookies();
    await page.goto(f.h.admin + '/#/projects/101/board');
    await page.getByLabel('用户名', { exact: true }).fill('board-editor');
    await page.getByLabel('密码', { exact: true }).fill(editorPassword);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page).toHaveURL(/#\/projects\/101\/members\?tab=board$/);
    await expect(page.getByRole('heading', { name: '基础看板配置', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '关闭公开看板', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '开启公开看板', exact: true })).toHaveCount(0);
    await expect(page.locator('.project-board-page a[href="#/settings/access"]')).toHaveCount(0);
    await expect(page.locator('.project-board-page')).not.toContainText('公开可见性开关由平台超级管理员管理');
    await expect(page.getByLabel('看板副标题 / 部署标签', { exact: true })).toHaveValue(maxTitle);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'project-admin-390').toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.getByRole('button', { name: '恢复默认配置', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '恢复并保存', exact: true }).click();
    await expect(page.locator('.project-board-page .flash')).toContainText('已恢复默认看板配置');
    await expect(page.getByLabel('看板副标题 / 部署标签', { exact: true })).toHaveValue('');

    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('independent public board origin redirects console board routes and isolates cookies and APIs', async ({ page }) => {
  const cleanup = [];
  const f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  try {
    await f.hook('independent-origin-init');
    await f.boards.drain();
    const port = new URL(f.h.webhook).port;
    const boardOrigin = `http://localhost:${port}`;
    f.h.store.run(
      "INSERT OR REPLACE INTO settings(key, value) VALUES('public_board.origin', ?)",
      JSON.stringify({ origin: boardOrigin, checked_at: new Date().toISOString() }),
    );

    // Log in on the console origin (127.0.0.1) so the browser holds a live console session cookie.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/settings/access');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('#settings-panel')).toContainText(boardOrigin);
    expect((await page.context().cookies(f.h.admin)).length).toBeGreaterThan(0);

    // Visiting a public board path on the console origin redirects 307 to the independent board origin.
    await page.goto(f.h.admin + '/boards/octo/hello/?tab=ci');
    await expect(page).toHaveURL(new RegExp(`^http://localhost:${port}/boards/octo/hello/\\?tab=ci`));
    await expect(page.locator('#repo-link')).toHaveText('octo/hello');
    await expect(page.locator('#tabs a')).toHaveText(['总览', 'Issue', 'PR', 'CI']);

    // Independent board origin carries zero console cookies and rejects all console/API routes with 404.
    expect(await page.context().cookies(boardOrigin)).toEqual([]);
    const apiStatus = await page.evaluate(async () => (await fetch('/api/auth/me')).status);
    expect(apiStatus).toBe(404);
    const healthStatus = await page.evaluate(async () => (await fetch('/healthz')).status);
    expect(healthStatus).toBe(404);

    // Root path on the independent board origin redirects to /dashboard/ on the same origin.
    await page.goto(boardOrigin + '/');
    await expect(page).toHaveURL(boardOrigin + '/dashboard/');
    await expect(page.getByRole('link', { name: /octo\/hello/ }).first()).toBeVisible();
    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('console multi-file board extension editor and single-repo launchpad.board-tab/v1 declarative renderer work end-to-end (#1541)', async ({ page }) => {
  const cleanup = [];
  const f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  try {
    const activated = await f.admin('/api/installations/101/activate', 'POST', { account_id: f.owner.id });
    expect(activated.status).toBe(201);
    await f.hook('ext-phase3-init');
    await f.boards.drain();

    // 1. Log in as admin and create, edit (v2), and roll back (v1) a multi-file board extension in #/projects/101/board.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/projects/101/board');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByTestId('board-extensions-card')).toBeVisible();

    await page.getByTestId('board-ext-create-btn').click();
    await expect(page.getByTestId('board-extension-editor')).toBeVisible();
    await page.locator('input[name="ext_slug"]').fill('e2e');
    await page.locator('input[name="ext_title"]').fill('E2E 回归');
    await page.locator('input[name="ext_cron"]').fill('30 2 * * *');
    await page.locator('input[name="ext_new_file_path"]').fill('helper.py');
    await page.getByRole('button', { name: '新建文件', exact: true }).click();
    await page.locator('textarea[name="ext_file_content"]').fill('def score(): return 4.6\n');

    for (const [width, height] of [[390, 844], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `ext-editor-${width}`).toBe(true);
    }

    await page.getByTestId('board-ext-save-btn').click();
    await expect(page.getByTestId('board-extension-editor')).toContainText('已创建（v1）');

    // Modify file to generate immutable v2, then roll back to v1 via version history.
    await page.locator('textarea[name="ext_file_content"]').fill('print("v2")\n');
    await page.locator('input[name="ext_summary"]').fill('Add v2 matrix output');
    await page.getByTestId('board-ext-save-btn').click();
    await expect(page.getByTestId('board-extension-editor')).toContainText('生成新版本 v2');
    await expect(page.getByTestId('board-ext-versions')).toContainText('Add v2 matrix output');

    await page.getByTestId('board-ext-versions').getByRole('button', { name: '回滚至此版本', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '确认回滚', exact: true }).click();
    await expect(page.getByTestId('board-extension-editor')).toContainText('已回滚至 v1');

    // 2. Seed a validated declarative tab.json covering all 5 components + filters and sync manifest.json.
    const activeJob = f.h.store.get('SELECT active_path FROM public_board_jobs WHERE repository_id=?', '101');
    const extDir = join(String(activeJob.active_path), 'board/data/ext/e2e');
    await mkdir(extDir, { recursive: true });
    const tabDoc = {
      schema: 'launchpad.board-tab/v1',
      generated_at: '2026-12-04T04:00:00Z',
      summary: '最近 7 天夜间 E2E 回归（涵盖 5 类声明式组件）',
      filters: [
        { id: 'branch', label: '分支', options: ['main', 'release/1.2'], default: 'main' },
      ],
      sections: [
        {
          id: 'overview-kpi',
          type: 'kpi_strip',
          title: '最新运行概览',
          items: [
            { label: '严格通过率', value: 94.3, unit: '%', delta: '+2.8%', tone: 'good' },
            { label: 'AI 综合评分', value: 4.52, unit: '/5', tone: 'good' },
            { label: '新增退化', value: 1, tone: 'bad' },
          ],
        },
        {
          id: 'main-trend',
          type: 'timeseries',
          title: '主干通过率趋势',
          filter_values: { branch: 'main' },
          x_labels: ['12/01', '12/02', '12/03', '12/04'],
          series: [
            { name: '通过率', values: [88.6, 90.0, 91.5, 94.3], unit: '%', tone: 'good' },
          ],
          runs: [
            { conclusion: 'success', sha: '1111111' },
            { conclusion: 'success', sha: '2222222' },
            { conclusion: 'failure', sha: '3333333', detail: '1 项超时' },
            { conclusion: 'success', sha: '4444444' },
          ],
        },
        {
          id: 'release-kpi',
          type: 'kpi_strip',
          title: '发布分支回归摘要',
          filter_values: { branch: 'release/1.2' },
          items: [{ label: '发布阻塞数', value: 0, tone: 'good' }],
        },
        {
          id: 'scenario-matrix',
          type: 'matrix',
          title: '核心场景每日矩阵',
          columns: ['12/03', '12/04'],
          rows: [
            {
              group: '核心对话',
              name: '多轮工具调用',
              cells: [
                { status: 'fail', text: '2.1', detail: '工具执行超时 30s' },
                { status: 'pass', text: '4.7' },
              ],
            },
            {
              group: '文档处理',
              name: 'PDF 报告导出',
              cells: [
                { status: 'pass', text: '4.6' },
                { status: 'pass', text: '4.8' },
              ],
            },
          ],
        },
        {
          id: 'issues-table',
          type: 'grouped_table',
          title: '异常与退化分列',
          groups: [
            {
              name: '产品失败',
              tone: 'bad',
              columns: ['场景', '耗时(s)', '原因'],
              rows: [
                ['PDF 导出', 12, '字体回退'],
                ['多轮工具调用', 30, { text: '超时', tone: 'bad', detail: '等待外部响应超 30 秒' }],
              ],
            },
          ],
        },
        {
          id: 'cov-tree',
          type: 'breakdown_tree',
          title: '模块覆盖率目录树',
          metrics: [{ id: 'lines', label: '行覆盖率', unit: '%' }],
          entries: [
            {
              path: 'src',
              label: 'src/',
              values: { lines: 88.5 },
              children: [
                { path: 'src/core', label: 'core/', values: { lines: 94.2 }, tone: 'good' },
              ],
            },
          ],
        },
      ],
    };
    await writeFile(join(extDir, 'tab.json'), JSON.stringify(tabDoc), 'utf8');
    await f.boards.syncManifestAndPruneExtension('101');

    // 3. Open the public board directly at #e2e on the independent board origin and verify dynamic tab nav, all 5 components, interactive controls, and mobile layout.
    await page.goto(f.boardOrigin + '/boards/octo/hello/#e2e');
    await expect(page.locator('#tabs a[data-tab="e2e"]')).toHaveText('E2E 回归');
    await expect(page.locator('#tabs a[data-tab="e2e"]')).toHaveAttribute('aria-current', 'page');
    const panel = page.locator('#tab-e2e');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.ext-toc')).toBeVisible();
    await expect(panel.locator('#ext-e2e-sec-main-trend svg .trend-line')).toHaveCount(1);
    await expect(panel.locator('#ext-e2e-sec-release-kpi')).toHaveCount(0);

    // Filter switching swaps visible sections cleanly.
    await panel.locator('select[data-ext-filter="branch"]').selectOption('release/1.2');
    await expect(panel.locator('#ext-e2e-sec-release-kpi')).toBeVisible();
    await expect(panel.locator('#ext-e2e-sec-main-trend')).toHaveCount(0);
    await panel.locator('select[data-ext-filter="branch"]').selectOption('main');
    await expect(panel.locator('#ext-e2e-sec-main-trend')).toBeVisible();

    // Clicking a matrix cell opens the detail drawer; closing hides it.
    await panel.locator('button.ext-cell.fail').click();
    await expect(page.locator('#drawer')).toBeVisible();
    await expect(page.locator('#drawer')).toContainText('工具执行超时 30s');
    await page.locator('#drawer [data-ext-drawer-close]').click();
    await expect(page.locator('#drawer')).toBeHidden();

    // Breakdown tree collapse/expand works cleanly.
    await expect(panel.locator('.ext-tree')).toContainText('core/');
    await panel.locator('.ext-tree-toggle').first().click();
    await expect(panel.locator('.ext-tree')).not.toContainText('core/');
    await panel.locator('.ext-tree-toggle').first().click();
    await expect(panel.locator('.ext-tree')).toContainText('core/');

    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(250);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `declarative-tab-${width}`).toBe(true);
    }

    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});

test('custom_app static sub-app renders in adaptive same-origin iframe on independent board origin with postMessage bridge and shared-origin isolation (#1541)', async ({ page }) => {
  const cleanup = [];
  const f = await publicBoardFixture({ after: fn => cleanup.push(fn) });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort());
  try {
    const activated = await f.admin('/api/installations/101/activate', 'POST', { account_id: f.owner.id });
    expect(activated.status).toBe(201);
    const port = new URL(f.h.webhook).port;
    const boardOrigin = `http://localhost:${port}`;
    f.h.store.run(
      "INSERT OR REPLACE INTO settings(key, value) VALUES('public_board.origin', ?)",
      JSON.stringify({ origin: boardOrigin, checked_at: new Date().toISOString() }),
    );
    await f.hook('custom-app-phase4-init');
    await f.boards.drain();

    // 1. Register a custom_app extension via API (now unlocked because independent public board origin is configured).
    const created = await f.admin('/api/repositories/101/board/extensions', 'POST', {
      slug: 'prod-metrics',
      title: '生产监控',
      render_mode: 'custom_app',
      enabled: true,
      entry_command: 'python3 collect.py',
      files: [
        { path: 'collect.py', content: 'print("ok")\n', encoding: 'utf8' },
        { path: 'app/index.html', content: '<!doctype html><html><body>placeholder</body></html>', encoding: 'utf8' },
      ],
    });
    expect(created.status).toBe(201);

    // 2. Seed published custom_app assets + extension data + secondary pages/report.html into active snapshot.
    const activeJob = f.h.store.get('SELECT active_path FROM public_board_jobs WHERE repository_id=?', '101');
    const dataDir = join(String(activeJob.active_path), 'board/data/ext/prod-metrics');
    const appDir = join(String(activeJob.active_path), 'board/apps/prod-metrics');
    const pagesDir = join(appDir, 'pages');
    await mkdir(dataDir, { recursive: true });
    await mkdir(pagesDir, { recursive: true });
    await writeFile(
      join(dataDir, 'metrics.json'),
      JSON.stringify({ service: 'gateway', p99_ms: 42, error_rate: 0.12, errors: ['timeout-upstream'] }),
      'utf8',
    );
    await writeFile(
      join(pagesDir, 'report.html'),
      '<!doctype html><html lang="zh-CN"><body><h1>二级 HTML 详细报告</h1><p id="detail-ok">report-ready</p></body></html>',
      'utf8',
    );
    await writeFile(
      join(appDir, 'index.html'),
      `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>生产监控</title></head>
<body style="margin:0;padding:16px;font-family:system-ui,sans-serif">
  <h1 id="app-title">生产实时监控</h1>
  <div id="metrics">loading</div>
  <div id="active-view">overview</div>
  <div>
    <button id="go-errors" type="button">查看异常详情</button>
    <a id="drill-report" href="./pages/report.html">二级报告</a>
  </div>
  <script src="./app.js"></script>
</body>
</html>`,
      'utf8',
    );
    await writeFile(
      join(appDir, 'app.js'),
      `(async () => {
  const slug = location.pathname.split('/apps/')[1]?.split('/')[0] || '';
  const viewEl = document.getElementById('active-view');
  const metricsEl = document.getElementById('metrics');
  const applyView = (raw) => {
    const view = (raw || '').replace(/^#/, '') || 'overview';
    viewEl.textContent = 'view:' + view;
    const height = view === 'errors' ? 1120 : 780;
    window.parent.postMessage({ type: 'board:resize', slug, height }, location.origin);
  };
  const res = await fetch('../../data/ext/' + encodeURIComponent(slug) + '/metrics.json', { cache: 'no-store' });
  const data = await res.json();
  metricsEl.textContent = data.service + ' p99=' + data.p99_ms + 'ms';
  applyView(location.hash);
  document.getElementById('go-errors').addEventListener('click', () => {
    history.replaceState(null, '', '#errors');
    applyView('errors');
    window.parent.postMessage({ type: 'board:hash', slug, hash: 'errors', push: true }, location.origin);
  });
  window.addEventListener('message', (ev) => {
    if (ev.origin === location.origin && ev.data?.type === 'board:hash' && typeof ev.data.hash === 'string') {
      const target = ev.data.hash ? '#' + ev.data.hash : '';
      if (location.hash !== target) history.replaceState(null, '', target || (location.pathname + location.search));
      applyView(ev.data.hash);
    }
  });
})();`,
      'utf8',
    );
    await f.boards.syncManifestAndPruneExtension('101');

    // 3. Log in on the console origin (127.0.0.1) so the browser holds a live console session cookie.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(f.h.admin + '/#/projects/101/board');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(f.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByTestId('board-extensions-card')).toBeVisible();
    expect((await page.context().cookies(f.h.admin)).length).toBeGreaterThan(0);

    // 4. Open the custom_app extension tab directly on the independent board origin with a deep sub-hash.
    await page.goto(`${boardOrigin}/boards/octo/hello/#prod-metrics/overview`);
    await expect(page.locator('#tabs a[data-tab="prod-metrics"]')).toHaveText('生产监控');
    await expect(page.locator('#tabs a[data-tab="prod-metrics"]')).toHaveAttribute('aria-current', 'page');

    const frameLocator = page.frameLocator('iframe[data-ext-app-frame="prod-metrics"]');
    await expect(frameLocator.locator('#metrics')).toHaveText('gateway p99=42ms');
    await expect(frameLocator.locator('#active-view')).toHaveText('view:overview');
    await expect(page.locator('[data-ext-app-loading="prod-metrics"]')).toBeHidden();

    // Adaptive height applied via board:resize postMessage.
    const frameEl = page.locator('iframe[data-ext-app-frame="prod-metrics"]');
    await expect(frameEl).toHaveCSS('height', '780px');

    // Independent origin carries zero console cookies and rejects /api/auth/me even from inside the custom_app iframe.
    expect(await page.context().cookies(boardOrigin)).toEqual([]);
    const iframeApiStatus = await frameLocator.locator('body').evaluate(async () => (await fetch('/api/auth/me')).status);
    expect(iframeApiStatus).toBe(404);

    // Stamp the iframe element in DOM to verify neither hash sync nor snapshot refresh destroys/reloads it.
    await frameEl.evaluate((el) => { el.dataset.liveStamp = 'keep-alive-1'; });

    // 5. Child -> parent board:hash (push: true) + board:resize updates URL, open-in-new-tab href, and height without reloading iframe.
    await frameLocator.locator('#go-errors').click();
    await expect(page).toHaveURL(new RegExp(`^http://localhost:${port}/boards/octo/hello/#prod-metrics/errors$`));
    await expect(frameEl).toHaveCSS('height', '1120px');
    await expect(page.locator('a[data-ext-app-open="prod-metrics"]')).toHaveAttribute('href', /#errors$/);
    expect(await frameEl.getAttribute('data-live-stamp')).toBe('keep-alive-1');

    // 6. Browser Back sends parent -> child board:hash into the SAME live iframe DOM element without reload.
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`^http://localhost:${port}/boards/octo/hello/#prod-metrics/overview$`));
    await expect(frameLocator.locator('#active-view')).toHaveText('view:overview');
    await expect(frameEl).toHaveCSS('height', '780px');
    expect(await frameEl.getAttribute('data-live-stamp')).toBe('keep-alive-1');

    // 7. Clicking snapshot refresh keeps the live custom_app iframe intact when version/timestamp are unchanged.
    await page.getByRole('button', { name: '刷新视图' }).click();
    await expect(frameLocator.locator('#metrics')).toHaveText('gateway p99=42ms');
    expect(await frameEl.getAttribute('data-live-stamp')).toBe('keep-alive-1');

    // 8. Responsive check at 1440x900 and 390x844 has zero horizontal overflow.
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(200);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `custom-app-${width}`).toBe(true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // 9. Clicking explicit reload replaces the iframe cleanly, and secondary pages/report.html is directly reachable.
    await page.locator('[data-ext-app-reload="prod-metrics"]').click();
    await expect(frameLocator.locator('#metrics')).toHaveText('gateway p99=42ms');
    expect(await frameEl.getAttribute('data-live-stamp')).toBeNull();

    await page.goto(`${boardOrigin}/boards/octo/hello/apps/prod-metrics/pages/report.html`);
    await expect(page.locator('#detail-ok')).toHaveText('report-ready');

    // 10. Clearing the independent board origin immediately returns 404 across ALL board routes (zero single-domain fallback).
    f.h.store.run("DELETE FROM settings WHERE key='public_board.origin'");
    const clearedBoardRes = await page.goto(`${f.h.webhook}/boards/octo/hello/#prod-metrics`);
    expect(clearedBoardRes?.status()).toBe(404);
    expect((await fetch(`${boardOrigin}/boards/octo/hello/`)).status).toBe(404);
    expect((await fetch(`${boardOrigin}/boards/octo/hello/apps/prod-metrics/index.html`)).status).toBe(404);
    expect((await fetch(`${f.h.webhook}/dashboard/`)).status).toBe(404);

    expect(errors).toEqual([]);
  } finally { for (const fn of cleanup.reverse()) await fn(); }
});
