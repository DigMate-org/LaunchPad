import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

const scripts = ['static/app.js', 'static/views.js', 'static/project.js', 'static/settings.js'];
const settle = () => new Promise(resolve => setTimeout(resolve, 25));
const textOf = node => [node.textContent, ...node.children.flatMap(textOf)].join(' ');
const buttonsOf = (node, caption) => node.querySelectorAll('button').filter(b => caption === undefined || b.textContent === caption);

test('global settings ssh-targets page omits private key inputs, decouples save from test, shows system-generated public key guide, and confirms fingerprint on test', async () => {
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
      authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExistingKey lab-arm64',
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
      authorized_key: null,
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
  let testShouldFail = true;
  const probeToken = 'spt_' + 'x'.repeat(43);

  const page = loadConsole(scripts, (method, path, body) => {
    sent.push([method, path, body]);
    if (method === 'GET' && path === '/api/ssh-targets') return [200, { targets: pool }];
    if (method === 'POST' && path === `/api/ssh-targets/${pool[0].id}/test`) return [200, { ok: false, error: 'ssh_host_key_mismatch' }];
    if (method === 'POST' && path === '/api/ssh-targets') {
      const created = {
        id: 'b'.repeat(48),
        owner_project: null,
        alias: body.alias,
        address: body.address,
        host: '10.0.0.55',
        port: 2222,
        username: 'deploy',
        host_key_sha256: null,
        authorized_key: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGeneratedKey launchpad-${body.alias}`,
        jump_address: body.jump_address,
        has_jump: Boolean(body.jump_address),
        has_jump_private_key: false,
        auth: 'key',
        verified: false,
        verified_at: null,
        legacy_password: false,
        allow_untrusted_pr: Boolean(body.allow_untrusted_pr),
        relay_node: null,
        bound_projects: [],
      };
      pool = [...pool, created];
      return [201, {
        id: created.id,
        alias: created.alias,
        address: created.address,
        authorized_key: created.authorized_key,
        verified: false,
        verified_at: null,
        host_key_sha256: null,
        jump_host_key_sha256: null,
      }];
    }
    if (method === 'POST' && path === `/api/ssh-targets/${'b'.repeat(48)}/test`) {
      if (body?.probe_token) {
        assert.equal(body.probe_token, probeToken);
        pool = pool.map(row => row.id === 'b'.repeat(48)
          ? { ...row, verified: true, host_key_sha256: 'SHA256:' + 'T'.repeat(43) }
          : row);
        return [200, { ok: true, verified: true, host_key_sha256: 'SHA256:' + 'T'.repeat(43) }];
      }
      if (testShouldFail) return [200, { ok: false, error: 'ssh_auth_failed' }];
      return [200, {
        ok: true,
        verified: false,
        needs_fingerprint_confirmation: true,
        probe_token: probeToken,
        expires_in_seconds: 300,
        target: { address: 'deploy@10.0.0.55:2222', host: '10.0.0.55', port: 2222, username: 'deploy', host_key_sha256: 'SHA256:' + 'T'.repeat(43), host_key_algorithm: 'ssh-ed25519' },
        jump: { address: 'ops@10.0.0.1:22', host: '10.0.0.1', port: 22, username: 'ops', host_key_sha256: 'SHA256:' + 'B'.repeat(43), host_key_algorithm: 'ssh-rsa' },
      }];
    }
    if (method === 'DELETE' && path === `/api/ssh-targets/${pool[0].id}`) {
      pool = pool.filter(row => row.id !== 'a'.repeat(48));
      return [200, { id: 'a'.repeat(48) }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run("navigator.clipboard = { writeText: async text => { globalThis.__copied.push(text); } }; globalThis.__copied = [];");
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

  // Legacy password row disables test button.
  const oldRow = card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'old-pw');
  assert.ok(oldRow);
  assert.equal(buttonsOf(oldRow, '测试连接')[0].disabled, true);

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

  // Opening inline create form has ZERO private_key or password inputs, and button is「保存配置」(decoupled from test!).
  buttonsOf(card, '新增全局主机')[0].click();
  const editorForm = card.querySelector('[data-testid=ssh-target-editor-form]');
  assert.ok(editorForm);
  assert.equal(editorForm.querySelector('h3').textContent, '新增全局主机');
  assert.equal(editorForm.querySelector('h4'), null);
  assert.equal(editorForm.querySelectorAll('textarea').length, 0, 'no private key textarea in UI');
  assert.equal(editorForm.querySelectorAll('input').some(el => el.type === 'password'), false, 'no password input');
  assert.equal(editorForm.querySelectorAll('select').filter(el => ['auth', 'route', 'jump_id'].includes(el.name)).length, 0);
  assert.equal(buttonsOf(editorForm, '保存配置').length, 1);

  // Fill alias + address + enable jump checkbox -> save immediately WITHOUT testing!
  const fieldByName = (tag, name) => editorForm.querySelectorAll(tag).find(el => el.name === name);
  fieldByName('input', 'alias').value = 'new-box';
  fieldByName('input', 'address').value = 'deploy@10.0.0.55:2222';
  const useJump = fieldByName('input', 'direct_use_jump');
  useJump.checked = true;
  for (const fn of useJump.listeners.change || []) fn({});
  fieldByName('input', 'jump_address').value = 'ops@10.0.0.1:22';

  await editorForm.listeners.submit[0]({ preventDefault() {} });
  await settle();

  const saveCall = sent.find(([m, p]) => m === 'POST' && p === '/api/ssh-targets');
  assert.ok(saveCall, 'saving works without testing first');
  assert.equal(saveCall[2].private_key, undefined);
  assert.equal(saveCall[2].probe_token, undefined);
  assert.equal(saveCall[2].address, 'deploy@10.0.0.55:2222');
  assert.equal(saveCall[2].jump_address, 'ops@10.0.0.1:22');
  assert.match(textOf(card), /new-box/);
  assert.match(textOf(card), /待测试（未启用）/);

  // Immediately after save, public-key setup guide opens showing generated public key + Linux/Windows install commands!
  const guide = card.querySelector('[data-testid=ssh-setup-guide]');
  assert.ok(guide, 'post-save setup guide opens automatically');
  assert.match(guide.querySelector('[data-testid=ssh-public-key-text]').textContent, /^ssh-ed25519 .* launchpad-new-box$/);
  assert.match(guide.querySelector('[data-testid=ssh-authorized-keys-cmd]').textContent, /authorized_keys/);
  guide.querySelector('[data-ssh-pub-os=windows]').click();
  const winAuthCmd = guide.querySelector('[data-testid=ssh-authorized-keys-cmd]').textContent;
  assert.match(winAuthCmd, /whoami \/groups/);
  assert.match(winAuthCmd, /S-1-5-32-544/);
  assert.match(winAuthCmd, /Add-Content/);
  assert.match(winAuthCmd, /administrators_authorized_keys/);
  assert.match(winAuthCmd, /icacls/);

  // Copy public key button copies exact authorized_key.
  guide.querySelector('[data-testid=ssh-copy-public-key]').click();
  await settle();
  assert.match(page.run('globalThis.__copied')[0], /^ssh-ed25519 .* launchpad-new-box$/);

  // Clicking「测试连接」before installing key shows ssh_auth_failed cleanly while keeping host saved.
  guide.querySelector('[data-testid=ssh-guide-test-btn]').click();
  await settle();
  assert.match(textOf(guide), /ssh_auth_failed/);

  // Once public key is installed, clicking「测试连接」triggers TOFU fingerprint dialog -> confirming enables host!
  testShouldFail = false;
  guide.querySelector('[data-testid=ssh-guide-test-btn]').click();
  await settle();
  const dialog = page.run('confirmView');
  const confirmText = textOf(dialog);
  assert.match(confirmText, /确认 SSH 主机公钥指纹并启用/);
  assert.match(confirmText, /SHA256:T{43}/);
  assert.match(confirmText, /SHA256:B{43}/);
  dialog.querySelector('form').listeners.submit[0]({ preventDefault() {} });
  await settle();

  const newRow = card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'new-box');
  assert.ok(newRow);
  assert.match(textOf(newRow), /已验证启用/);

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

test('project machine ssh card hides real addresses and public keys from project_admin and blocks binding unverified global hosts', async () => {
  const globalVerified = {
    id: 'a'.repeat(48),
    owner_project: null,
    alias: 'shared-gw',
    address: 'ops@gw.internal:22',
    host: 'gw.internal',
    port: 22,
    username: 'ops',
    host_key_sha256: 'SHA256:' + 'A'.repeat(43),
    authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGlobalKey launchpad-shared-gw',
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
    alias: 'pending-box',
    address: 'root@10.9.9.9:22',
    host: '10.9.9.9',
    port: 22,
    username: 'root',
    host_key_sha256: null,
    authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPendingKey launchpad-pending-box',
    jump_address: null,
    has_jump: false,
    has_jump_private_key: false,
    auth: 'key',
    verified: false,
    verified_at: null,
    legacy_password: false,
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
    authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIProjectKey launchpad-proj-board',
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
    has_relay: false,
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

  // Verified global host can be bound; unverified global host has disabled bind button.
  const bindBtns = buttonsOf(globalSection, '绑定');
  assert.equal(bindBtns.length, 2);
  assert.equal(Boolean(bindBtns[0].disabled), false);
  assert.equal(Boolean(bindBtns[1].disabled), true);

  bindBtns[0].click();
  await settle();
  assert.deepEqual(buttonsOf(superCard.querySelector('[data-testid=project-ssh-global-bindings]')).map(b => b.textContent), ['解除绑定', '绑定']);

  const updatedOwnSection = superCard.querySelector('[data-testid=project-ssh-own-targets]');
  assert.deepEqual(buttonsOf(updatedOwnSection).map(b => b.textContent), ['新增项目专属主机', '重新测试', '公钥与指引', '编辑', '删除']);

  // Project admin view: read-only, never calls /api/ssh-targets, never displays real IP/port/jump/public key.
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
  assert.ok(!adminText.includes('gw.internal'));
  assert.ok(!adminText.includes('10.1.2.3'));
  assert.ok(!adminText.includes('jump.internal'));
  assert.ok(!adminText.includes('ssh-ed25519'));
});

test('reverse relay form collects relay name, local vs LAN machine, background/log/CIDR options FIRST, then generates complete command with stop/restart/status/logs and allows saving before relay connects', async () => {
  const sent = [];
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
  let pool = [];

  const page = loadConsole(scripts, (method, path, body) => {
    sent.push([method, path, body]);
    if (method === 'GET' && path === '/api/ssh-targets') return [200, { targets: pool }];
    if (method === 'GET' && path === '/api/nodes') return [200, { protocol_version: 1, nodes: relayNodes.map(n => ({ ...n, metrics: n.metrics ? { ...n.metrics } : {} })) }];
    if (method === 'GET' && path === '/api/relay-binaries') return [200, binariesCatalog];
    if (method === 'POST' && path === '/api/nodes') {
      assert.equal(body.driver, 'relay');
      const node = { id: 'relay-lan-' + (relayNodes.length + 1), name: body.name, kind: 'remote', driver: 'relay', os: 'linux', arch: 'amd64', status: 'pending', connected: false, ws_connected: false, labels: {}, metrics: {}, bound_projects: [], assistant_placements: [] };
      relayNodes.push(node);
      return [201, {
        node,
        pairing_token: 'bnode_112233445566.' + 'f'.repeat(48),
        pairing_expires_at: '2026-11-30T02:00:00Z',
        join_command: null,
      }];
    }
    if (method === 'POST' && path === '/api/ssh-targets') {
      const created = {
        id: 'e'.repeat(48),
        owner_project: null,
        alias: body.alias,
        address: body.address,
        host: '192.168.1.50',
        port: 2222,
        username: 'ubuntu',
        host_key_sha256: null,
        authorized_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIRelayTargetKey launchpad-' + body.alias,
        jump_address: body.jump_address,
        has_jump: Boolean(body.jump_address),
        has_jump_private_key: false,
        auth: 'key',
        verified: false,
        verified_at: null,
        legacy_password: false,
        allow_untrusted_pr: false,
        relay_node: body.relay_node,
        has_relay: true,
        relay_node_name: '办公室中转机',
        relay_node_status: 'pending',
        relay_node_connected: false,
        bound_projects: [],
      };
      pool = [...pool, created];
      return [201, {
        id: created.id,
        alias: created.alias,
        address: created.address,
        authorized_key: created.authorized_key,
        verified: false,
        relay_node: created.relay_node,
      }];
    }
    return [404, { error: 'not_found' }];
  });

  page.run("navigator.clipboard = { writeText: async text => { globalThis.__copied.push(text); } }; globalThis.__copied = [];");
  page.run("me = { role: 'super_admin', csrf_token: 'csrf' }; location.hash = '#/settings/ssh-targets';");
  await page.run('renderSettings(renderVersion)');

  const card = page.$('settings-panel').querySelector('[data-testid=global-ssh-targets]');
  buttonsOf(card, '新增全局主机')[0].click();
  const editor = card.querySelector('[data-testid=ssh-target-editor-form]');
  editor.querySelector('[data-ssh-mode=relay]').click();
  await settle();

  const relayPanel = editor.querySelector('[data-testid=ssh-relay-panel]');
  assert.equal(relayPanel.hidden, false);
  assert.equal(editor.querySelector('[data-testid=ssh-direct-section]').hidden, true);
  // Before clicking「生成完整运行命令」, NO placeholder token command is rendered!
  assert.equal(relayPanel.querySelector('.ssh-relay-command-wrap').hidden, true);
  assert.equal(textOf(relayPanel).includes('<配对令牌>'), false);
  assert.equal(textOf(relayPanel).includes('<PAIRING_TOKEN>'), false);

  // Fill info FIRST: alias, relay name, choose「同局域网其他机器 / 设备」, host, port, username, custom log file, extra CIDR, disable loopback!
  const fieldByName = (tag, name) => editor.querySelectorAll(tag).find(el => el.name === name);
  fieldByName('input', 'alias').value = 'lan-board';
  fieldByName('input', 'new_relay_name').value = '办公室中转机';
  relayPanel.querySelector('[data-relay-scope=lan]').click();
  fieldByName('input', 'relay_host').value = '192.168.1.50';
  fieldByName('input', 'relay_port').value = '2222';
  fieldByName('input', 'relay_username').value = 'ubuntu';
  fieldByName('input', 'relay_log_file').value = '~/logs/office-relay.log';
  fieldByName('input', 'relay_allow_cidrs').value = '192.168.1.0/24:22';
  const noLoop = fieldByName('input', 'relay_no_default_loopback');
  noLoop.checked = true;
  for (const fn of noLoop.listeners.change || []) fn({});

  // Now click「生成完整运行命令」ONCE -> generates complete background command with ALL options baked in!
  relayPanel.querySelector('[data-testid=ssh-relay-generate-cmd]').click();
  await settle();

  const linuxCmd = relayPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(linuxCmd, /mkdir -p "\$HOME\/\.bot-ssh-relay"/);
  assert.match(linuxCmd, /a{64}/);
  assert.match(linuxCmd, /BOT_NODE_PAIRING_TOKEN='bnode_112233445566\./);
  assert.match(linuxCmd, /bot-ssh-relay" start --center /);
  assert.match(linuxCmd, /--state '~\/\.bot-ssh-relay\/nodes\/relay-lan-1\/state\.json'/);
  assert.match(linuxCmd, /--log-file '~\/logs\/office-relay\.log'/);
  assert.match(linuxCmd, /--allow-target '192\.168\.1\.50:2222'/);
  assert.match(linuxCmd, /--allow-cidr '192\.168\.1\.0\/24:22'/);
  assert.match(linuxCmd, /--no-default-loopback/);
  assert.equal(linuxCmd.includes('<配对令牌>'), false);

  // Lifecycle management commands (status, logs, restart, stop) are displayed with one-click copy!
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-cmd-status]').textContent, /bot-ssh-relay" status --state/);
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-cmd-logs]').textContent, /bot-ssh-relay" logs --state .* --log-file '~\/logs\/office-relay\.log'/);
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-cmd-restart]').textContent, /bot-ssh-relay" restart --center .* --state/);
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-cmd-stop]').textContent, /bot-ssh-relay" stop --state/);

  // Switching to foreground mode updates command to `run` automatically without losing real token!
  relayPanel.querySelector('[data-relay-run-mode=foreground]').click();
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-command]').textContent, /bot-ssh-relay" run --center /);
  relayPanel.querySelector('[data-relay-run-mode=background]').click();

  // Switching to Windows x86_64 updates both full command and stop/restart commands to per-node PowerShell paths!
  relayPanel.querySelector('[data-relay-platform=windows-amd64]').click();
  const winCmd = relayPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(winCmd, /\$d="\$HOME\\\.bot-ssh-relay\\nodes\\relay-lan-1"/);
  assert.match(winCmd, /Get-FileHash/);
  assert.match(winCmd, /& \$bin start --center /);
  assert.match(winCmd, /--allow-target '192\.168\.1\.50:2222'/);
  assert.match(winCmd, /--log-file '~\/logs\/office-relay\.log'/);
  assert.match(relayPanel.querySelector('[data-testid=ssh-relay-cmd-stop]').textContent, /& "\$HOME\\\.bot-ssh-relay\\nodes\\relay-lan-1\\bot-ssh-relay\.exe" stop --state/);

  // Save BEFORE relay even comes online -> succeeds immediately and opens setup guide with generated SSH public key + relay commands!
  await editor.listeners.submit[0]({ preventDefault() {} });
  await settle();
  const saveCall = sent.find(([m, p]) => m === 'POST' && p === '/api/ssh-targets');
  assert.ok(saveCall);
  assert.equal(saveCall[2].alias, 'lan-board');
  assert.equal(saveCall[2].address, 'ubuntu@192.168.1.50:2222');
  assert.equal(saveCall[2].relay_node, 'relay-lan-1');
  assert.equal(saveCall[2].private_key, undefined);
  assert.equal(saveCall[2].probe_token, undefined);

  const guide = card.querySelector('[data-testid=ssh-setup-guide]');
  assert.ok(guide);
  assert.match(guide.querySelector('[data-testid=ssh-public-key-text]').textContent, /launchpad-lan-board/);
  assert.ok(guide.querySelector('[data-testid=ssh-guide-relay-start-cmd]'));

  // Reopening an existing offline relay target without editing policy emits reconnect `start --center ... --state ...`
  // and `logs --state ...` omitting allowlist/default log flags so state.json is preserved.
  relayNodes[0].status = 'offline';
  relayNodes[0].connected = false;
  relayNodes[0].ws_connected = false;
  relayNodes[0].metrics = {
    relay_allow_targets: ['192.168.1.50:2222', '192.168.1.60:22'],
    relay_allow_cidrs: ['192.168.1.0/24:22'],
    relay_no_default_loopback: true,
    relay_log_file: '~/logs/office-relay.log',
  };
  pool[0].relay_node_status = 'offline';
  pool[0].relay_node_connected = false;
  guide.querySelector('[data-testid=ssh-guide-close]').click();
  await settle();
  const savedRow = card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'lan-board');
  assert.ok(savedRow);
  buttonsOf(savedRow, '编辑')[0].click();
  await settle();
  const reopenedEditor = card.querySelector('[data-testid=ssh-target-editor-form]');
  const reopenedPanel = reopenedEditor.querySelector('[data-testid=ssh-relay-panel]');
  const reopenedField = (tag, name) => reopenedEditor.querySelectorAll(tag).find(el => el.name === name);
  // Hydrates saved policy from node.metrics into form controls!
  assert.equal(reopenedField('input', 'relay_allow_cidrs').value, '192.168.1.0/24:22');
  assert.equal(reopenedField('input', 'relay_no_default_loopback').checked, true);
  assert.equal(reopenedField('input', 'relay_log_file').value, '~/logs/office-relay.log');
  assert.match(reopenedPanel.querySelector('[data-testid=ssh-relay-saved-policy]').textContent, /192\.168\.1\.60:22/);

  const reconnectCmd = reopenedPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(reconnectCmd, /bot-ssh-relay" start --center '.*' --state '~\/\.bot-ssh-relay\/nodes\/relay-lan-1\/state\.json'$/);
  assert.equal(reconnectCmd.includes('--allow-target'), false);
  assert.equal(reconnectCmd.includes('--log-file'), false);
  const reopenedLogsCmd = reopenedPanel.querySelector('[data-testid=ssh-relay-cmd-logs]').textContent;
  assert.match(reopenedLogsCmd, /bot-ssh-relay" logs --state '~\/\.bot-ssh-relay\/nodes\/relay-lan-1\/state\.json' -n 50$/);
  assert.equal(reopenedLogsCmd.includes('--log-file'), false);

  // When relay is ONLINE and user switches target to local 127.0.0.1:22 or resets policy,
  // UI immediately un-folds and renders explicit `restart --center ... --state ... --no-default-loopback=false ...`!
  relayNodes[0].status = 'online';
  relayNodes[0].connected = true;
  relayNodes[0].ws_connected = true;
  buttonsOf(reopenedEditor, '取消')[0].click();
  await settle();
  buttonsOf(card.querySelectorAll('tr').find(r => r.dataset.sshAlias === 'lan-board'), '编辑')[0].click();
  await settle();
  const onlineEditor = card.querySelector('[data-testid=ssh-target-editor-form]');
  const onlinePanel = onlineEditor.querySelector('[data-testid=ssh-relay-panel]');
  const onlineField = (tag, name) => onlineEditor.querySelectorAll(tag).find(el => el.name === name);
  // Switch to local 127.0.0.1:22 when saved no_default_loopback=true -> immediately emits --no-default-loopback=false!
  onlinePanel.querySelector('[data-relay-scope=local]').click();
  onlineField('input', 'relay_port').value = '22';
  for (const fn of onlineField('input', 'relay_port').listeners.input || []) fn({});
  const onlineLocalCmd = onlinePanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(onlineLocalCmd, /bot-ssh-relay" restart --center '.*' --state /);
  assert.match(onlineLocalCmd, /--no-default-loopback=false/);

  // Clicking「恢复默认运行策略」explicitly emits --default-log-file, --clear-allow-targets, --clear-allow-cidrs, --no-default-loopback=false!
  onlinePanel.querySelector('[data-testid=ssh-relay-reset-policy]').click();
  const resetCmd = onlinePanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(resetCmd, /bot-ssh-relay" restart --center '.*' --state /);
  assert.match(resetCmd, /--default-log-file/);
  assert.match(resetCmd, /--clear-allow-targets/);
  assert.match(resetCmd, /--clear-allow-cidrs/);
  assert.match(resetCmd, /--no-default-loopback=false/);

  // Newly created relay in the current form: once it pairs and comes online (via status refresh / auto-poll),
  // the form exits pending-fresh mode immediately so online policy edits emit `restart --center ...` in-place
  // without needing to reopen the editor or reissue a token.
  buttonsOf(onlineEditor, '取消')[0].click();
  await settle();
  buttonsOf(card, '新增全局主机')[0].click();
  await settle();
  const freshEditor = card.querySelector('[data-testid=ssh-target-editor-form]');
  const freshPanel = freshEditor.querySelector('[data-testid=ssh-relay-panel]');
  const freshField = (tag, name) => freshEditor.querySelectorAll(tag).find(el => el.name === name);
  freshEditor.querySelector('[data-ssh-mode=relay]').click();
  await settle();
  freshPanel.querySelector('[data-relay-source=new]').click();
  freshField('input', 'new_relay_name').value = '刚建中转机';
  freshPanel.querySelector('[data-relay-scope=lan]').click();
  freshField('input', 'relay_host').value = '10.0.0.8';
  freshField('input', 'relay_port').value = '2222';
  freshField('input', 'relay_username').value = 'ops';
  freshField('input', 'relay_allow_cidrs').value = '10.0.0.0/24:22';
  freshPanel.querySelector('[data-testid=ssh-relay-generate-cmd]').click();
  await settle();
  const freshNode = relayNodes[relayNodes.length - 1];
  assert.equal(freshNode.id, 'relay-lan-2');
  assert.match(freshPanel.querySelector('[data-testid=ssh-relay-command]').textContent, /BOT_NODE_PAIRING_TOKEN=/);
  // Two nodes on Windows MUST use disjoint per-node executables so node B does not conflict with node A!
  freshPanel.querySelector('[data-relay-platform=windows-amd64]').click();
  const freshWinCmd = freshPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(freshWinCmd, /\$d="\$HOME\\\.bot-ssh-relay\\nodes\\relay-lan-2"/);
  assert.equal(freshWinCmd.includes('relay-lan-1'), false);
  assert.match(freshPanel.querySelector('[data-testid=ssh-relay-cmd-stop]').textContent, /& "\$HOME\\\.bot-ssh-relay\\nodes\\relay-lan-2\\bot-ssh-relay\.exe" stop --state/);
  freshPanel.querySelector('[data-relay-platform=linux-amd64]').click();

  // Simulate the newly created relay pairing and coming online with reported policy metrics!
  freshNode.status = 'online';
  freshNode.connected = true;
  freshNode.ws_connected = true;
  freshNode.metrics = {
    relay_allow_targets: ['10.0.0.8:2222'],
    relay_allow_cidrs: ['10.0.0.0/24:22'],
    relay_no_default_loopback: true,
    relay_log_file: '~/.bot-ssh-relay/nodes/' + freshNode.id + '/relay.log',
  };
  buttonsOf(freshPanel, '刷新中转状态')[0].click();
  await settle();

  assert.match(freshPanel.querySelector('[data-testid=ssh-relay-saved-policy]').textContent, /10\.0\.0\.8:2222/);
  // Edit policy in-place without closing the editor -> immediately emits online restart with explicit reset flags!
  freshPanel.querySelector('[data-testid=ssh-relay-reset-policy]').click();
  const inPlaceRestartCmd = freshPanel.querySelector('[data-testid=ssh-relay-command]').textContent;
  assert.match(inPlaceRestartCmd, /bot-ssh-relay" restart --center '.*' --state /);
  assert.equal(inPlaceRestartCmd.includes('BOT_NODE_PAIRING_TOKEN='), false);
  assert.match(inPlaceRestartCmd, /--clear-allow-targets/);
  assert.match(inPlaceRestartCmd, /--clear-allow-cidrs/);
  assert.match(inPlaceRestartCmd, /--no-default-loopback=false/);
});
