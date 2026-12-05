import { test, expect } from '@playwright/test';
import { generateKeyPairSync } from 'node:crypto';
import { harness, setup, account } from '../../fixtures/helpers.mjs';
import { commitInstallationProjection } from '../../../dist/installations/projection.js';

const pem = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

function seedAppInstall(store, acc, installationId, repos) {
  const now = new Date().toISOString();
  for (const repo of repos) {
    store.run(
      `INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at,permissions,events,permissions_at)
       VALUES(?,?,?,?,?,?,0,1,?,?,?,?)
       ON CONFLICT(account_id,repository_id) DO UPDATE SET installation_id=excluded.installation_id,installed=1,synced_at=excluded.synced_at`,
      acc.id,
      String(repo.id),
      String(installationId),
      repo.full_name,
      String(repo.owner_id),
      repo.owner_login,
      now,
      JSON.stringify({ contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' }),
      JSON.stringify(['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment']),
      now,
    );
  }
  const accountRow = store.get('SELECT * FROM accounts WHERE id=?', acc.id);
  commitInstallationProjection(
    store,
    accountRow,
    [{
      id: Number(installationId),
      app_id: Number(acc.app_id),
      account: { id: Number(repos[0].owner_id), login: repos[0].owner_login, type: 'Organization' },
      repository_selection: 'selected',
      permissions: { contents: 'write', issues: 'write', pull_requests: 'write', metadata: 'read' },
      events: ['issues', 'pull_request', 'issue_comment', 'pull_request_review', 'pull_request_review_comment'],
    }],
    repos.map(r => ({
      repository_id: String(r.id),
      installation_id: String(installationId),
      full_name: r.full_name,
      owner_id: String(r.owner_id),
      owner_login: r.owner_login,
      private: false,
    })),
    now,
  );
}

async function login(page, url, password) {
  await page.goto(url);
  await page.getByLabel('用户名', { exact: true }).fill('administrator');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

test('multi-GitHub-App start picker, project hot switch, account batch migration, adaptive mentions, and responsive layout', async ({ page }) => {
  test.setTimeout(90000);
  const h = await harness();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { admin, password } = await setup(h);
    const appA = await account(admin, { name: 'Legacy Org App', type: 'github_app', app_id: '401', private_key: pem(), token: undefined });
    const appB = await account(admin, { name: 'Backup Org App', type: 'github_app', app_id: '402', private_key: pem(), token: undefined });
    h.store.run("INSERT INTO github_actors VALUES(?,'7101','legacy-org-bot[bot]',?)", appA.id, new Date().toISOString());
    h.store.run("INSERT INTO github_actors VALUES(?,'7102','backup-org-bot[bot]',?)", appB.id, new Date().toISOString());

    const repo101 = { id: '101', full_name: 'acme/alpha', owner_id: '10', owner_login: 'acme' };
    const repo202 = { id: '202', full_name: 'acme/beta', owner_id: '10', owner_login: 'acme' };
    const repo303 = { id: '303', full_name: 'acme/gamma', owner_id: '10', owner_login: 'acme' };
    seedAppInstall(h.store, appA, '901', [repo101, repo202, repo303]);
    seedAppInstall(h.store, appB, '902', [repo101, repo202]); // repo303 not installed on appB yet.

    // Register 202 and 303 on App A; leave 101 unstarted to test multi-App start selection.
    expect((await admin('/api/installations/202/activate', 'POST', { account_id: appA.id })).status).toBe(201);
    expect((await admin('/api/installations/303/activate', 'POST', { account_id: appA.id })).status).toBe(201);

    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, h.admin + '/#/settings/projects', password);

    // 1) Multi-App start modal lets super_admin pick Backup Org App explicitly for acme/alpha.
    const alphaRow = page.locator('.global-project-row', { hasText: 'acme/alpha' });
    await expect(alphaRow).toBeVisible();
    await alphaRow.getByRole('button', { name: '启动', exact: true }).click();
    const activationDialog = page.locator('#activation-form');
    const accountPicker = activationDialog.locator('select[name="account_id"]');
    await expect(accountPicker).toBeVisible();
    await accountPicker.selectOption(appB.id);
    await activationDialog.getByRole('button', { name: '启动', exact: true }).click();
    await expect(page.locator('#activation-view')).toBeHidden();
    expect(h.store.get("SELECT account_id FROM repositories WHERE id='101'").account_id).toBe(appB.id);

    // 2) Project super-admin settings (#/projects/101/admin): switch acme/alpha from Backup Org App back to Legacy Org App,
    //    and verify adaptive mention_names updates on #/projects/101/basic.
    await page.goto(h.admin + '/#/projects/101/admin');
    const accountCard = page.getByTestId('admin-project-account');
    await expect(accountCard).toBeVisible();
    await expect(accountCard).toContainText('Backup Org App');
    await expect(accountCard).toContainText('@backup-org-bot');
    await page.getByTestId('admin-account-switch-select').selectOption(appA.id);
    await page.getByTestId('admin-account-switch-submit').click();
    const confirmModal = page.locator('dialog.confirm-dialog');
    await expect(confirmModal).toContainText('Legacy Org App');
    await confirmModal.getByRole('button', { name: '确认切换', exact: true }).click();
    await expect(page.locator('.view-success.flash')).toContainText('处理账号已切换为 Legacy Org App');
    await expect(accountCard).toContainText('Legacy Org App');
    await expect(accountCard).toContainText('@legacy-org-bot');
    expect(h.store.get("SELECT account_id FROM repositories WHERE id='101'").account_id).toBe(appA.id);

    // Verify adaptive mention_names on project basic triggers card.
    await page.goto(h.admin + '/#/projects/101/basic');
    await expect(page.locator('#project-page')).toContainText('@legacy-org-bot');
    await expect(page.locator('#project-page')).toContainText('@bot');

    // Verify guidance copy on repo 303 (only covered by Legacy Org App).
    await page.goto(h.admin + '/#/projects/303/admin');
    await expect(page.getByTestId('admin-account-switch-guide')).toContainText('当前没有其他覆盖此仓库的已安装账号');

    // 3) Account detail batch migration (#/settings/accounts/:appA): shows ready (101, 202) vs not installed (303).
    await page.goto(h.admin + '/#/settings/accounts/' + encodeURIComponent(appA.id));
    const migrateSection = page.getByTestId('account-batch-migrate');
    await expect(migrateSection).toBeVisible();
    await expect(migrateSection).toContainText('已安装就绪');
    await expect(migrateSection).toContainText('未在目标账号安装');
    await expect(page.getByTestId('account-migrate-submit')).toContainText('迁移所选项目（2）');

    await page.getByTestId('account-migrate-submit').click();
    const migrateConfirm = page.locator('dialog.confirm-dialog');
    await expect(migrateConfirm).toContainText('acme/alpha');
    await expect(migrateConfirm).toContainText('acme/beta');
    await migrateConfirm.getByRole('button', { name: '确认迁移', exact: true }).click();
    await expect(page.locator('#settings-panel')).toContainText('已迁移 2 个项目到 Backup Org App');
    expect(h.store.get("SELECT account_id FROM repositories WHERE id='101'").account_id).toBe(appB.id);
    expect(h.store.get("SELECT account_id FROM repositories WHERE id='202'").account_id).toBe(appB.id);
    expect(h.store.get("SELECT account_id FROM repositories WHERE id='303'").account_id).toBe(appA.id);

    // 4) Responsive check at 390x844 on both account detail and project super-admin settings (no horizontal overflow).
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(h.admin + '/#/settings/accounts/' + encodeURIComponent(appA.id));
    await expect(page.getByTestId('account-batch-migrate')).toBeVisible();
    const mobileCheckboxBox = await page.locator('.account-migrate-table input[type="checkbox"]').first().boundingBox();
    expect(mobileCheckboxBox).not.toBeNull();
    expect(mobileCheckboxBox.width).toBeGreaterThanOrEqual(12);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await page.goto(h.admin + '/#/projects/101/admin');
    await expect(page.getByTestId('admin-project-account')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    expect(errors).toEqual([]);
  } finally {
    await h.stop();
  }
});
