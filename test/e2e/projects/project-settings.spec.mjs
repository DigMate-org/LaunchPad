import { test, expect } from '@playwright/test';
import { identityFixture } from '../../fixtures/identity-fixture.mjs';
import { testPassword, harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { consoleSave } from '../helpers/console-save.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';

async function login(page, f, path, username = 'administrator', password = f.password) {
  await page.goto(f.h.admin + path);
  await page.getByLabel('用户名', { exact: true }).fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

test('settings preserve a draft across refresh and save errors, with separate confirmed lifecycle actions', async ({ page }) => {
  const f = await identityFixture(), errors = []; page.on('pageerror', err => errors.push(err.message));
  try {
    f.h.store.run("UPDATE installed_repositories SET private=1 WHERE repository_id='101'");
    await login(page, f, '/#/projects/101/basic');
    const branch = page.getByLabel('基准分支', { exact: true });
    await branch.fill('release/next');
    await expect(page.locator('.project-settings-layout')).toContainText('有未保存的更改');
    await page.getByRole('button', { name: '刷新项目设置', exact: true }).click();
    await expect(branch).toHaveValue('release/next');
    const group = branch.locator('xpath=ancestor::form');
    await page.route('**/api/repositories/101/policy', route => route.fulfill({ status: 503, json: { error: 'save_unavailable' } }));
    await consoleSave(page).click();
    await expect(group.getByRole('alert')).toContainText('save_unavailable'); await expect(branch).toHaveValue('release/next');
    await page.unroute('**/api/repositories/101/policy');
    await consoleSave(page).click();
    await expect(page.locator('#project-page .flash')).toHaveText('已保存');
    expect(f.h.store.get("SELECT base_branch FROM policies WHERE repository_id='101'").base_branch).toBe('release/next');
    for (const width of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => scrollTo(0, 0));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    // #1: the first-screen 项目概况 row carries the short stop/start action; the danger area lives on the admin page.
    await expect(page.getByRole('button', { name: '停用', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '停用项目', exact: true })).toHaveCount(0);
    // Super-admin lifecycle and public board visibility controls live in #/projects/101/admin (#1555).
    await page.getByTestId('project-nav-admin').click();
    await expect(page).toHaveURL(/#\/projects\/101\/admin$/);
    const danger = page.locator('.project-danger');
    await danger.getByRole('button', { name: '停用项目', exact: true }).click();
    const dialog = page.getByRole('dialog'); await expect(dialog).toContainText('正在执行的任务会中止'); await expect(dialog).toContainText('公开看板');
    await dialog.getByRole('button', { name: '取消', exact: true }).click();
    expect(f.h.store.get("SELECT enabled FROM policies WHERE repository_id='101'").enabled).toBe(1);
    await page.route('**/api/installations/101/disable', route => route.fulfill({ status: 503, json: { error: 'disable_unavailable' } }));
    await danger.getByRole('button', { name: '停用项目', exact: true }).click();
    await dialog.getByRole('button', { name: '停用', exact: true }).click();
    await expect(danger.getByRole('alert')).toContainText('disable_unavailable');
    await expect(danger.getByRole('button', { name: '停用项目', exact: true })).toBeEnabled();
    const visibility = page.getByTestId('admin-board-visibility');
    const publish = visibility.getByRole('button', { name: '开启公开看板', exact: true });
    // Without an independent public-board origin, enabling the board stays disabled.
    await expect(publish).toBeDisabled();
    f.h.store.run(
      "INSERT OR REPLACE INTO settings(key,value) VALUES('public_board.origin',?)",
      JSON.stringify({ origin: 'https://boards.example.test', checked_at: new Date().toISOString() }),
    );
    await page.getByRole('button', { name: '刷新项目设置', exact: true }).click();
    await expect(publish).toBeEnabled();
    await publish.click(); await expect(dialog).toContainText('私有仓');
    await dialog.getByRole('button', { name: '取消', exact: true }).click(); await expect(publish).toBeVisible();
    await publish.click(); await dialog.getByRole('button', { name: '开启公开看板', exact: true }).click();
    await expect(visibility.getByRole('button', { name: '关闭公开看板', exact: true })).toBeVisible();
    expect(f.h.store.get("SELECT enabled FROM public_board_settings WHERE repository_id='101'").enabled).toBe(1);
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('a delayed settings receipt cannot replace the next project or its unsaved draft', async ({ page }) => {
  const f = await identityFixture(); let release = () => {};
  try {
    const otherBranch = f.h.store.get("SELECT base_branch FROM policies WHERE repository_id='201'").base_branch;
    await login(page, f, '/#/projects/101/basic');
    await page.getByLabel('基准分支', { exact: true }).fill('old-project-branch');
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/repositories/101/policy', async route => { await gate; await route.continue(); });
    await consoleSave(page).click();
    await page.evaluate(() => { location.hash = '#/projects/201/basic'; });
    await expect(page.locator('#project-page .project-head h1')).toHaveText('自动化与权限');
    await expect(page.locator('#project-page .project-head .project-head-scope')).toHaveText('other / project-201');
    await expect(page.getByLabel('基准分支', { exact: true })).toHaveValue(otherBranch);
    await page.getByLabel('基准分支', { exact: true }).fill('new-project-draft');
    release(); await page.unrouteAll({ behavior: 'wait' });
    await expect(page).toHaveURL(/#\/projects\/201\/basic$/);
    await expect(page.getByLabel('基准分支', { exact: true })).toHaveValue('new-project-draft');
    await expect.poll(() => f.h.store.get("SELECT base_branch FROM policies WHERE repository_id='101'").base_branch).toBe('old-project-branch');
    expect(f.h.store.get("SELECT base_branch FROM policies WHERE repository_id='201'").base_branch).toBe(otherBranch);
  } finally { release(); await f.close(); }
});

test('project members show inherited and explicit sources, and removing a local assignment preserves inheritance', async ({ page }) => {
  const f = await identityFixture(), errors = []; page.on('pageerror', err => errors.push(err.message));
  try {
    const password = testPassword();
    const created = await f.admin('/api/users', 'POST', { username: 'inherited-member', password, repository_ids: ['101'], organization_ids: ['10'] });
    const user = created.value.user;
    await login(page, f, '/#/projects/101/members');
    await expect(page.locator('.project-member-list')).toContainText('来自组织授权（继承）');
    await expect(page.locator('.project-member-list')).toContainText('本项目手动分配');
    for (const width of [320, 390, 768, 1024, 1440, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => scrollTo(0, 0));
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    // Legacy super-admin project administrator assignment card lives in #/projects/101/admin (#1555).
    await page.getByTestId('project-nav-admin').click();
    await expect(page).toHaveURL(/#\/projects\/101\/admin$/);
    const assignment = page.getByTestId('admin-legacy-members').locator('.history li').filter({ hasText: 'inherited-member' });
    await assignment.getByRole('button', { name: '移除', exact: true }).click();
    const dialog = page.getByRole('dialog'); await expect(dialog).toContainText('来自组织和 GitHub 的权限');
    await dialog.getByRole('button', { name: '移除分配', exact: true }).click();
    await expect(assignment.getByRole('button', { name: '移除', exact: true })).toHaveCount(0);
    expect(f.h.store.get('SELECT 1 FROM project_admin_assignments WHERE user_id=? AND repository_id=?', user.id, '101')).toBeUndefined();
    expect(f.h.store.get('SELECT 1 FROM project_admin_organizations WHERE user_id=?', user.id)).toBeTruthy();
    await page.goto(f.h.admin + '/#/projects/101/members');
    await expect(page.locator('.project-member-list')).toContainText('来自组织授权（继承）');
    expect(errors).toEqual([]);
  } finally { await f.close(); }
});

test('member read failures replace previous grants, and a project administrator delegates and revokes by GitHub login (#847)', async ({ page, browser }) => {
  const f = await identityFixture(); let blocked = false;
  try {
    // Someone who signed in with GitHub once, without any permission on the repository.
    Object.assign(f.state, { id: 43, login: 'helper', owner: false, permission: 'none' }); await f.login();
    const password = testPassword(); await f.admin('/api/users', 'POST', { username: 'project-member', password, repository_ids: ['101'] });
    await login(page, f, '/#/projects/101/members');
    await expect(page.locator('.project-member-list')).toContainText('project-member');
    await page.route('**/api/repositories/101/members', route => blocked ? route.fulfill({ status: 403, json: { error: 'capability_forbidden' } }) : route.continue());
    blocked = true; await page.getByRole('button', { name: '刷新成员权限', exact: true }).click();
    await expect(page.getByRole('heading', { name: '成员权限读取失败' })).toBeVisible();
    await expect(page.locator('.project-member-list')).toHaveCount(0);
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } }), member = await context.newPage();
    try {
      await login(member, f, '/#/projects/101/members', 'project-member', password);
      await expect(member.locator('.project-nav a')).toHaveCount(6);
      await expect(member.locator('.project-nav a[href="#/projects/101/members"]')).toHaveCount(1);
      await expect(member.locator('.project-nav a[href="#/projects/101/admin"]')).toHaveCount(0);
      await expect(member.locator('.project-nav [aria-current=page]')).toHaveText('成员与集成');
      await expect(member.getByLabel('当前页面',{exact:true})).toHaveValue('#/projects/101/members');
      await expect(member.locator('.project-member-list')).toContainText('project-member');
      await expect(member.getByLabel('添加项目管理员', { exact: true })).toHaveCount(0);
      // #847: a project administrator delegates inside the project, by GitHub login, and revokes it again.
      await expect(member.getByRole('heading', { name: '授权成员', exact: true })).toBeVisible();
      const githubLogin = member.getByLabel('被授权人的 GitHub 用户名', { exact: true });
      await githubLogin.fill('nobody-here'); await member.getByRole('button', { name: '授权', exact: true }).click();
      await expect(member.getByText('没有找到用这个 GitHub 用户名登录过本平台的账号。')).toBeVisible();
      await githubLogin.fill('helper');
      await member.getByLabel('授权级别', { exact: true }).selectOption({ label: '成员：提问、创建任务、管理自己发起的任务' });
      await member.getByRole('button', { name: '授权', exact: true }).click();
      const delegated = member.locator('.project-member', { hasText: 'helper' });
      await expect(delegated).toContainText('项目管理员 project-member 授予');
      await expect(githubLogin).toHaveValue('');
      await delegated.getByRole('button', { name: '撤销这条授权', exact: true }).click();
      await member.getByRole('dialog').getByRole('button', { name: '撤销', exact: true }).click();
      await expect(member.locator('.project-member', { hasText: 'helper' })).toContainText('已撤销');
      await expect(member.locator('.project-member', { hasText: 'helper' }).getByRole('button', { name: '撤销这条授权' })).toHaveCount(0);
      // #1555: the legacy super-admin assignment card is absent from ordinary members page; grants span full width.
      await expect(member.locator('.members-layout-single > *')).toHaveCount(1);
      await member.setViewportSize({ width: 1440, height: 900 });
      const widths = await member.locator('.members-layout').evaluate(grid => ({ grid: grid.getBoundingClientRect().width,
        card: [...grid.children].find(child => !child.hidden).getBoundingClientRect().width }));
      expect(Math.abs(widths.card - widths.grid)).toBeLessThanOrEqual(1);
      await member.setViewportSize({ width: 390, height: 844 });
      expect(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally { await context.close(); }
  } finally { await f.close(); }
});

test('a late successful member read cannot replace a newer permission error', async ({ page }) => {
  const f = await identityFixture(); let release = () => {}, count = 0;
  try {
    await login(page, f, '/#/projects/101/members');
    await expect(page.getByRole('button', { name: '刷新成员权限', exact: true })).toBeVisible();
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/repositories/101/members', async route => {
      if (++count > 1) return route.fulfill({ status: 403, json: { error: 'capability_forbidden' } });
      const response = await route.fetch(); await gate; await route.fulfill({ response });
    });
    await page.getByRole('button', { name: '刷新成员权限', exact: true }).click();
    await expect.poll(() => count).toBe(1);
    await page.getByRole('button', { name: '刷新成员权限', exact: true }).click();
    await expect(page.getByRole('heading', { name: '成员权限读取失败' })).toBeVisible();
    release(); await page.unrouteAll({ behavior: 'wait' });
    await expect(page.getByRole('heading', { name: '成员权限读取失败' })).toBeVisible();
    await expect(page.locator('.project-member-list')).toHaveCount(0);
  } finally { release(); await f.close(); }
});

test.describe('basic-layering', () => {
  async function loginBasic(page, h, password) {
    await page.goto(h.admin + '/#/projects/101/basic');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByLabel('基准分支', { exact: true })).toBeVisible();
  }

  test('#1555 自动化与权限合并常用策略与事件开关，技术信息与危险操作隔离到超管设置', async ({ page }) => {
    test.setTimeout(90000);
    const h = await harness(undefined, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
    try {
      const { admin, password } = await setup(h), a = await account(admin);
      await repository(admin, a.id, '101');

      await page.setViewportSize({ width: 1440, height: 900 });
      await loginBasic(page, h, password);
      await expect(page.locator('.project-head h1')).toHaveText('自动化与权限');
      await expect(page.getByLabel('只读', { exact: true })).toBeVisible();
      await expect(page.getByLabel('可开 PR', { exact: true })).toBeVisible();
      await expect(page.getByLabel('基准分支', { exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: '监听的事件来源', exact: true })).toBeVisible();
      // Labels stay first-screen settings; retired rule sources and overview summary card are absent.
      await expect(page.getByLabel('检视标签', { exact: true })).toHaveValue('bot-reviewed');
      await expect(page.getByLabel('开发标签', { exact: true })).toHaveValue('bot-develop');
      await expect(page.getByLabel('开发中标签', { exact: true })).toHaveValue('bot-developing');
      await expect(page.locator('#project-page')).not.toContainText('当前配置一览');
      await expect(page.locator('#project-page')).not.toContainText('规则来源');
      // Technical IDs and the danger card never appear on ordinary project settings; the short 停用 action does.
      await expect(page.getByText('仓库 ID', { exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '停用', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '停用项目', exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '删除项目', exact: true })).toHaveCount(0);

      // Super-admin controls live exclusively under #/projects/101/admin.
      await page.getByTestId('project-nav-admin').click();
      await expect(page).toHaveURL(/#\/projects\/101\/admin$/);
      await expect(page.getByRole('button', { name: '停用项目', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '删除项目', exact: true })).toBeVisible();
      const techFold = page.getByTestId('admin-tech-info');
      await expect(techFold).not.toHaveAttribute('open', /.+/);
      await expect(page.getByText('仓库 ID', { exact: true })).toBeHidden();
      await techFold.locator('summary').click();
      await expect(page.getByText('仓库 ID', { exact: true })).toBeVisible();
      await expect(page.locator('#project-page')).toContainText('处理账号');

      // Narrow mobile layout stays clean without horizontal overflow on both pages.
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);
      await page.goto(h.admin + '/#/projects/101/basic');
      await expect(page.getByLabel('基准分支', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '停用项目', exact: true })).toHaveCount(0);
      await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);
    } finally { await h.stop(); }
  });
});

test.describe('project-danger-tasks', () => {
  // #226 项目设置 · 危险区: before disabling a project an administrator can see how much work is in flight
  // right now, and a failed count never degrades into "nothing is running".
  const seed = (f, rows) => rows.forEach(([id, status]) => f.h.store.run(
    `INSERT INTO tasks(id,repository_id,object_number,kind,status,summary,input,result,created_at,updated_at)
     VALUES(?,'101',1,'review.issue',?,?,'{}',NULL,'2026-11-11T12:00:00.000Z','2026-11-11T12:00:00.000Z')`,
    id, status, id));

  test('the danger zone states how many tasks a disable would stop, and never reports an unreadable count as zero', async ({ page }) => {
    const f = await identityFixture(), errors = [];
    page.on('pageerror', err => errors.push(err.message));
    try {
      seed(f, [['danger-run-a', 'running'], ['danger-run-b', 'implementing'], ['danger-run-c', 'succeeded']]);
      // The legacy single-project settings address redirects to the one project editor (#480); there the refresh action is
      // named 刷新项目设置, and the danger zone it re-reads is unchanged.
      await page.goto(f.h.admin + '/#/settings/projects/101');
      await page.getByLabel('用户名', { exact: true }).fill('administrator');
      await page.getByLabel('密码', { exact: true }).fill(f.password);
      await page.getByRole('button', { name: '登录', exact: true }).click();
      await expect(page).toHaveURL(/#\/projects\/101\/basic$/);
      // Super-admin danger zone lives in #/projects/101/admin (#1555) with the same 刷新项目设置 header action.
      await page.getByTestId('project-nav-admin').click();
      await expect(page).toHaveURL(/#\/projects\/101\/admin$/);
      const impact = page.locator('[data-project-danger-tasks]');
      await expect(impact).toBeVisible();
      await expect(impact).toContainText('当前 2 项任务在推进中');
      await expect(page.locator('.project-danger a[href="#/projects/101/overview/active"]')).toHaveText(/查看推进中的任务/);

      // A count that cannot be read is not zero: the line says so and offers the existing refresh.
      await page.route('**/api/tasks?**', route => route.fulfill({ status: 503, json: { error: 'tasks_unavailable' } }));
      await page.getByRole('button', { name: '刷新项目设置', exact: true }).click();
      await expect(impact).toContainText('暂时无法读取推进中的任务数');
      await expect(impact).toContainText('不按零处理');
      await page.unroute('**/api/tasks?**');

      // No work in flight is stated as such instead of leaving the previous count behind.
      f.h.store.run("DELETE FROM tasks WHERE id LIKE 'danger-%'");
      await page.getByRole('button', { name: '刷新项目设置', exact: true }).click();
      await expect(impact).toContainText('当前没有推进中的任务');
      await expect(impact).not.toContainText('项任务在推进中');
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('eval-task-bank-ui', () => {
  // #83 评测题库界面：默认关闭的实验性功能。关闭时超管设置页与开启前完全一致（零布局差异、零新请求），
  // 开关卡片是唯一新增物；开启后出现「评测题库」页签，走真实 /api/eval 消费链路。
  const evalRequests = page => {
    const paths = [];
    page.on('request', request => { if (request.url().includes('/api/eval')) paths.push(request.url()); });
    return paths;
  };

  test('the default-off flag leaves the super-admin settings page byte-identical apart from the toggle card', async ({ page }) => {
    const f = await identityFixture(), errors = []; page.on('pageerror', err => errors.push(err.message));
    try {
      const evalPaths = evalRequests(page);
      await login(page, f, '/#/projects/101/admin');
      // The toggle card is the only new element; it names the feature and its default-off state.
      const flagCard = page.getByTestId('admin-eval-bank-flag');
      await expect(flagCard).toContainText('实验性 · 未正式发布');
      await expect(flagCard).toContainText('已关闭（默认关闭）');
      // No eval tab in the settings sub-navigation, and no eval bank content anywhere.
      const tabs = page.getByRole('navigation', { name: '超管设置页签' });
      await expect(tabs.getByRole('link')).toHaveText(['管控与状态', '资源与节点', 'SSH 主机']);
      await expect(page.getByTestId('admin-eval-bank')).toHaveCount(0);
      // A stale ?tab=eval address falls back to the controls tab instead of rendering eval content.
      await page.goto(f.h.admin + '/#/projects/101/admin?tab=eval');
      await expect(page).toHaveURL(/#\/projects\/101\/admin\?tab=eval$/);
      await expect(tabs.locator('[aria-current=page]')).toHaveText('管控与状态');
      await expect(page.getByTestId('admin-eval-bank')).toHaveCount(0);
      // Red line: with the flag off the console never asks the eval API at all.
      expect(evalPaths).toEqual([]);
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });

  test('enabling the flag reveals the experimental tab: create set, create task, edit expected in detail, import, retire', async ({ page }) => {
    const f = await identityFixture(), errors = []; page.on('pageerror', err => errors.push(err.message));
    try {
      // A finished task in the project history becomes an importable benchmark candidate.
      f.h.store.run(
        `INSERT INTO tasks(id,repository_id,object_number,kind,status,summary,input,result,created_at,updated_at)
         VALUES('import-src-1','101',1,'review.issue','succeeded','修复登录超时','{}',NULL,'2026-11-11T12:00:00.000Z','2026-11-11T12:00:00.000Z')`);
      await login(page, f, '/#/projects/101/admin');
      await page.getByTestId('admin-eval-bank-flag').getByRole('button', { name: '开启评测题库界面', exact: true }).click();
      // The toggle persists and the settings page re-renders with the experimental tab.
      await expect(page.getByTestId('admin-tab-eval')).toBeVisible();
      expect(f.h.store.get("SELECT value FROM settings WHERE key='eval.task_bank_ui'").value).toBe('1');
      await page.getByTestId('admin-tab-eval').click();
      await expect(page).toHaveURL(/#\/projects\/101\/admin\?tab=eval$/);
      await expect(page.getByTestId('admin-eval-bank')).toContainText('实验性 · 未正式发布');

      // Create a set; the list shows it with its counts.
      await page.getByRole('button', { name: '新建题集', exact: true }).click();
      await page.getByLabel('名称（必填，不超过 120 字符）', { exact: true }).fill('冒烟题集');
      await page.getByRole('button', { name: '保存题集', exact: true }).click();
      await expect(page.getByTestId('admin-eval-sets')).toContainText('题集已创建。');
      await expect(page.getByTestId('admin-eval-sets')).toContainText('冒烟题集');

      // Manage its tasks: the create form has no expected editor (the answer is completed in detail).
      await page.getByRole('button', { name: '管理题目', exact: true }).click();
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('评测题目 — 冒烟题集');
      await page.getByRole('button', { name: '新建题目', exact: true }).click();
      await expect(page.getByTestId('admin-eval-task-create')).toBeVisible();
      await expect(page.getByTestId('admin-eval-task-create').getByLabel(/expected（期望答案/)).toHaveCount(0);
      await page.getByLabel('标题（必填，不超过 200 字符）', { exact: true }).fill('修复登录超时');
      await page.getByLabel('题面（必填，不超过 60000 字符）', { exact: true }).fill('登录 30 秒后掉线，请定位会话过期处理。');
      await page.getByRole('button', { name: '保存题目', exact: true }).click();
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('题目已创建。期望答案请在题目详情中补充。');

      // Import from task history: only "what happened"; the answer still needs a human in detail.
      await page.getByTestId('admin-eval-import').getByLabel('任务 ID（必填）', { exact: true }).fill('import-src-1');
      await page.getByRole('button', { name: '导入这道任务', exact: true }).click();
      await expect(page.getByTestId('admin-eval-import')).toContainText('已导入。期望答案请在题目详情中补充。');

      // The detail view is the only surface that shows and edits the benchmark-private answer.
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('修复登录超时');
      await expect(page.getByTestId('admin-eval-tasks')).not.toContainText('"verdict":"complete"');
      await page.getByRole('button', { name: '详情', exact: true }).first().click();
      const expectedEditor = page.getByLabel('expected（期望答案，仅此处可见与编辑）');
      await expect(expectedEditor).toHaveValue('{}');
      await expectedEditor.fill('{"verdict":"complete","checks":[{"id":"session","kind":"regex","value":"token 刷新"}]}');
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('题目已保存。');
      const stored = f.h.store.get("SELECT expected FROM eval_tasks WHERE source='manual'");
      expect(JSON.parse(stored.expected).verdict).toBe('complete');

      // Back on the list the answer stays server-side only; retiring needs a confirmation.
      await expect(page.getByTestId('admin-eval-tasks')).not.toContainText('"verdict":"complete"');
      await page.getByRole('button', { name: '退役', exact: true }).first().click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toContainText('退役这道题目？');
      await expect(dialog).toContainText('不能恢复为活跃');
      await dialog.getByRole('button', { name: '退役', exact: true }).click();
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('题目已退役。');
      await expect(page.getByTestId('admin-eval-tasks')).toContainText('已退役');
      expect(f.h.store.get("SELECT COUNT(*) AS n FROM eval_tasks WHERE status='retired'").n).toBe(1);
      expect(errors).toEqual([]);
    } finally { await f.close(); }
  });
});

test.describe('flatten-settings-nav', () => {
  const ordinarySettings = [['自动化与权限','basic'],['角色与工作流','roles'],['模型','model'],['运行环境','machine'],['定时与通知','schedules'],['成员与集成','members']];
  const superSettings = [...ordinarySettings, ['超管设置','admin']];
  const manager = { call: async (_method, path) => ({ repository_id: path.split('/')[3], generation: 1, state: 'ready', desired: 'ready', revision: 1, computer: {} }) };

  test('project settings expose 6 ordinary categories + isolated super-admin category and share the phone picker', async ({ page, browser }) => {
    test.setTimeout(120000);
    const h = await harness(undefined, manager, store => ({ engine: new TaskEngine(store, { call: async () => null }) })), errors=[];
    page.on('pageerror', e=>errors.push(e.message));
    try {
      const { admin, password }=await setup(h), a=await account(admin); await repository(admin,a.id,'101');
      const memberPassword = testPassword();
      await admin('/api/users', 'POST', { username: 'nav-member', password: memberPassword, role: 'project_admin', repository_ids: ['101'] });

      await page.goto(h.admin+'/#/projects/101/basic');
      await page.getByLabel('用户名',{exact:true}).fill('administrator'); await page.getByLabel('密码',{exact:true}).fill(password);
      await page.getByRole('button',{name:'登录',exact:true}).click();
      const categories=page.getByRole('navigation',{name:'项目设置类别',includeHidden:true}), picker=page.getByLabel('当前页面',{exact:true});
      for(const width of [1440,768,390]) {
        await page.setViewportSize({width,height:1000});
        for(const [caption,key] of superSettings) {
          if(width>=768) await categories.getByRole('link',{name:caption,exact:true}).click();
          else await picker.selectOption('#/projects/101/'+key);
          await expect(page).toHaveURL(new RegExp('#/projects/101/'+key+'$'));
          await expect(page.locator('#project-page .project-head h1')).toHaveText(caption);
          await expect(page.locator('#project-page .project-content > .console-state-loading')).toHaveCount(0);
          await expect(categories.getByRole('link',{includeHidden:true})).toHaveText(superSettings.map(([name])=>name));
          await expect(categories.locator('[aria-current=page]')).toHaveText(caption);
          await expect(picker).toHaveValue('#/projects/101/'+key);
          expect(await picker.locator('optgroup[label="设置"] option').evaluateAll(nodes=>nodes.map(n=>n.value))).toEqual(ordinarySettings.map(([,id])=>'#/projects/101/'+id));
          expect(await picker.locator('optgroup[label="超管管控"] option').evaluateAll(nodes=>nodes.map(n=>n.value))).toEqual(['#/projects/101/admin']);
          if(width>=768) {
            await expect(page.locator('#tabs [aria-current=page]')).toHaveText('项目设置');
            for(const item of await categories.getByRole('link',{includeHidden:true}).all()) await expect(item).toBeInViewport({ratio:1});
          } else await expect(categories).toBeHidden();
          expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
        }
      }
      await page.reload(); await expect(categories.locator('[aria-current=page]')).toHaveText('超管设置');

      // Non-super-admin project_admin sees ONLY the 6 ordinary settings categories and zero super-admin group.
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } }), member = await ctx.newPage();
      try {
        await member.goto(h.admin + '/#/projects/101/basic');
        await member.getByLabel('用户名', { exact: true }).fill('nav-member');
        await member.getByLabel('密码', { exact: true }).fill(memberPassword);
        await member.getByRole('button', { name: '登录', exact: true }).click();
        const memberNav = member.getByRole('navigation', { name: '项目设置类别', includeHidden: true });
        const memberPicker = member.getByLabel('当前页面', { exact: true });
        await expect(memberNav.getByRole('link', { includeHidden: true })).toHaveText(ordinarySettings.map(([name]) => name));
        await expect(memberPicker.locator('optgroup[label="超管管控"]')).toHaveCount(0);
        await member.goto(h.admin + '/#/projects/101/admin');
        await expect(member.locator('[data-page-not-found="project"]')).toBeVisible();
      } finally { await ctx.close(); }
      expect(errors).toEqual([]);
    } finally {await h.stop();}
  });
});
