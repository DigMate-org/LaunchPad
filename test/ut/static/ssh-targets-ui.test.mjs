import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js'];
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');
const buttonsOf = (node, caption) => node.querySelectorAll('button').filter(b => caption === undefined || b.textContent === caption);

test('global settings ssh-targets page simplifies form, enforces probe-then-confirm save, lists bound projects, and warns on delete', async () => {
  const sent = [];
  let pool = [
    {
      id: 'a'.repeat(48),
      owner_project: null,
      alias: 'lab-arm64',
      address: 'tester@10.0.0.10:22',
      host: '10.0.0.10',
      port: 22,
      username: 'tester',
      host_key_sha256: 'SHA256:' + 'A'.repeat(43),
      jump_address: 'ops@bastion.internal:22',
      jump_host: 'bastion.internal',
      jump_port: 22,
      jump_username: 'ops',
      jump_host_key_sha256: 'SHA256:' + 'J'.repeat(43),
      has_jump: true,
      has_jump_private_key: false,
      auth: 'key',
      verified: true,
      verified_at: '2026-11-29T10:00:00Z',
      legacy_password: false,
      allow_untrusted_pr: false,
      relay_node: null,
      bound_projects: [
        { id: '101', full_name: 'acme/alpha' },
        { id: '202', full_name: 'acme/beta' },
      ],
    },
    {
      id: 'c'.repeat(48),
      owner_project: null,
      alias: 'old-pw',
      address: 'root@10.0.0.99:22',
      host: '10.0.0.99',
      port: 22,
      username: 'root',
      host_key_sha256: 'SHA256:' + 'P'.repeat(43),
      jump_address: null,
      has_jump: false,
      has_jump_private_key: false,
      auth: 'password',
      verified: false,
      verified_at: null,
      legacy_password: true,
      allow_untrusted_pr: false,
      relay_node: null,
      bound_projects: [],
    },
  ];
  let probeShouldFail = true;
  const probeToken = 'spt_' + 'x'.repeat(43);

  const page = loadConsole(scripts, (method, path, body) => {
    sent.push([method, path, body]);
    if (method === 'GET' && path === '/api/ssh-targets') return [200, { targets: pool }];
    if (method === 'POST' && path === `/api/ssh-targets/${pool[0].id}/test`) return [200, { ok: false, error: 'ssh_host_key_mismatch' }];
    if (method === 'POST' && path === '/api/ssh-targets/probe') {
      if (probeShouldFail) return [201, { ok: false, error: 'ssh_auth_failed' }];
      return [201, {
        ok: true,
        probe_token: probeToken,
        expires_in_seconds: 300,
        target: { address: body.address, host: '10.0.0.55', port: 2222, username: 'deploy', host_key_sha256: 'SHA256:' + 'T'.repeat(43), host_key_algorithm: 'ssh-ed25519' },
        jump: body.jump_address ? { address: body.jump_address, host: '10.0.0.1', port: 22, username: 'ops', host_key_sha256: 'SHA256:' + 'B'.repeat(43), host_key_algorithm: 'ssh-rsa' } : null,
      }];
    }
    if (method === 'POST' && path === '/api/ssh-targets') {
      const created = {
        id: 'b'.repeat(48),
        owner_project: null,
        alias: body.alias,
        address: body.address,
        host: '10.0.0.55',
        port: 2222,
        username: 'deploy',
        host_key_sha256: 'SHA256:' + 'T'.repeat(43),
        jump_address: body.jump_address,
        has_jump: Boolean(body.jump_address),
        has_jump_private_key: Boolean(body.jump_private_key),
        auth: 'key',
        verified: true,
        verified_at: '2026-11-29T12:00:00Z',
        legacy_password: false,
        allow_untrusted_pr: Boolean(body.allow_untrusted_pr),
        relay_node: null,
        bound_projects: [],
      };
      pool = [...pool, created];
      return [201, { id: created.id, verified: true }];
    }
    if (method === 'DELETE' && path === `/api/ssh-targets/${pool[0].id}`) {
      pool = pool.filter(row => row.id !== 'a'.repeat(48));
      return [200, { id: 'a'.repeat(48) }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run("me = { role: 'super_admin', csrf_token: 'csrf' }; location.hash = '#/settings/ssh-targets';");
  await page.run('renderSettings(renderVersion)');

  const panel = page.$('settings-panel');
  const navLinks = panel.querySelectorAll('nav a').map(a => [a.textContent, a.href]);
  const computeIdx = navLinks.findIndex(([label]) => label === '计算节点');
  assert.deepEqual(navLinks[computeIdx + 1], ['SSH 远程主机', '#/settings/ssh-targets']);
  assert.equal(panel.querySelector('nav a[aria-current=page]').textContent, 'SSH 远程主机');

  const card = panel.querySelector('[data-testid=global-ssh-targets]');
  assert.ok(card, 'renders global-ssh-targets card');
  assert.equal(card.querySelector('h2').textContent, '全局 SSH 远程主机池');
  assert.match(textOf(card), /已验证启用/);
  assert.match(textOf(card), /已停用（旧密码）/);

  // Legacy password row disables re-test button.
  const oldRow = card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'old-pw');
  assert.ok(oldRow);
  assert.equal(buttonsOf(oldRow, '测试并启用')[0].disabled, true);

  // Bound projects rendered as clickable links to each project's machine page.
  const boundLinks = card.querySelectorAll('.ssh-bound-project-link').map(a => [a.textContent, a.href]);
  assert.deepEqual(boundLinks, [
    ['acme/alpha', '#/projects/101/machine'],
    ['acme/beta', '#/projects/202/machine'],
  ]);

  // Re-test preserves stable error code.
  buttonsOf(card, '重新测试')[0].click();
  await settle();
  assert.match(textOf(card), /ssh_host_key_mismatch/);

  // Opening inline create form uses h3, shows key-only notice, and omits password/auth/route/fingerprint/roles controls.
  buttonsOf(card, '新增全局主机')[0].click();
  const editorForm = card.querySelector('[data-testid=ssh-target-editor-form]');
  assert.ok(editorForm);
  assert.equal(editorForm.querySelector('h3').textContent, '新增全局主机');
  assert.equal(editorForm.querySelector('h4'), null);
  assert.match(textOf(editorForm), /仅支持 SSH 密钥认证，不支持密码登录/);
  assert.equal(editorForm.querySelector('[data-testid=ssh-relay-panel]').hidden, true, 'relay panel starts hidden in direct mode');
  assert.equal(editorForm.querySelectorAll('select').filter(el => ['auth', 'route', 'jump_id'].includes(el.name)).length, 0, 'no legacy auth/route/jump dropdowns');
  assert.equal(editorForm.querySelectorAll('input').some(el => el.type === 'password'), false, 'no password input');
  assert.equal(editorForm.querySelectorAll('input').some(el => el.name === 'fingerprint'), false, 'no manual fingerprint input');
  assert.equal(editorForm.querySelectorAll('input').some(el => el.name === 'roles'), false, 'no allowed_roles input');
  assert.equal(buttonsOf(editorForm, '测试连接并保存').length, 1);

  // Fill form including jump host -> jump private key container becomes visible on input.
  const fieldByName = (tag, name) => editorForm.querySelectorAll(tag).find(el => el.name === name);
  const aliasInput = fieldByName('input', 'alias');
  const addressInput = fieldByName('input', 'address');
  const keyInput = fieldByName('textarea', 'private_key');
  const jumpInput = fieldByName('input', 'jump_address');
  aliasInput.value = 'new-box';
  addressInput.value = 'deploy@10.0.0.55:2222';
  keyInput.value = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----';
  jumpInput.value = 'ops@10.0.0.1:22';
  for (const fn of jumpInput.listeners.input || []) fn({});
  assert.equal(editorForm.querySelector('.ssh-jump-key-wrap').hidden, false);

  // Failed probe shows error and does NOT call POST /api/ssh-targets.
  await editorForm.listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.match(textOf(editorForm), /ssh_auth_failed/);
  assert.equal(sent.some(([m, p]) => m === 'POST' && p === '/api/ssh-targets'), false);

  // Successful probe opens fingerprint confirmation modal showing both target and jump fingerprints; confirm saves with probe_token!
  probeShouldFail = false;
  const submitDone = editorForm.listeners.submit[0]({ preventDefault() {} });
  await settle();
  const dialog = page.run('confirmView');
  const confirmText = textOf(dialog);
  assert.match(confirmText, /确认 SSH 主机公钥指纹并保存/);
  assert.match(confirmText, /SHA256:T{43}/);
  assert.match(confirmText, /ssh-ed25519/);
  assert.match(confirmText, /SHA256:B{43}/);
  assert.match(confirmText, /ssh-rsa/);
  dialog.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await submitDone;
  await settle();
  const saveCall = sent.find(([m, p]) => m === 'POST' && p === '/api/ssh-targets');
  assert.ok(saveCall, 'confirmed fingerprint triggers POST save');
  assert.equal(saveCall[2].probe_token, probeToken);
  assert.equal(saveCall[2].address, 'deploy@10.0.0.55:2222');
  assert.equal(saveCall[2].jump_address, 'ops@10.0.0.1:22');
  assert.match(textOf(card), /new-box/);

  // Deleting a bound global host warns with affected projects in confirmDialog.
  const firstRow = card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'lab-arm64');
  assert.ok(firstRow);
  buttonsOf(firstRow, '删除')[0].click();
  await settle();
  const delDialog = page.run('confirmView');
  const delText = textOf(delDialog);
  assert.match(delText, /删除全局 SSH 主机「lab-arm64」/);
  assert.match(delText, /当前有 2 个项目绑定了此全局主机/);
  assert.match(delText, /acme\/alpha/);
  assert.match(delText, /acme\/beta/);
  delDialog.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();
  assert.ok(sent.some(([m, p]) => m === 'DELETE' && p === `/api/ssh-targets/${'a'.repeat(48)}`));
});

test('project machine ssh card hides real addresses from project_admin and blocks binding unverified global hosts', async () => {
  const globalVerified = {
    id: 'a'.repeat(48),
    owner_project: null,
    alias: 'shared-gw',
    address: 'ops@gw.internal:22',
    host: 'gw.internal',
    port: 22,
    username: 'ops',
    host_key_sha256: 'SHA256:' + 'A'.repeat(43),
    jump_address: null,
    has_jump: false,
    has_jump_private_key: false,
    auth: 'key',
    verified: true,
    verified_at: '2026-11-29T10:00:00Z',
    legacy_password: false,
    allow_untrusted_pr: false,
    bound_projects: [],
  };
  const globalUnverified = {
    id: 'c'.repeat(48),
    owner_project: null,
    alias: 'legacy-pw',
    address: 'root@10.9.9.9:22',
    host: '10.9.9.9',
    port: 22,
    username: 'root',
    host_key_sha256: 'SHA256:' + 'C'.repeat(43),
    jump_address: null,
    has_jump: false,
    has_jump_private_key: false,
    auth: 'password',
    verified: false,
    verified_at: null,
    legacy_password: true,
    allow_untrusted_pr: false,
    bound_projects: [],
  };
  const ownHostSuper = {
    id: 'b'.repeat(48),
    owner_project: '101',
    alias: 'proj-board',
    address: 'root@10.1.2.3:2222',
    host: '10.1.2.3',
    port: 2222,
    username: 'root',
    host_key_sha256: 'SHA256:' + 'B'.repeat(43),
    jump_address: 'ops@jump.internal:22',
    has_jump: true,
    has_jump_private_key: false,
    auth: 'key',
    verified: true,
    verified_at: '2026-11-29T10:00:00Z',
    legacy_password: false,
    allow_untrusted_pr: false,
  };
  const redacted = row => ({
    id: row.id,
    owner_project: row.owner_project,
    alias: row.alias,
    has_jump: row.has_jump,
    verified: row.verified,
    verified_at: row.verified_at,
    legacy_password: row.legacy_password,
    allow_untrusted_pr: row.allow_untrusted_pr,
  });

  let bound = false;
  const sent = [];
  const makeResponder = isSuper => (method, path) => {
    sent.push([method, path]);
    if (method === 'GET' && path === '/api/ssh-targets') return [200, { targets: [globalVerified, globalUnverified] }];
    if (method === 'GET' && path === '/api/repositories/101/ssh-targets') {
      const list = bound ? [globalVerified, ownHostSuper] : [ownHostSuper];
      return [200, { targets: isSuper ? list : list.map(redacted) }];
    }
    if (method === 'PUT' && path === `/api/repositories/101/ssh-targets/${globalVerified.id}/binding`) {
      bound = true;
      return [200, { id: globalVerified.id }];
    }
    if (method === 'DELETE' && path === `/api/repositories/101/ssh-targets/${globalVerified.id}/binding`) {
      bound = false;
      return [200, { id: globalVerified.id }];
    }
    return [404, { error: 'not_found' }];
  };

  // Super admin view on project machine page.
  const superPage = loadConsole(scripts, makeResponder(true));
  superPage.run("me = { role: 'super_admin', csrf_token: 'csrf' }; current = { id: '101' };");
  const superCard = superPage.run("sshTargetsCard('101', true)");
  await settle();

  const globalSection = superCard.querySelector('[data-testid=project-ssh-global-bindings]');
  const ownSection = superCard.querySelector('[data-testid=project-ssh-own-targets]');
  assert.ok(globalSection && ownSection);
  assert.equal(globalSection.querySelector('[data-testid=machine-ssh-global-link]').href, '#/settings/ssh-targets');

  // Verified global host can be bound; legacy unverified global host has disabled bind button.
  const bindBtns = buttonsOf(globalSection, '绑定');
  assert.equal(bindBtns.length, 2);
  assert.equal(Boolean(bindBtns[0].disabled), false);
  assert.equal(Boolean(bindBtns[1].disabled), true);

  bindBtns[0].click();
  await settle();
  assert.deepEqual(buttonsOf(superCard.querySelector('[data-testid=project-ssh-global-bindings]')).map(b => b.textContent), ['解除绑定', '绑定']);

  const updatedOwnSection = superCard.querySelector('[data-testid=project-ssh-own-targets]');
  assert.deepEqual(buttonsOf(updatedOwnSection).map(b => b.textContent), ['新增项目专属主机', '重新测试', '编辑', '删除']);
  buttonsOf(updatedOwnSection, '新增项目专属主机')[0].click();
  const ownEditor = updatedOwnSection.querySelector('[data-testid=ssh-target-editor-form]');
  assert.equal(ownEditor.querySelector('h4').textContent, '新增项目专属主机');
  assert.equal(ownEditor.querySelector('[data-testid=ssh-relay-panel]').hidden, true);
  assert.equal(ownEditor.querySelectorAll('select').filter(el => ['auth', 'route', 'jump_id'].includes(el.name)).length, 0);

  // Project admin view: read-only, never calls /api/ssh-targets, never displays real IP/port/jump address.
  sent.length = 0;
  const adminPage = loadConsole(scripts, makeResponder(false));
  adminPage.run("me = { role: 'project_admin', csrf_token: 'csrf' }; current = { id: '101' };");
  const adminCard = adminPage.run("sshTargetsCard('101', false)");
  await settle();

  assert.equal(sent.some(([, path]) => path === '/api/ssh-targets'), false);
  assert.equal(adminCard.querySelector('[data-testid=machine-ssh-global-link]'), null);
  assert.deepEqual(buttonsOf(adminCard), []);
  const adminText = textOf(adminCard);
  assert.match(adminText, /shared-gw/);
  assert.match(adminText, /proj-board/);
  assert.match(adminText, /经跳板机/);
  assert.match(adminText, /已验证启用/);
  assert.ok(!adminText.includes('gw.internal'), 'project_admin must not see global host address');
  assert.ok(!adminText.includes('10.1.2.3'), 'project_admin must not see project host IP');
  assert.ok(!adminText.includes('jump.internal'), 'project_admin must not see jump host address');
});

test('ssh target editor supports reverse relay mode, inline relay creation, binary downloads, platform switching, copy commands, and relay status badges', async () => {
  const sent = [];
  const copied = [];
  const relayNodes = [];
  const binariesCatalog = {
    available: true,
    version: 'v1.2.3',
    built_at: '2026-11-30T00:00:00Z',
    checksums_url: '/relay/checksums.txt',
    binaries: [
      { platform: 'linux-amd64', os: 'linux', arch: 'amd64', label: 'Linux (x86_64 / amd64)', filename: 'bot-ssh-relay-linux-amd64', available: true, size: 6291456, sha256: 'a'.repeat(64), download_url: '/relay/download/linux-amd64' },
      { platform: 'linux-arm64', os: 'linux', arch: 'arm64', label: 'Linux (ARM64 / aarch64)', filename: 'bot-ssh-relay-linux-arm64', available: true, size: 6000000, sha256: 'b'.repeat(64), download_url: '/relay/download/linux-arm64' },
      { platform: 'darwin-amd64', os: 'darwin', arch: 'amd64', label: 'macOS (Intel / amd64)', filename: 'bot-ssh-relay-darwin-amd64', available: true, size: 6400000, sha256: 'c'.repeat(64), download_url: '/relay/download/darwin-amd64' },
      { platform: 'darwin-arm64', os: 'darwin', arch: 'arm64', label: 'macOS (Apple Silicon / arm64)', filename: 'bot-ssh-relay-darwin-arm64', available: true, size: 6100000, sha256: 'd'.repeat(64), download_url: '/relay/download/darwin-arm64' },
      { platform: 'windows-amd64', os: 'windows', arch: 'amd64', label: 'Windows (x86_64 / amd64)', filename: 'bot-ssh-relay-windows-amd64.exe', available: true, size: 6500000, sha256: 'e'.repeat(64), download_url: '/relay/download/windows-amd64' },
    ],
  };
  let pool = [
    {
      id: 'd'.repeat(48),
      owner_project: null,
      alias: 'office-nat',
      address: 'ubuntu@127.0.0.1:22',
      host: '127.0.0.1',
      port: 22,
      username: 'ubuntu',
      host_key_sha256: 'SHA256:' + 'R'.repeat(43),
      jump_address: null,
      has_jump: false,
      has_jump_private_key: false,
      auth: 'key',
      verified: true,
      verified_at: '2026-11-30T00:00:00Z',
      legacy_password: false,
      allow_untrusted_pr: false,
      relay_node: 'relay-existing',
      has_relay: true,
      relay_node_name: '办公室 Mac',
      relay_node_status: 'online',
      relay_node_connected: true,
      relay_node_driver: 'relay',
      bound_projects: [],
    },
  ];
  const probeToken = 'spt_' + 'r'.repeat(43);

  const page = loadConsole(scripts, (method, path, body) => {
    sent.push([method, path, body]);
    if (method === 'GET' && path === '/api/ssh-targets') return [200, { targets: pool }];
    if (method === 'GET' && path === '/api/nodes') return [200, { protocol_version: 1, nodes: relayNodes }];
    if (method === 'GET' && path === '/api/relay-binaries') return [200, binariesCatalog];
    if (method === 'POST' && path === '/api/nodes') {
      assert.equal(body.driver, 'relay');
      const node = { id: 'relay-new-1', name: body.name, kind: 'remote', driver: 'relay', os: 'linux', arch: 'amd64', status: 'pending', connected: false, ws_connected: false, labels: {}, metrics: {}, bound_projects: [], assistant_placements: [] };
      relayNodes.push(node);
      return [201, {
        node,
        pairing_token: 'bnode_112233445566.' + 'f'.repeat(48),
        pairing_expires_at: '2026-11-30T02:00:00Z',
        join_command: null,
        relay_commands: {
          'linux-amd64': "curl -fsSL 'https://bot.test/relay/download/linux-amd64' -o bot-ssh-relay && printf '%s  bot-ssh-relay\\n' '" + 'a'.repeat(64) + "' | (command -v sha256sum >/dev/null 2>&1 && sha256sum -c - || shasum -a 256 -c -) && chmod +x bot-ssh-relay && BOT_NODE_PAIRING_TOKEN='bnode_112233445566." + 'f'.repeat(48) + "' ./bot-ssh-relay --center 'https://bot.test'",
          'windows-amd64': "irm 'https://bot.test/relay/download/windows-amd64' -OutFile bot-ssh-relay.exe; if ((Get-FileHash bot-ssh-relay.exe -Algorithm SHA256).Hash -ine '" + 'b'.repeat(64) + "') { Remove-Item bot-ssh-relay.exe -ErrorAction SilentlyContinue; throw 'SHA-256 mismatch' }; $env:BOT_NODE_PAIRING_TOKEN='bnode_112233445566." + 'f'.repeat(48) + "'; try { .\\bot-ssh-relay.exe --center 'https://bot.test' } finally { Remove-Item Env:BOT_NODE_PAIRING_TOKEN -ErrorAction SilentlyContinue }",
        },
      }];
    }
    if (method === 'POST' && path === '/api/ssh-targets/probe') {
      assert.equal(body.relay_node, 'relay-new-1');
      return [201, {
        ok: true,
        probe_token: probeToken,
        expires_in_seconds: 300,
        relay_node: body.relay_node,
        target: { address: body.address, host: '127.0.0.1', port: 22, username: 'ubuntu', host_key_sha256: 'SHA256:' + 'K'.repeat(43), host_key_algorithm: 'ssh-ed25519' },
        jump: null,
      }];
    }
    if (method === 'POST' && path === '/api/ssh-targets') {
      return [201, { id: 'e'.repeat(48), verified: true }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run("navigator.clipboard = { writeText: async text => { globalThis.__copied.push(text); } }; globalThis.__copied = [];");
  page.run("me = { role: 'super_admin', csrf_token: 'csrf' }; location.hash = '#/settings/ssh-targets';");
  await page.run('renderSettings(renderVersion)');

  const panel = page.$('settings-panel');
  const card = panel.querySelector('[data-testid=global-ssh-targets]');
  // List displays relay node name and online badge.
  assert.match(textOf(card), /反向中转：办公室 Mac/);
  assert.match(textOf(card), /中转在线/);

  // Open editor and switch to reverse relay mode.
  buttonsOf(card, '新增全局主机')[0].click();
  const editor = card.querySelector('[data-testid=ssh-target-editor-form]');
  const relayModeBtn = editor.querySelector('[data-ssh-mode=relay]');
  relayModeBtn.click();
  await settle();

  const relayPanel = editor.querySelector('[data-testid=ssh-relay-panel]');
  assert.equal(relayPanel.hidden, false);

  // Create relay node inline.
  relayPanel.querySelector('[data-testid=ssh-relay-new-toggle]').click();
  const nameInput = relayPanel.querySelectorAll('input').find(el => el.name === 'new_relay_name');
  nameInput.value = '家里测试机';
  relayPanel.querySelector('[data-testid=ssh-relay-create-submit]').click();
  await settle();

  // Linux command & download metadata rendered by default (verifies SHA-256 & passes token via env, never --token).
  const dlLink = relayPanel.querySelector('[data-testid=ssh-relay-download-link]');
  assert.equal(dlLink.href, '/relay/download/linux-amd64');
  assert.match(textOf(relayPanel), /a{64}/);
  const linuxCmd = relayPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(linuxCmd, /^curl -fsSL 'https:\/\/bot\.test\/relay\/download\/linux-amd64'/);
  assert.match(linuxCmd, /sha256sum -c -/);
  assert.match(linuxCmd, /BOT_NODE_PAIRING_TOKEN=/);
  assert.equal(linuxCmd.includes('--token '), false);
  assert.equal(relayPanel.querySelector('[data-testid=ssh-relay-checksums-link]').href, '/relay/checksums.txt');

  // Client-side fallback builder (darwin-arm64 not in relay_commands) pins the catalog SHA-256 and uses env token.
  relayPanel.querySelector('[data-relay-platform=darwin-arm64]').click();
  const darwinCmd = relayPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(darwinCmd, /d{64}/);
  assert.match(darwinCmd, /sha256sum -c -/);
  assert.match(darwinCmd, /BOT_NODE_PAIRING_TOKEN=/);
  assert.equal(darwinCmd.includes('--token '), false);

  // Switch platform to Windows x86_64 -> PowerShell irm command + Get-FileHash + env token + .exe download link.
  relayPanel.querySelector('[data-relay-platform=windows-amd64]').click();
  assert.equal(relayPanel.querySelector('[data-testid=ssh-relay-download-link]').href, '/relay/download/windows-amd64');
  const winCmd = relayPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(winCmd, /^irm 'https:\/\/bot\.test\/relay\/download\/windows-amd64'/);
  assert.match(winCmd, /Get-FileHash/);
  assert.match(winCmd, /\$env:BOT_NODE_PAIRING_TOKEN=/);

  // Copy command writes exact text to clipboard.
  relayPanel.querySelector('[data-testid=ssh-relay-copy-command]').click();
  await settle();
  const copiedNow = page.run('globalThis.__copied');
  assert.equal(copiedNow.length, 1);
  assert.match(copiedNow[0], /^irm 'https:\/\/bot\.test\/relay\/download\/windows-amd64'/);

  // Submit form -> probe includes relay_node, confirm dialog displays relay node, save submits relay_node!
  const fieldByName = (tag, name) => editor.querySelectorAll(tag).find(el => el.name === name);
  fieldByName('input', 'alias').value = 'home-box';
  fieldByName('input', 'address').value = 'ubuntu@127.0.0.1:22';
  fieldByName('textarea', 'private_key').value = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----';
  const submitDone = editor.listeners.submit[0]({ preventDefault() {} });
  await settle();
  const dialog = page.run('confirmView');
  assert.match(textOf(dialog), /反向中转节点：家里测试机/);
  dialog.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await submitDone;
  await settle();
  const saveCall = sent.find(([m, p]) => m === 'POST' && p === '/api/ssh-targets');
  assert.equal(saveCall[2].relay_node, 'relay-new-1');
  assert.equal(saveCall[2].probe_token, probeToken);
  assert.equal(copied.length, 0);
});
