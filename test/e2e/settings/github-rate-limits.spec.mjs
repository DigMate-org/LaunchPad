import { test, expect } from '@playwright/test';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { harness, setup, account } from '../../fixtures/helpers.mjs';
import { InstallationSync } from '../../../dist/app/installations.js';
import { appBucket, installationBucket, observe, refused } from '../../../dist/github/rate-limits.js';
import { classifyGithubRequest, storeGithubPacer } from '../../../dist/github/pacer.js';

test('全局设置按账号、App 和组织显示平台排队限流状态（数值与图表）及 GitHub 请求额度，「探测」与「刷新状态」正常生效', async ({ page }) => {
  const reset = Date.now() + 30 * 60_000, seconds = ms => String(Math.floor(ms / 1000));
  // GitHub answers the Token account's GET /user and GET /rate_limit; nothing else is needed for a probe.
  let githubHits = 0;
  const github = createServer((req, res) => {
    githubHits += 1;
    const value = req.url === '/user' ? { id: 900, login: 'dept-bot' }
      : req.url === '/rate_limit' ? { resources: { core: { limit: 5000, remaining: 4321, used: 679, reset: Number(seconds(reset)) }, graphql: { limit: 5000, remaining: 5000, used: 0, reset: Number(seconds(reset)) } } } : null;
    res.writeHead(value ? 200 : 404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value || {}));
  });
  github.listen(0, '127.0.0.1'); await once(github, 'listening');
  const h = await harness(undefined, undefined, store => ({ installations: new InstallationSync(store, 'http://127.0.0.1:' + github.address().port) })), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    const { admin, password } = await setup(h), bot = await account(admin, { name: '部门机器人' });
    const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const app = await account(admin, { name: 'agent-ci-infra-bot', type: 'github_app', app_id: '123', private_key: privateKey, token: undefined });
    const headers = remaining => new Headers({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-used': String(5000 - remaining), 'x-ratelimit-reset': seconds(reset), 'x-ratelimit-resource': 'core' });
    const instOk = installationBucket(app.id, '175700149', 'openJiuwen-ai');
    const instBlocked = installationBucket(app.id, '175700150', 'example-org');
    observe(h.store, appBucket(app.id), headers(4990));
    observe(h.store, instOk, headers(300));
    refused(h.store, instBlocked, headers(0));
    // Record live pacer activity on the installation buckets so both numeric KPIs and SVG charts render real values.
    const pacer = storeGithubPacer(h.store);
    await pacer.run(instOk, classifyGithubRequest('POST', '/repos/openJiuwen-ai/demo/issues/1/comments'), async () => ({ ok: true }));
    await pacer.run(instOk, classifyGithubRequest('GET', '/repos/openJiuwen-ai/demo/pulls/1'), async () => ({ ok: true }));
    pacer.recordBlocked(instBlocked);

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(h.admin + '/#/settings/accounts'); await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password); await page.getByRole('button', { name: '登录', exact: true }).click();

    // 1. Platform pacing & queue status card (numeric KPIs, 60-minute SVG timeline chart, and per-bucket water-level meters).
    const pacingCard = page.locator('.side-card').filter({ has: page.getByRole('heading', { name: '平台排队限流状态' }) });
    await expect(pacingCard).toBeVisible();
    await expect(pacingCard).toContainText('6 积分');
    await expect(pacingCard).toContainText('写入 1 · 读取 1');
    await expect(pacingCard).toContainText('1 次写入');
    await expect(pacingCard).toContainText('受限桶 1 · 等待任务 0');
    await expect(pacingCard.locator('svg.pacing-timeline-svg')).toBeVisible();
    await expect(pacingCard.locator('.pacing-bar-write')).toHaveCount(1);
    await expect(pacingCard.locator('.pacing-bar-read')).toHaveCount(1);
    await expect(pacingCard.locator('.pacing-bar-throttle')).toHaveCount(1);
    await expect(pacingCard.locator('.pacing-bucket-card')).toHaveCount(3);
    await expect(pacingCard.locator('svg.pacing-meter-svg')).toHaveCount(12);
    // Refresh status reads local telemetry without spending GitHub API calls.
    const hitsBeforeRefresh = githubHits;
    await pacingCard.getByRole('button', { name: '刷新状态', exact: true }).click();
    await expect(pacingCard).toContainText('已刷新平台排队限流状态');
    expect(githubHits).toBe(hitsBeforeRefresh);

    // 2. Existing GitHub API rate limits card remains intact.
    const card = page.locator('.side-card').filter({ has: page.getByRole('heading', { name: 'GitHub 请求额度' }) });
    const rows = card.locator('tbody tr');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('App 自身（JWT） · REST'); await expect(rows.nth(0)).toContainText('正常');
    // Installations follow the App's own window, by organization name.
    await expect(rows.nth(1)).toContainText('example-org 上的 App 安装（175700150）'); await expect(rows.nth(1)).toContainText(/流控中，\d\d:\d\d:\d\d 后继续/);
    await expect(rows.nth(2)).toContainText('openJiuwen-ai 上的 App 安装（175700149） · REST'); await expect(rows.nth(2)).toContainText('将用完');
    await expect(card).toContainText('部门机器人（Token 账号）'); await expect(card).toContainText('还没有记录，点「探测」读取。');
    // Probing the bot account reads its windows now and refreshes both cards.
    const section = card.locator('.settings-list-head').filter({ hasText: '部门机器人' });
    await section.getByRole('button', { name: '探测', exact: true }).click();
    await expect(card).toContainText('已读取 部门机器人 的请求额度');
    await expect(rows).toHaveCount(5); await expect(card).toContainText('Token 用户 dept-bot · REST'); await expect(card).toContainText('4321');
    await expect(pacingCard.locator('.pacing-bucket-card')).toHaveCount(4);
    expect(h.store.get("SELECT remaining FROM github_rate_limits WHERE bucket=?", 'user:' + bot.id).remaining).toBe(4321);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // 3. Mobile 390x844 layout stays clean with zero horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 }); await page.reload(); await expect(rows).toHaveCount(5);
    await expect(pacingCard.locator('svg.pacing-timeline-svg')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await h.stop(); rmSync(h.directory, { recursive: true, force: true }); await new Promise(resolve => github.close(resolve)); }
});
