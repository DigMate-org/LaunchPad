import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { harness, setup } from '../../fixtures/helpers.mjs';
import { assistantManager } from '../../fixtures/assistant-computer-fixture.mjs';
import { TaskEngine } from '../../../dist/agent/engine.js';

test('#1214 #1555 助手电脑继承全局默认资源与外网，仅单独维护临时目录软限额，窄屏无溢出', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const cleanups = [];
  const t = { after(fn) { cleanups.push(fn); } };
  const assistant = await assistantManager(t);
  const h = await harness(null, assistant.manager, store => ({
    engine: new TaskEngine(store, assistant.manager),
    assistantHomes: assistant.homes,
  }));
  try {
    const { password } = await setup(h);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto(h.admin + '/#/settings/assistant-computers');
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.locator('body.console-ready')).toHaveCount(1);

    await page.goto(h.admin + '/#/settings/assistant-computers');
    const resources = page.locator('section.side-card').filter({ has: page.getByRole('heading', { name: '资源与临时目录', level: 2, exact: true }) });
    await expect(resources).toBeVisible();
    const inherited = resources.getByTestId('assistant-inherited-defaults');
    await expect(inherited).toBeVisible();
    await expect(inherited).toContainText('2 核 CPU · 16 GB 内存 · 1024 进程');
    await expect(inherited).toContainText('可访问外网（独立隔离网络）');
    // Duplicate CPU/memory/PIDs/egress controls are removed from assistant computers settings (#1555).
    await expect(resources.locator('select')).toHaveCount(2);
    await expect(resources.locator('input[name=egress]')).toHaveCount(0);

    // Save assistant-specific ephemeral /workspace soft limit.
    await resources.locator('select[name=workspace_mb]').selectOption('4096');
    await resources.getByRole('button', { name: '保存', exact: true }).click();
    await expect(resources.getByText('已保存：新建的电脑立即使用，已有的在下一个回合重建')).toBeVisible();
    await expect(resources.locator('select[name=workspace_mb]')).toHaveValue('4096');

    // Navigate via the link to unified global defaults (#/settings/work-computers), disable egress and raise CPUs to 4.
    await resources.getByTestId('assistant-global-defaults-link').click();
    await expect(page).toHaveURL(/#\/settings\/work-computers$/);
    const defaultsCard = page.locator('#settings-panel section').filter({ has: page.getByRole('heading', { name: '默认资源', exact: true }) });
    await defaultsCard.locator('select[name=cpus]').selectOption('4');
    const globalEgress = defaultsCard.getByRole('checkbox', { name: /默认允许访问外网/ });
    await expect(globalEgress).toBeChecked();
    await globalEgress.uncheck();
    await defaultsCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(defaultsCard).toContainText('已保存');

    // Return to assistant computers: inherited baseline reflects 4 CPUs and no egress immediately.
    await page.goto(h.admin + '/#/settings/assistant-computers');
    await expect(inherited).toContainText('4 核 CPU · 16 GB 内存 · 1024 进程');
    await expect(inherited).toContainText('无外网');

    // Re-enable global egress and verify 390px layout + short viewport save button visibility.
    await resources.getByTestId('assistant-global-defaults-link').click();
    await globalEgress.check();
    await defaultsCard.getByRole('button', { name: '保存', exact: true }).click();
    await expect(defaultsCard).toContainText('已保存');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/settings/assistant-computers');
    await resources.scrollIntoViewIfNeeded();
    await expect(resources).toBeVisible();
    await expect(inherited).toContainText('可访问外网（独立隔离网络）');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // On a short mobile viewport, scrolling the save button into view keeps it clear of any fixed bottom bar.
    await page.setViewportSize({ width: 390, height: 640 });
    const saveButton = resources.getByRole('button', { name: '保存', exact: true });
    await saveButton.scrollIntoViewIfNeeded();
    const box = await saveButton.boundingBox();
    expect(box).not.toBeNull();
    const hitSave = await saveButton.evaluate((el, point) => {
      const top = document.elementFromPoint(point.x, point.y);
      return !!top && (top === el || el.contains(top));
    }, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
    expect(hitSave).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await h.stop();
    rmSync(h.directory, { recursive: true, force: true });
    for (const fn of cleanups.reverse()) await fn();
  }
});
