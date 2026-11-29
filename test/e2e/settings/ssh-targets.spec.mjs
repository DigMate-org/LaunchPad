import { test, expect } from '@playwright/test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { connect as tcpConnect } from 'node:net';
import { rmSync } from 'node:fs';
import ssh2 from 'ssh2';
import { harness, setup, account, repository } from '../../fixtures/helpers.mjs';
import { managerFixture } from '../../fixtures/project-manager-fixture.mjs';
import { consoleNavigate } from '../helpers/console-navigation.mjs';

function genEd25519() {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair.private;
  }
}

async function startSshServer({ hostKeyType = 'ed25519', users, allowTcpip = false }) {
  const hostKey = hostKeyType === 'rsa'
    ? generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' })
    : genEd25519();
  const fingerprint = 'SHA256:' + createHash('sha256').update(ssh2.utils.parseKey(hostKey).getPublicSSH()).digest('base64').replace(/=+$/, '');
  const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => {
      const verifier = users[ctx.username];
      if (verifier && ctx.method === 'publickey' && ctx.key.data.equals(verifier.getPublicSSH())
        && (!ctx.signature || verifier.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) {
        return ctx.accept();
      }
      ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('session', (_accept, reject) => reject());
      if (allowTcpip) {
        client.on('tcpip', (accept, reject, info) => {
          const upstream = tcpConnect(info.destPort, info.destIP);
          upstream.on('error', () => { try { reject(); } catch {} });
          upstream.once('connect', () => {
            const stream = accept();
            stream.pipe(upstream);
            upstream.pipe(stream);
            stream.on('error', () => upstream.destroy());
            upstream.on('error', () => stream.destroy());
          });
        });
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    fingerprint,
    algorithm: hostKeyType === 'rsa' ? 'ssh-rsa' : 'ssh-ed25519',
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function checkContrast(page, rootSelector) {
  return page.evaluate(sel => {
    const parseRgb = str => {
      const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/.exec(str || '');
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const lum = ({ r, g, b }) => {
      const c = v => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
    };
    const effectiveBg = el => {
      let cur = el;
      while (cur) {
        const bg = parseRgb(getComputedStyle(cur).backgroundColor);
        if (bg && bg.a > 0.5) return bg;
        cur = cur.parentElement;
      }
      return { r: 255, g: 255, b: 255, a: 1 };
    };
    const root = document.querySelector(sel);
    if (!root) return [{ text: `missing ${sel}`, ratio: 0 }];
    const fails = [];
    for (const el of root.querySelectorAll('h2,h3,h4,p,a,strong,code,th,td,label,button,.status')) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const txt = (el.textContent || '').trim();
      if (!txt) continue;
      const fg = parseRgb(getComputedStyle(el).color);
      if (!fg || fg.a < 0.5) continue;
      const bg = effectiveBg(el);
      const l1 = Math.max(lum(fg), lum(bg)), l2 = Math.min(lum(fg), lum(bg));
      const ratio = (l1 + 0.05) / (l2 + 0.05);
      if (ratio < 4.5) fails.push({ tag: el.tagName, cls: el.className, text: txt.slice(0, 40), ratio: Math.round(ratio * 100) / 100 });
    }
    return fails;
  }, rootSelector);
}

test('simplified SSH host pool & project bindings enforce probe-confirm gate, hide addresses from project_admin, and render cleanly across desktop, tablet and mobile viewports', async ({ page }) => {
  test.setTimeout(120_000);
  const cleanup = [];
  const globalKey = genEd25519();
  const projectKey = genEd25519();
  const jumpKey = genEd25519();
  const wrongKey = genEd25519();

  const sshServer = await startSshServer({
    hostKeyType: 'ed25519',
    users: {
      tester: ssh2.utils.parseKey(globalKey),
      dut: ssh2.utils.parseKey(projectKey),
    },
  });
  cleanup.push(sshServer.close);

  const jumpServer = await startSshServer({
    hostKeyType: 'rsa',
    users: { bastion: ssh2.utils.parseKey(jumpKey) },
    allowTcpip: true,
  });
  cleanup.push(jumpServer.close);

  const manager = await managerFixture({ after: action => cleanup.push(action) });
  const h = await harness(undefined, manager.manager);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  try {
    const { admin, password } = await setup(h);
    const acc = await account(admin);
    await repository(admin, acc.id, '101');
    await h.projects.reconcile();

    const memberRes = await admin('/api/users', 'POST', {
      username: 'proj-admin',
      password: 'ProjectAdminPassword123!',
      role: 'project_admin',
      repository_ids: ['101'],
    });
    expect(memberRes.status).toBe(201);

    // 1. Login as super_admin and navigate via sidebar: 全局设置 -> SSH 远程主机.
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(h.admin);
    await page.getByLabel('用户名', { exact: true }).fill('administrator');
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();

    await consoleNavigate(page, '全局设置');
    await expect(page).toHaveURL(/#\/settings\/work-computers$/);
    const settingsNav = page.locator('#console-secondary-nav .project-nav');
    await settingsNav.getByRole('link', { name: 'SSH 远程主机', exact: true }).click();
    await expect(page).toHaveURL(/#\/settings\/ssh-targets$/);

    const globalCard = page.getByTestId('global-ssh-targets');
    await expect(globalCard).toBeVisible();

    // 2. Open create form: key-only notice visible, no password/auth/route/fingerprint/roles controls.
    await globalCard.getByRole('button', { name: '新增全局主机', exact: true }).click();
    const editor = globalCard.getByTestId('ssh-target-editor-form');
    await expect(editor).toBeVisible();
    await expect(editor.getByTestId('ssh-key-only-notice')).toContainText('仅支持 SSH 密钥认证，不支持密码登录');
    await expect(editor.locator('select')).toHaveCount(0);
    await expect(editor.locator('input[type="password"]')).toHaveCount(0);

    // Failed probe with wrong key blocks saving.
    await editor.getByLabel('别名', { exact: true }).fill('lab-gw');
    await editor.getByLabel('目标地址（username@ip:port）', { exact: true }).fill(`tester@127.0.0.1:${sshServer.port}`);
    await editor.getByLabel('SSH 私钥', { exact: true }).fill(wrongKey);
    await editor.getByRole('button', { name: '测试连接并保存', exact: true }).click();
    await expect(editor).toContainText('ssh_auth_failed');
    await expect(globalCard.locator('tr[data-ssh-alias="lab-gw"]')).toHaveCount(0);

    // Correct key -> probe passes -> fingerprint confirmation modal displays exact fingerprint & algorithm -> confirm saves!
    await editor.getByLabel('SSH 私钥', { exact: true }).fill(globalKey);
    await editor.getByRole('button', { name: '测试连接并保存', exact: true }).click();
    const confirmDialog = page.getByRole('dialog');
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText(sshServer.fingerprint);
    await expect(confirmDialog).toContainText(sshServer.algorithm);
    await confirmDialog.getByRole('button', { name: '确认指纹并保存', exact: true }).click();

    const globalRow = globalCard.locator('tr[data-ssh-alias="lab-gw"]');
    await expect(globalRow).toBeVisible();
    await expect(globalRow).toContainText('已验证启用');
    await expect(globalRow).toContainText('未绑定项目');

    // Re-test button verifies pinned fingerprint.
    await globalRow.getByRole('button', { name: '重新测试', exact: true }).click();
    await expect(globalRow).toContainText('指纹核验与认证通过');

    // Editing metadata-only (allow_untrusted_pr) uses「保存更改」without re-probing.
    await globalRow.getByRole('button', { name: '编辑', exact: true }).click();
    const editForm = globalCard.getByTestId('ssh-target-editor-form');
    await editForm.getByLabel('允许不可信 PR 使用此主机', { exact: true }).check();
    await editForm.getByRole('button', { name: '保存更改', exact: true }).click();
    await expect(globalRow).toContainText('允许不可信 PR');

    // 3. Navigate to project machine page, bind global host, and create project-exclusive host WITH inline jump host.
    await page.goto(h.admin + '/#/projects/101/machine');
    const sshCard = page.getByTestId('machine-ssh-targets');
    await expect(sshCard).toBeVisible();
    const bindSection = sshCard.getByTestId('project-ssh-global-bindings');
    const ownSection = sshCard.getByTestId('project-ssh-own-targets');

    const bindRow = bindSection.locator('tr[data-ssh-alias="lab-gw"]');
    await expect(bindRow).toBeVisible();
    await expect(bindSection.getByRole('button', { name: '编辑' })).toHaveCount(0);
    await bindRow.getByRole('button', { name: '绑定', exact: true }).click();
    await expect(bindRow).toContainText('已绑定');

    // Create project-exclusive host with inline jump host + jump key -> confirmation modal shows BOTH fingerprints!
    await ownSection.getByRole('button', { name: '新增项目专属主机', exact: true }).click();
    const ownEditor = ownSection.getByTestId('ssh-target-editor-form');
    await ownEditor.getByLabel('别名', { exact: true }).fill('proj-dut');
    await ownEditor.getByLabel('目标地址（username@ip:port）', { exact: true }).fill(`dut@127.0.0.1:${sshServer.port}`);
    await ownEditor.getByLabel('SSH 私钥', { exact: true }).fill(projectKey);
    await ownEditor.getByLabel('跳板主机（可选，username@ip:port）', { exact: true }).fill(`bastion@127.0.0.1:${jumpServer.port}`);
    await ownEditor.getByLabel('跳板主机私钥（可选）', { exact: true }).fill(jumpKey);
    await ownEditor.getByRole('button', { name: '测试连接并保存', exact: true }).click();

    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toContainText(jumpServer.fingerprint);
    await expect(confirmDialog).toContainText(jumpServer.algorithm);
    await expect(confirmDialog).toContainText(sshServer.fingerprint);
    await expect(confirmDialog).toContainText(sshServer.algorithm);
    // Verify confirmation modal fits cleanly on short narrow screen without clipping or obscuring the confirm button.
    await page.setViewportSize({ width: 390, height: 640 });
    const confirmBtn = confirmDialog.getByRole('button', { name: '确认指纹并保存', exact: true });
    await expect(confirmBtn).toBeVisible();
    await confirmBtn.scrollIntoViewIfNeeded();
    const confirmHit = await confirmBtn.evaluate(el => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return Boolean(r.width > 0 && r.height > 0 && r.bottom <= window.innerHeight && top && (top === el || el.contains(top)));
    });
    expect(confirmHit, 'confirm dialog primary button must remain unobstructed at 390x640').toBe(true);
    expect(await checkContrast(page, 'dialog.confirm-dialog'), 'confirm dialog contrast at 390x640').toEqual([]);
    await page.setViewportSize({ width: 1440, height: 960 });
    await confirmBtn.click();

    const ownRow = ownSection.locator('tr[data-ssh-alias="proj-dut"]');
    await expect(ownRow).toBeVisible();
    await expect(ownRow).toContainText('已验证启用');
    await expect(ownRow).toContainText(`bastion@127.0.0.1:${jumpServer.port}`);
    await ownRow.getByRole('button', { name: '重新测试', exact: true }).click();
    await expect(ownRow).toContainText('指纹核验与认证通过');

    // Check contrast and zero horizontal overflow on project machine SSH card across desktop, tablet and mobile viewports.
    for (const vp of [{ width: 1440, height: 900 }, { width: 768, height: 1024 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(vp);
      await expect(sshCard).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
        `project machine at ${vp.width}px overflow`).toBe(true);
      expect(await checkContrast(page, '[data-testid="machine-ssh-targets"]'),
        `project machine at ${vp.width}px contrast`).toEqual([]);
    }

    // Check contrast and zero horizontal overflow on global settings page (with open editor).
    await page.setViewportSize({ width: 1440, height: 960 });
    await bindSection.getByTestId('machine-ssh-global-link').click();
    await expect(page).toHaveURL(/#\/settings\/ssh-targets$/);
    await expect(globalCard.locator('tr[data-ssh-alias="lab-gw"]')).toContainText('fixture/project-101');
    await globalCard.getByRole('button', { name: '新增全局主机', exact: true }).click();
    for (const vp of [{ width: 1440, height: 900 }, { width: 768, height: 1024 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(vp);
      await expect(globalCard).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
        `global ssh-targets at ${vp.width}px overflow`).toBe(true);
      expect(await checkContrast(page, '[data-testid="global-ssh-targets"]'),
        `global ssh-targets at ${vp.width}px contrast`).toEqual([]);
    }
    await page.setViewportSize({ width: 1440, height: 960 });

    // 4. Verify project_admin sees read-only aliases, verification status & jump indicator, and ZERO real IP/port/jump addresses!
    await page.getByRole('button', { name: '退出登录', exact: true }).click();
    await page.getByLabel('用户名', { exact: true }).fill('proj-admin');
    await page.getByLabel('密码', { exact: true }).fill('ProjectAdminPassword123!');
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();

    await page.goto(h.admin + '/#/settings/ssh-targets');
    await expect(page.locator('#settings-panel')).toBeHidden();

    await page.goto(h.admin + '/#/projects/101/machine');
    await expect(sshCard).toBeVisible();
    await expect(bindSection).toContainText('lab-gw');
    await expect(ownSection).toContainText('proj-dut');
    await expect(ownSection).toContainText('经跳板机');
    await expect(ownSection).toContainText('已验证启用');
    await expect(sshCard.getByTestId('machine-ssh-global-link')).toHaveCount(0);
    await expect(sshCard.getByRole('button')).toHaveCount(0);
    const paText = await sshCard.innerText();
    expect(paText).not.toContain('127.0.0.1');
    expect(paText).not.toContain(String(sshServer.port));
    expect(paText).not.toContain(String(jumpServer.port));
    expect(paText).not.toContain('bastion');

    expect(errors).toEqual([]);
  } finally {
    await h.stop();
    for (const action of cleanup) await action();
    rmSync(h.directory, { recursive: true, force: true });
  }
});
