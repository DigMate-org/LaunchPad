import { test, expect } from '@playwright/test';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';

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
    // Technical IDs and super-admin danger actions never appear on ordinary project settings.
    await expect(page.getByText('仓库 ID', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '禁用项目', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '删除项目', exact: true })).toHaveCount(0);

    // Super-admin controls live exclusively under #/projects/101/admin.
    await page.getByTestId('project-nav-admin').click();
    await expect(page).toHaveURL(/#\/projects\/101\/admin$/);
    await expect(page.getByRole('button', { name: '禁用项目', exact: true })).toBeVisible();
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
    await expect(page.getByRole('button', { name: '禁用项目', exact: true })).toHaveCount(0);
    await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBeLessThanOrEqual(390);
  } finally { await h.stop(); }
});
