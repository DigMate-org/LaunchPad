// Shared SSH remote host helpers (#1379, #1412, #1434, #1443), reused by the project「机器配置」card and
// global settings「SSH 远程主机」(#/settings/ssh-targets, loaded afterwards via static/settings.js).

const sshErrorHints = {
  ssh_alias_in_use: '别名已被占用（ssh_alias_in_use），请更换其他别名。',
  ssh_target_in_use: '该主机正被其他主机依赖（ssh_target_in_use），请先修改或删除依赖它的主机。',
  ssh_key_reused: '每台主机须使用专用私钥，该私钥已登记到其他主机（ssh_key_reused）。',
  ssh_credential_required: '请填写 SSH 私钥（ssh_credential_required）。',
  invalid_ssh_credential: '私钥格式无效：须为未加密的 OpenSSH / PEM 私钥（ed25519 / RSA / ECDSA）（invalid_ssh_credential）。',
  invalid_ssh_target: '配置格式无效：地址请使用 username@host:port（省略 :port 默认 22，IPv6 请用 [::1] 包裹）（invalid_ssh_target）。',
  ssh_password_not_supported: '为确保安全，仅支持 SSH 密钥认证，不支持密码登录（ssh_password_not_supported）。',
  ssh_probe_required: '保存前必须先通过连接测试并确认主机公钥指纹（ssh_probe_required）。',
  ssh_probe_invalid: '连接测试确认票据已过期或已使用，请重新测试连接并确认指纹（ssh_probe_invalid）。',
  ssh_probe_mismatch: '当前配置与最近一次连接测试不一致，请重新测试连接并确认指纹（ssh_probe_mismatch）。',
  ssh_target_unverified: '该主机尚未通过密钥连接测试（或为已停用的旧密码记录），请先前往全局设置完成测试确认（ssh_target_unverified）。',
  ssh_target_not_found: '目标 SSH 主机不存在或已删除（ssh_target_not_found）。',
  ssh_host_key_mismatch: '目标主机公钥指纹与已固化指纹不一致，疑似主机密钥变更或中间人攻击（ssh_host_key_mismatch）。',
  ssh_jump_host_key_mismatch: '跳板主机公钥指纹与已固化指纹不一致，疑似跳板机密钥变更或中间人攻击（ssh_jump_host_key_mismatch）。',
  ssh_auth_failed: '目标主机公钥认证失败，请核对目标用户名与私钥（ssh_auth_failed）。',
  ssh_jump_auth_failed: '跳板主机公钥认证失败，请核对跳板机用户名与私钥（ssh_jump_auth_failed）。',
  ssh_connect_failed: '无法连接到目标主机，请检查目标地址、端口与控制面网络可达性（ssh_connect_failed）。',
  ssh_connect_timeout: '连接目标主机超时（ssh_connect_timeout）。',
  ssh_jump_connect_failed: '无法连接到跳板主机，请检查跳板地址、端口与控制面网络可达性（ssh_jump_connect_failed）。',
  ssh_jump_connect_timeout: '连接跳板主机超时（ssh_jump_connect_timeout）。',
  ssh_jump_forward_failed: '跳板机转发至目标主机失败，请确认跳板机允许 TCP 转发且目标可达（ssh_jump_forward_failed）。',
  ssh_relay_offline: '所选反向中转节点当前不在线，请先在目标主机运行 bot-ssh-relay 并确认上线（ssh_relay_offline）。',
  ssh_relay_not_found: '所选反向中转节点不存在或已被删除（ssh_relay_not_found）。',
  ssh_relay_revoked: '所选反向中转节点已被撤销，请重新创建中转节点（ssh_relay_revoked）。',
  ssh_relay_target_denied: '目标地址不在 bot-ssh-relay 允许转发的白名单内（默认仅允许 127.0.0.1:22 / [::1]:22 / localhost:22；访问其他地址或端口请启动时追加 --allow-target 或 --allow-cidr）（ssh_relay_target_denied）。',
  ssh_relay_connect_failed: '反向中转节点无法连接到目标主机端口，请确认目标 SSH 服务监听正常及内网可达（ssh_relay_connect_failed）。',
  ssh_relay_connect_timeout: '经反向中转连接目标主机超时（ssh_relay_connect_timeout）。',
  ssh_target_changed: '测试期间主机配置已变更，请刷新列表后重试（ssh_target_changed）。',
  ssh_target_denied: '当前无权测试该主机（ssh_target_denied）。',
};

const SSH_RELAY_PLATFORMS = [
  { platform: 'linux-amd64', shortLabel: 'Linux x86_64', label: 'Linux (x86_64 / amd64)', filename: 'bot-ssh-relay-linux-amd64' },
  { platform: 'linux-arm64', shortLabel: 'Linux ARM64', label: 'Linux (ARM64 / aarch64)', filename: 'bot-ssh-relay-linux-arm64' },
  { platform: 'darwin-amd64', shortLabel: 'macOS Intel', label: 'macOS (Intel / amd64)', filename: 'bot-ssh-relay-darwin-amd64' },
  { platform: 'darwin-arm64', shortLabel: 'macOS Apple Silicon', label: 'macOS (Apple Silicon / arm64)', filename: 'bot-ssh-relay-darwin-arm64' },
  { platform: 'windows-amd64', shortLabel: 'Windows x86_64', label: 'Windows (x86_64 / amd64)', filename: 'bot-ssh-relay-windows-amd64.exe' },
];

function sshRelayStripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

function sshRelayCurrentOrigin() {
  if (typeof location !== 'undefined' && typeof location.origin === 'string' && location.origin && location.origin !== 'null') {
    return sshRelayStripTrailingSlashes(location.origin);
  }
  return 'https://<your-control-plane>';
}

function sshRelayFormatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toLocaleString('zh-CN', { maximumFractionDigits: i ? 1 : 0 })} ${units[i]}`;
}

function sshRelayQuotePosix(val) {
  return "'" + String(val).replace(/'/g, "'\\''") + "'";
}

function sshRelayQuotePowerShell(val) {
  return "'" + String(val).replace(/'/g, "''") + "'";
}

function sshRelayBuildCommand(origin, platform, pairingToken, relayCommands = null, sha256 = null) {
  if (relayCommands && typeof relayCommands[platform] === 'string' && relayCommands[platform]) {
    return relayCommands[platform];
  }
  const cleanOrigin = sshRelayStripTrailingSlashes(String(origin || sshRelayCurrentOrigin()).trim());
  const downloadUrl = `${cleanOrigin}/relay/download/${platform}`;
  const checksumsUrl = `${cleanOrigin}/relay/checksums.txt`;
  const spec = SSH_RELAY_PLATFORMS.find(p => p.platform === platform);
  const filename = spec?.filename || `bot-ssh-relay-${platform}`;
  const tok = pairingToken && String(pairingToken).trim() ? String(pairingToken).trim() : '<配对令牌>';
  const pinnedSha = typeof sha256 === 'string' && /^[a-f0-9]{64}$/i.test(sha256.trim()) ? sha256.trim().toLowerCase() : null;
  if (platform === 'windows-amd64') {
    const verifyExpr = pinnedSha
      ? `if ((Get-FileHash bot-ssh-relay.exe -Algorithm SHA256).Hash -ine ${sshRelayQuotePowerShell(pinnedSha)}) { Remove-Item bot-ssh-relay.exe -ErrorAction SilentlyContinue; throw 'SHA-256 mismatch' }`
      : `$h=((irm ${sshRelayQuotePowerShell(checksumsUrl)}) -split "\`n" | Where-Object { $_ -match 'bot-ssh-relay-windows-amd64\\.exe$' } | Select-Object -First 1) -replace '\\s+.*',''; if (-not $h -or (Get-FileHash bot-ssh-relay.exe -Algorithm SHA256).Hash -ine $h) { Remove-Item bot-ssh-relay.exe -ErrorAction SilentlyContinue; throw 'SHA-256 mismatch' }`;
    return `irm ${sshRelayQuotePowerShell(downloadUrl)} -OutFile bot-ssh-relay.exe; ${verifyExpr}; $env:BOT_NODE_PAIRING_TOKEN=${sshRelayQuotePowerShell(tok)}; try { .\\bot-ssh-relay.exe --center ${sshRelayQuotePowerShell(cleanOrigin)} } finally { Remove-Item Env:BOT_NODE_PAIRING_TOKEN -ErrorAction SilentlyContinue }`;
  }
  const verifyCmd = pinnedSha
    ? `printf '%s  bot-ssh-relay\\n' ${sshRelayQuotePosix(pinnedSha)} | (command -v sha256sum >/dev/null 2>&1 && sha256sum -c - || shasum -a 256 -c -)`
    : `SHA="$(curl -fsSL ${sshRelayQuotePosix(checksumsUrl)} | awk -v f=${sshRelayQuotePosix(filename)} '$2==f{print $1; exit}')" && [ -n "$SHA" ] && printf '%s  bot-ssh-relay\\n' "$SHA" | (command -v sha256sum >/dev/null 2>&1 && sha256sum -c - || shasum -a 256 -c -)` ;
  return `curl -fsSL ${sshRelayQuotePosix(downloadUrl)} -o bot-ssh-relay && ${verifyCmd} && chmod +x bot-ssh-relay && BOT_NODE_PAIRING_TOKEN=${sshRelayQuotePosix(tok)} ./bot-ssh-relay --center ${sshRelayQuotePosix(cleanOrigin)}`;
}

function sshRelayStatusBadgeInfo(status, connected) {
  if (connected || status === 'online') return ['中转在线', 'success'];
  if (status === 'pending' || status === 'pending_pair') return ['待连接', 'warning'];
  if (status === 'revoked') return ['已撤销', 'danger'];
  if (status === 'missing') return ['节点缺失', 'danger'];
  return ['中转离线', 'danger'];
}

function sshRelayDownloadSection(initialOptions = {}) {
  const root = element('div', '', 'ssh-relay-download-box');
  root.dataset.testid = 'ssh-relay-download-panel';

  let state = {
    catalog: initialOptions.catalog || null,
    origin: initialOptions.origin || sshRelayCurrentOrigin(),
    pairingToken: initialOptions.pairingToken || null,
    relayCommands: initialOptions.relayCommands || null,
    selectedPlatform: initialOptions.defaultPlatform || 'linux-amd64',
    hasNode: Boolean(initialOptions.hasNode),
  };

  const head = element('div', '', 'ssh-relay-download-head');
  const titleEl = element('strong', '客户端二进制下载与一键启动命令');
  const checksumLink = element('a', '下载 checksums.txt', 'ssh-inline-link');
  checksumLink.href = '/relay/checksums.txt';
  checksumLink.download = 'checksums.txt';
  checksumLink.dataset.testid = 'ssh-relay-checksums-link';
  head.append(titleEl, checksumLink);

  const platformBar = element('div', '', 'ssh-relay-platforms');
  platformBar.setAttribute('role', 'group');
  platformBar.setAttribute('aria-label', '选择目标主机平台');

  const metaBox = element('div', '', 'ssh-relay-binary-meta');
  const cmdLabel = element('p', '', 'muted ssh-relay-command-label');
  const cmdPre = element('pre', '', 'code compute-node-command');
  cmdPre.dataset.testid = 'ssh-relay-command';

  const copyStatus = element('p', '', 'ssh-target-status muted');
  copyStatus.setAttribute('role', 'status');

  const cmdActions = element('div', '', 'actions ssh-relay-command-actions');
  const copyCmdBtn = button('复制一键运行命令', async () => {
    const text = cmdPre.textContent || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      sshTargetAnnounce(copyStatus, '已复制一键运行命令到剪贴板，粘贴到目标主机终端即可启动。', false);
    } catch {
      sshTargetAnnounce(copyStatus, '浏览器未授予剪贴板权限，请手动全选下方命令复制。', true);
    }
  }, 'btn-secondary');
  copyCmdBtn.dataset.testid = 'ssh-relay-copy-command';
  cmdActions.append(copyCmdBtn);

  const tokenHint = note('');
  tokenHint.className = 'muted ssh-relay-token-hint';

  const advanced = element('details', '', 'fold ssh-relay-advanced');
  advanced.append(element('summary', '高级选项：转发局域网其他主机或非 22 端口'));
  const advList = element('ul', '', 'ssh-relay-adv-list');
  for (const item of [
    '安全默认最小权限：bot-ssh-relay 默认仅允许转发到本机环回 SSH（127.0.0.1:22 / [::1]:22 / localhost:22），因此目标地址通常填写 <用户名>@127.0.0.1:22。',
    '转发同局域网其他设备或自定义端口：在启动命令末尾追加 --allow-target <ip:port>（可重复）或 --allow-cidr <网段>:<port>，例如 --allow-target 192.168.1.50:22 --allow-cidr 10.0.0.0/24:2222。',
    '首次配对成功后，Ed25519 私钥保存在 ~/.bot-ssh-relay/state.json（0600 权限），后续重启直接运行 ./bot-ssh-relay（Windows 运行 .\\bot-ssh-relay.exe）即可自动重连，无需一次性令牌。',
    '中转端仅转发加密 SSH 密文字节流，不接触 SSH 私钥与模型/GitHub 凭据，且拒绝所有容器与远程管理 RPC。',
  ]) {
    advList.append(element('li', item));
  }
  advanced.append(advList);

  const render = () => {
    const binaries = Array.isArray(state.catalog?.binaries) ? state.catalog.binaries : [];
    const byPlatform = new Map(binaries.map(b => [b.platform, b]));
    const selectedSpec = SSH_RELAY_PLATFORMS.find(p => p.platform === state.selectedPlatform) || SSH_RELAY_PLATFORMS[0];
    const info = byPlatform.get(selectedSpec.platform) || null;
    checksumLink.hidden = !state.catalog?.available;

    platformBar.replaceChildren();
    for (const spec of SSH_RELAY_PLATFORMS) {
      const active = spec.platform === selectedSpec.platform;
      const btn = button(spec.shortLabel, () => {
        state.selectedPlatform = spec.platform;
        sshTargetAnnounce(copyStatus, '', false);
        render();
      }, active ? 'btn-secondary ssh-platform-btn is-active' : 'quiet ssh-platform-btn');
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.dataset.relayPlatform = spec.platform;
      platformBar.append(btn);
    }

    metaBox.replaceChildren();
    const downloadRow = element('div', '', 'ssh-relay-download-row');
    const fileTitle = element('div', '', 'ssh-relay-file-info');
    fileTitle.append(element('code', info?.filename || selectedSpec.filename));
    if (info?.available) {
      fileTitle.append(
        badge(sshRelayFormatBytes(info.size), 'info'),
        element('span', selectedSpec.label, 'muted'),
      );
      const dlLink = element('a', `下载 ${info.filename}`, 'button-link btn-secondary ssh-relay-download-btn');
      dlLink.href = info.download_url || `/relay/download/${selectedSpec.platform}`;
      dlLink.download = info.filename;
      dlLink.dataset.testid = 'ssh-relay-download-link';
      downloadRow.append(fileTitle, dlLink);
      metaBox.append(downloadRow);
      if (info.sha256) {
        const shaLine = element('p', '', 'muted ssh-relay-sha');
        shaLine.append('SHA-256：', element('code', info.sha256));
        metaBox.append(shaLine);
      }
    } else {
      fileTitle.append(
        badge(state.catalog ? '当前未内置' : '正在检查', state.catalog ? 'warning' : ''),
        element('span', selectedSpec.label, 'muted'),
      );
      downloadRow.append(fileTitle);
      metaBox.append(downloadRow);
      if (state.catalog) {
        metaBox.append(note('当前实例目录未检测到该平台的预编译二进制文件（正式控制面镜像会自动内置 5 平台静态二进制；本地源码运行可执行 scripts/build-relay-binaries.sh 构建，或通过 BOT_RELAY_BINARIES_DIR 指定目录）。'));
      }
    }

    const isWin = selectedSpec.platform === 'windows-amd64';
    cmdLabel.textContent = isWin
      ? '在 Windows PowerShell 拷贝并运行（自动下载、校验 SHA-256 并通过环境变量连回控制面）：'
      : '在目标主机终端拷贝并运行（自动下载、校验 SHA-256、赋权并通过环境变量连回控制面）：';
    cmdPre.textContent = sshRelayBuildCommand(state.origin, selectedSpec.platform, state.pairingToken, state.relayCommands, info?.sha256 || null);

    if (state.pairingToken) {
      tokenHint.textContent = '上方命令通过环境变量 BOT_NODE_PAIRING_TOKEN 传入一次性配对令牌（不进入进程命令行参数），首次连回控制面后立即失效并持久化 Ed25519 密钥。';
    } else if (state.hasNode) {
      tokenHint.textContent = '如果目标主机已完成首次配对，直接运行 ./bot-ssh-relay（Windows 运行 .\\bot-ssh-relay.exe）即可重连；若需重新配对，请点击上方「重签配对令牌」生成含新令牌的一键命令。';
    } else {
      tokenHint.textContent = '请先在上方选择已有中转节点，或点击「新建反向中转」自动填入一次性配对令牌。';
    }
  };

  render();
  root.append(head, platformBar, metaBox, cmdLabel, cmdPre, cmdActions, copyStatus, tokenHint, advanced);

  return {
    root,
    update(patch = {}) {
      state = { ...state, ...patch };
      render();
    },
  };
}

function sshTargetErrorText(err) {
  const code = String(err?.code || err?.message || '');
  return sshErrorHints[code] || readErrorText(err);
}

function sshTargetAnnounce(target, text, failed = false) {
  target.className = 'ssh-target-status ' + (failed ? 'view-error' : text ? 'view-success' : 'muted');
  target.setAttribute('role', failed ? 'alert' : 'status');
  target.textContent = text;
}

function sshTargetAddressText(row) {
  if (typeof row?.address === 'string' && row.address) return row.address;
  if (row?.username && row?.host) {
    const h = String(row.host).includes(':') ? `[${row.host}]` : row.host;
    return `${row.username}@${h}:${row.port ?? 22}`;
  }
  return '';
}

function sshTargetStatusCell(row) {
  const wrap = element('div', '', 'ssh-status-cell');
  if (row.verified) {
    wrap.append(badge('已验证启用', 'success'));
    if (row.host_key_sha256) {
      const fp = element('p', `指纹：${String(row.host_key_sha256).slice(0, 18)}…`, 'muted ssh-target-meta');
      fp.title = String(row.host_key_sha256);
      wrap.append(fp);
    }
  } else if (row.legacy_password) {
    wrap.append(badge('已停用（旧密码）', 'danger'));
    wrap.append(element('p', '需编辑改用私钥并测试确认', 'muted ssh-target-meta'));
  } else {
    wrap.append(badge('未验证（已停用）', 'warning'));
    wrap.append(element('p', '需通过测试确认后启用', 'muted ssh-target-meta'));
  }
  return wrap;
}

function sshTargetAddressCell(row) {
  const wrap = element('div', '', 'ssh-address-cell');
  wrap.append(element('code', sshTargetAddressText(row)));
  if (row.relay_node) {
    const relayRow = element('div', '', 'ssh-relay-inline-row');
    const [relayLabel, relayTone] = sshRelayStatusBadgeInfo(row.relay_node_status, row.relay_node_connected);
    relayRow.append(
      badge(relayLabel, relayTone),
      element('span', `反向中转：${row.relay_node_name || row.relay_node}`, 'muted ssh-target-meta'),
    );
    wrap.append(relayRow);
  }
  const parts = [];
  if (row.has_jump && row.jump_address) {
    parts.push(`跳板：${row.jump_address}${row.has_jump_private_key ? '（独立私钥）' : '（复用目标私钥）'}`);
  } else if (row.has_jump) {
    parts.push('经跳板机');
  } else if (!row.relay_node) {
    parts.push('控制面隧道直连');
  }
  if (row.verified) parts.push('全角色可用');
  else if (row.legacy_password) parts.push('旧密码认证已停用');
  else parts.push('未通过验证已停用');
  if (row.allow_untrusted_pr) parts.push('允许不可信 PR');
  wrap.append(element('p', parts.join(' · '), 'muted ssh-target-meta'));
  return wrap;
}

function sshTargetChannelCell(row) {
  const wrap = element('div', '', 'ssh-channel-cell');
  const channelLabel = row.has_relay
    ? (row.has_jump ? '反向中转 · 经跳板机 · 控制面隧道' : '反向中转 · 控制面隧道')
    : (row.has_jump ? '经跳板机 · 控制面隧道' : '控制面隧道');
  wrap.append(element('span', channelLabel));
  const parts = ['已隐藏真实地址与私钥'];
  if (row.verified) parts.push('全角色可用');
  else if (row.legacy_password) parts.push('旧密码认证已停用');
  else parts.push('未通过验证已停用');
  if (row.allow_untrusted_pr) parts.push('允许不可信 PR');
  wrap.append(element('p', parts.join(' · '), 'muted ssh-target-meta'));
  return wrap;
}

function sshTargetTestButton(basePath, row, actions, isLive = () => true, onVerified = null) {
  const rowLive = () => isLive() && actions.isConnected !== false;
  const label = row.verified ? '重新测试' : '测试并启用';
  const test = button(label, async () => {
    test.disabled = true;
    actions.querySelector('[data-ssh-test-status]')?.remove();
    const result = element('p', '正在从控制面核验指纹与私钥…', 'muted');
    result.dataset.sshTestStatus = '1';
    result.setAttribute('role', 'status');
    actions.append(result);
    try {
      const reply = await api(`${basePath}/${row.id}/test`, 'POST', {});
      if (!rowLive()) return;
      if (reply.ok) {
        sshTargetAnnounce(result, '指纹核验与认证通过', false);
        if (!row.verified && onVerified) await onVerified();
      } else {
        sshTargetAnnounce(result, '测试失败：' + sshTargetErrorText({ code: reply.error }), true);
      }
    } catch (err) {
      if (!rowLive()) return;
      sshTargetAnnounce(result, sshTargetErrorText(err), true);
    } finally {
      if (rowLive()) test.disabled = false;
    }
  });
  if (row.legacy_password) {
    test.disabled = true;
    test.title = '旧密码配置已停用，请先点击「编辑」改用 SSH 私钥并测试保存';
  }
  return test;
}

function sshTargetEditorForm({ target = null, probePath, scopeLabel, headingLevel = 'h4', onSave, onCancel, isLive = () => true }) {
  const form = element('form', '', 'project-form ssh-target-editor');
  form.dataset.testid = 'ssh-target-editor-form';

  const initialAddress = sshTargetAddressText(target);
  const initialJumpAddress = target?.jump_address ?? '';
  const initialRelayNode = target?.relay_node ?? null;

  let mode = initialRelayNode ? 'relay' : 'direct';
  let relayNodes = [];
  let relayLoaded = false;
  let relayLoading = false;
  let selectedRelayId = initialRelayNode || '';
  let binariesCatalog = null;
  let issuedRelayToken = null;
  let issuedRelayCommands = null;
  let issuedRelayNodeId = null;

  const securityNotice = element(
    'p',
    '为确保安全，仅支持 SSH 密钥认证，不支持密码登录；私钥仅加密保存在控制面，绝不进入项目电脑容器。',
    'ssh-key-only-notice',
  );
  securityNotice.dataset.testid = 'ssh-key-only-notice';

  // Connection mode switch: direct/jump vs reverse relay (NAT traversal).
  const modeWrap = element('div', '', 'ssh-mode-block');
  const modeLabel = element('p', '连接方式', 'ssh-mode-label');
  const modeSwitch = element('div', '', 'ssh-mode-switch');
  modeSwitch.setAttribute('role', 'group');
  modeSwitch.setAttribute('aria-label', '连接方式');
  modeSwitch.dataset.testid = 'ssh-mode-switch';

  const directModeBtn = button('直连 / 跳板机', () => setMode('direct'), 'quiet ssh-mode-btn');
  directModeBtn.dataset.sshMode = 'direct';
  const relayModeBtn = button('反向中转（私网 / NAT 穿透）', () => setMode('relay'), 'quiet ssh-mode-btn');
  relayModeBtn.dataset.sshMode = 'relay';
  modeSwitch.append(directModeBtn, relayModeBtn);
  modeWrap.append(modeLabel, modeSwitch);

  // Reverse relay configuration + binary download + one-click command panel (lazy-loaded on relay mode).
  const relayPanel = element('div', '', 'ssh-relay-panel');
  relayPanel.dataset.testid = 'ssh-relay-panel';
  relayPanel.hidden = mode !== 'relay';

  const relaySelect = document.createElement('select');
  relaySelect.name = 'relay_node';
  relaySelect.dataset.testid = 'ssh-relay-select';
  const relayNodeStatusHost = element('div', '', 'ssh-relay-node-status');
  relayNodeStatusHost.dataset.testid = 'ssh-relay-node-status';
  const relayPanelStatus = element('p', '', 'ssh-target-status muted');
  relayPanelStatus.setAttribute('role', 'status');

  const relayRefreshBtn = button('刷新中转状态', async () => {
    relayRefreshBtn.disabled = true;
    sshTargetAnnounce(relayPanelStatus, '', false);
    try {
      await loadRelayResources(true);
    } catch (err) {
      if (isLive()) sshTargetAnnounce(relayPanelStatus, '刷新中转状态失败：' + sshTargetErrorText(err), true);
    } finally {
      if (isLive()) relayRefreshBtn.disabled = false;
    }
  }, 'quiet');
  relayRefreshBtn.dataset.testid = 'ssh-relay-refresh';

  const relayReissueBtn = button('重签配对令牌', async () => {
    const id = selectedRelayId;
    if (!id) return;
    relayReissueBtn.disabled = true;
    sshTargetAnnounce(relayPanelStatus, '', false);
    try {
      const reissued = await api(`/api/nodes/${encodeURIComponent(id)}/token`, 'POST', { ttl_minutes: 60 });
      if (!isLive()) return;
      issuedRelayNodeId = id;
      issuedRelayToken = reissued?.pairing_token || null;
      issuedRelayCommands = reissued?.relay_commands || null;
      sshTargetAnnounce(relayPanelStatus, '已签发新的一次性配对令牌，请复制下方一键命令在目标主机运行。', false);
      renderRelaySelection();
    } catch (err) {
      if (isLive()) sshTargetAnnounce(relayPanelStatus, '重签配对令牌失败：' + sshTargetErrorText(err), true);
    } finally {
      if (isLive()) relayReissueBtn.disabled = false;
    }
  }, 'quiet');
  relayReissueBtn.dataset.testid = 'ssh-relay-reissue';

  // Inline create relay node sub-form (button-driven, never nested <form>).
  const newRelayBox = element('div', '', 'ssh-relay-create-box');
  newRelayBox.dataset.testid = 'ssh-relay-create-box';
  newRelayBox.hidden = true;
  const newRelayName = input('new_relay_name', '', { placeholder: '例如：office-mac-relay' });
  const newRelaySubmit = button('创建并生成命令', async () => {
    const name = newRelayName.value.trim();
    if (!name) {
      sshTargetAnnounce(relayPanelStatus, '请填写新反向中转节点名称。', true);
      newRelayName.focus();
      return;
    }
    newRelaySubmit.disabled = true;
    sshTargetAnnounce(relayPanelStatus, '', false);
    try {
      const created = await api('/api/nodes', 'POST', { name, driver: 'relay', ttl_minutes: 60 });
      if (!isLive()) return;
      const node = created?.node;
      if (node) {
        relayNodes = [node, ...relayNodes.filter(n => n.id !== node.id)];
        selectedRelayId = node.id;
        issuedRelayNodeId = node.id;
        issuedRelayToken = created?.pairing_token || null;
        issuedRelayCommands = created?.relay_commands || null;
      }
      newRelayName.value = '';
      newRelayBox.hidden = true;
      sshTargetAnnounce(relayPanelStatus, `已创建反向中转「${node?.name || name}」，请复制下方命令到目标主机运行；上线后点击「刷新中转状态」。`, false);
      renderRelaySelection();
      syncFormState();
    } catch (err) {
      if (isLive()) sshTargetAnnounce(relayPanelStatus, '新建反向中转失败：' + sshTargetErrorText(err), true);
    } finally {
      if (isLive()) newRelaySubmit.disabled = false;
    }
  }, 'btn-secondary');
  newRelaySubmit.dataset.testid = 'ssh-relay-create-submit';
  const newRelayCancel = button('收起', () => { newRelayBox.hidden = true; }, 'quiet');
  const newRelayActions = element('div', '', 'actions');
  newRelayActions.append(newRelaySubmit, newRelayCancel);
  newRelayBox.append(field('新反向中转名称', newRelayName), newRelayActions);

  const newRelayToggle = button('新建反向中转', () => {
    newRelayBox.hidden = !newRelayBox.hidden;
    if (!newRelayBox.hidden) newRelayName.focus();
  }, 'btn-secondary');
  newRelayToggle.dataset.testid = 'ssh-relay-new-toggle';

  const relayPickerRow = element('div', '', 'ssh-relay-picker-row');
  const relayPickerActions = element('div', '', 'actions ssh-relay-picker-actions');
  relayPickerActions.append(newRelayToggle, relayRefreshBtn, relayReissueBtn);
  relayPickerRow.append(field('选择反向中转节点', relaySelect), relayPickerActions);

  const downloadSection = sshRelayDownloadSection({
    origin: sshRelayCurrentOrigin(),
    hasNode: Boolean(selectedRelayId),
  });

  relayPanel.append(
    note('适用于目标主机位于办公室局域网、家庭宽带或 NAT 后无公网 IP 的场景。在目标主机下载并运行零依赖单二进制 bot-ssh-relay 主动连回控制面后，即可完成测试与连接。'),
    relayPickerRow,
    relayNodeStatusHost,
    newRelayBox,
    relayPanelStatus,
    downloadSection.root,
  );

  const renderRelaySelection = () => {
    relaySelect.replaceChildren();
    if (!relayNodes.length) {
      relaySelect.add(new Option(relayLoading ? '正在加载中转节点…' : '暂无反向中转节点，请点击右侧「新建反向中转」', ''));
    } else {
      relaySelect.add(new Option('请选择反向中转节点…', ''));
      for (const node of relayNodes) {
        const [stLabel] = sshRelayStatusBadgeInfo(node.status, node.connected || node.ws_connected);
        const opt = new Option(`${node.name}（${node.id} · ${stLabel}）`, node.id);
        relaySelect.add(opt);
      }
    }
    if (selectedRelayId && !relayNodes.some(n => n.id === selectedRelayId)) {
      relaySelect.add(new Option(`${selectedRelayId}（未找到或已撤销）`, selectedRelayId));
    }
    relaySelect.value = selectedRelayId || '';

    const selected = relayNodes.find(n => n.id === selectedRelayId) || null;
    relayReissueBtn.hidden = !selected;
    relayNodeStatusHost.replaceChildren();
    if (selected) {
      const online = Boolean(selected.connected || selected.ws_connected || selected.status === 'online');
      const [label, tone] = sshRelayStatusBadgeInfo(selected.status, online);
      relayNodeStatusHost.append(
        badge(label, tone),
        element(
          'span',
          online
            ? '中转已上线，填写下方目标地址（默认 127.0.0.1:22）与 SSH 私钥后点击「测试连接并保存」。'
            : '等待目标主机运行下方命令连回控制面，启动后点击「刷新中转状态」。',
          'muted',
        ),
      );
    } else if (selectedRelayId) {
      relayNodeStatusHost.append(badge('节点缺失或已撤销', 'danger'), element('span', '请改选或新建反向中转节点。', 'muted'));
    }

    const tokenForSelected = issuedRelayNodeId === selectedRelayId ? issuedRelayToken : null;
    const cmdsForSelected = issuedRelayNodeId === selectedRelayId ? issuedRelayCommands : null;
    downloadSection.update({
      catalog: binariesCatalog,
      pairingToken: tokenForSelected,
      relayCommands: cmdsForSelected,
      hasNode: Boolean(selected),
    });
  };

  relaySelect.addEventListener('change', () => {
    selectedRelayId = relaySelect.value || '';
    renderRelaySelection();
    syncFormState();
  });

  const loadRelayResources = async (force = false) => {
    if (relayLoading && !force) return;
    relayLoading = true;
    renderRelaySelection();
    try {
      const [nodesRes, binsRes] = await Promise.all([
        api('/api/nodes'),
        api('/api/relay-binaries').catch(() => null),
      ]);
      if (!isLive()) return;
      const allNodes = Array.isArray(nodesRes?.nodes) ? nodesRes.nodes : [];
      relayNodes = allNodes.filter(n => n.driver === 'relay' && n.status !== 'revoked');
      if (binsRes && typeof binsRes === 'object') binariesCatalog = binsRes;
      if (!selectedRelayId && relayNodes.length === 1) {
        selectedRelayId = relayNodes[0].id;
      }
      relayLoaded = true;
    } finally {
      relayLoading = false;
      if (isLive()) {
        renderRelaySelection();
        syncFormState();
      }
    }
  };

  const alias = input('alias', target?.alias ?? '', { required: true, placeholder: '如 board-01' });
  const address = input('address', initialAddress, {
    required: true,
    spellcheck: false,
    autocomplete: 'off',
    placeholder: '如 tester@10.0.1.25:22 或 deploy@[::1]:2222',
  });
  const privateKey = textarea('private_key', '', {
    rows: 4,
    spellcheck: false,
    autocomplete: 'off',
    className: 'code',
    placeholder: '-----BEGIN OPENSSH PRIVATE KEY-----',
  });
  privateKey.required = !target || Boolean(target.legacy_password);

  const jumpAddress = input('jump_address', initialJumpAddress, {
    spellcheck: false,
    autocomplete: 'off',
    placeholder: '留空表示直连，如 ops@bastion.internal:22',
  });
  const jumpPrivateKey = textarea('jump_private_key', '', {
    rows: 3,
    spellcheck: false,
    autocomplete: 'off',
    className: 'code',
    placeholder: '留空默认复用目标私钥',
  });
  const reuseJumpWrap = target?.has_jump_private_key
    ? checkbox('reuse_target_key_for_jump', false, '跳板机改用目标私钥（清除已保存的独立跳板私钥）')
    : null;
  const reuseJumpCheckbox = reuseJumpWrap ? reuseJumpWrap.querySelector('input') : null;

  const jumpKeyWrap = element('div', '', 'ssh-jump-key-wrap');
  const jumpKeyNote = note(
    target?.has_jump_private_key
      ? '当前已保存独立跳板私钥，留空将继续保留；填写新私钥可替换，或勾选下方选项改用目标私钥。'
      : '留空默认复用上方目标私钥；仅当跳板机使用独立私钥时填写。',
  );
  jumpKeyWrap.append(field('跳板主机私钥（可选）', jumpPrivateKey), jumpKeyNote);
  if (reuseJumpWrap) jumpKeyWrap.append(reuseJumpWrap);

  const untrusted = checkbox('allow_untrusted_pr', Boolean(target?.allow_untrusted_pr), '允许不可信 PR 使用此主机');
  const formStatus = element('p', '', 'ssh-target-status muted');
  formStatus.setAttribute('role', 'status');

  const save = element('button', '测试连接并保存', 'btn-primary');
  save.type = 'submit';
  const cancel = button('取消', () => onCancel(), 'quiet');
  const formActions = element('div', '', 'actions form-actions');
  formActions.append(save, cancel);

  const addressHint = note('');

  const currentRelayValue = () => (mode === 'relay' ? (selectedRelayId || null) : null);

  const needsProbe = () => !target
    || !target.verified
    || Boolean(target.legacy_password)
    || address.value.trim() !== initialAddress
    || jumpAddress.value.trim() !== initialJumpAddress
    || currentRelayValue() !== initialRelayNode
    || Boolean(privateKey.value.trim())
    || Boolean(jumpAddress.value.trim() && jumpPrivateKey.value.trim())
    || Boolean(reuseJumpCheckbox && reuseJumpCheckbox.checked);

  const syncFormState = () => {
    const isRelay = mode === 'relay';
    directModeBtn.setAttribute('aria-pressed', isRelay ? 'false' : 'true');
    relayModeBtn.setAttribute('aria-pressed', isRelay ? 'true' : 'false');
    directModeBtn.className = isRelay ? 'quiet ssh-mode-btn' : 'btn-secondary ssh-mode-btn is-active';
    relayModeBtn.className = isRelay ? 'btn-secondary ssh-mode-btn is-active' : 'quiet ssh-mode-btn';
    relayPanel.hidden = !isRelay;

    address.placeholder = isRelay
      ? '如 ubuntu@127.0.0.1:22（中转机本机 SSH）'
      : '如 tester@10.0.1.25:22 或 deploy@[::1]:2222';
    addressHint.textContent = isRelay
      ? '反向中转模式下目标地址从中转机视角解析：连接中转机本机填 <用户名>@127.0.0.1:22；访问同局域网其他主机请同时为 bot-ssh-relay 追加 --allow-target。容器内仅暴露别名，不暴露真实地址。'
      : '省略 :port 时默认端口 22，兼容 IPv4、域名与 [IPv6]。容器内仅暴露别名，统一通过控制面隧道访问，不暴露真实地址。';

    const hasJump = jumpAddress.value.trim() !== '';
    jumpKeyWrap.hidden = !hasJump;
    if (reuseJumpCheckbox) {
      jumpPrivateKey.disabled = reuseJumpCheckbox.checked;
      if (reuseJumpCheckbox.checked) jumpPrivateKey.value = '';
    }
    save.textContent = needsProbe() ? '测试连接并保存' : '保存更改';
  };

  function setMode(nextMode) {
    if (mode === nextMode) return;
    mode = nextMode;
    sshTargetAnnounce(formStatus, '', false);
    syncFormState();
    if (mode === 'relay' && !relayLoaded) {
      void loadRelayResources(false).catch(err => {
        if (isLive()) sshTargetAnnounce(relayPanelStatus, '加载反向中转信息失败：' + sshTargetErrorText(err), true);
      });
    }
  }

  for (const ctrl of [address, privateKey, jumpAddress, jumpPrivateKey]) {
    ctrl.addEventListener('input', syncFormState);
    ctrl.addEventListener('change', syncFormState);
  }
  if (reuseJumpCheckbox) reuseJumpCheckbox.addEventListener('change', syncFormState);
  syncFormState();
  if (mode === 'relay') {
    void loadRelayResources(false).catch(err => {
      if (isLive()) sshTargetAnnounce(relayPanelStatus, '加载反向中转信息失败：' + sshTargetErrorText(err), true);
    });
  }

  const basicGrid = element('div', '', 'field-grid');
  basicGrid.append(
    field('别名', alias),
    field('目标地址（username@ip:port）', address),
  );

  const keyBlock = element('div', '', 'ssh-key-block');
  keyBlock.append(
    field('SSH 私钥', privateKey),
    note(
      target && !target.legacy_password
        ? '留空将保留控制面当前加密保存的私钥；填写新私钥将替换并重新验证。'
        : '每台主机须使用专用、未加密的 OpenSSH 或 PEM 私钥（ed25519 / RSA / ECDSA）。',
    ),
  );

  const jumpGroup = element('div', '', 'ssh-jump-group');
  jumpGroup.append(
    field('跳板主机（可选，username@ip:port）', jumpAddress),
    note('无需先单独登记跳板主机；填写后由控制面先验证跳板机公钥与私钥再转发至目标主机（反向中转模式下可经中转再过跳板机），容器内不可见跳板机拓扑。'),
    jumpKeyWrap,
  );

  const scopeHint = note('项目内所有角色均可使用已验证的主机，支持原生 ssh / scp / rsync / sftp 与 -L / -R / -D 端口转发；不可信 PR 默认关闭。');

  const children = [
    element(headingLevel, (target ? '编辑' : '新增') + scopeLabel, headingLevel === 'h3' ? 'card-sub' : ''),
    securityNotice,
  ];
  if (target?.legacy_password) {
    const legacyWarn = element('p', '当前记录为已停用的旧密码配置，请填写 SSH 私钥并完成连接测试与指纹确认以重新启用。', 'view-error');
    children.push(legacyWarn);
  }
  children.push(modeWrap, relayPanel, basicGrid, addressHint, keyBlock, jumpGroup, untrusted, scopeHint, formStatus, formActions);
  form.append(...children);

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.disabled) return;
    sshTargetAnnounce(formStatus, '', false);

    const aliasVal = alias.value.trim();
    const addressVal = address.value.trim();
    const jumpAddressVal = jumpAddress.value.trim();
    const privateKeyVal = privateKey.value.trim();
    const jumpPrivateKeyVal = jumpAddressVal && !reuseJumpCheckbox?.checked ? jumpPrivateKey.value.trim() : '';
    const relayVal = currentRelayValue();

    if (!aliasVal) {
      sshTargetAnnounce(formStatus, '请填写主机别名。', true);
      alias.focus();
      return;
    }
    if (mode === 'relay' && !relayVal) {
      sshTargetAnnounce(formStatus, '请先选择或新建一个反向中转节点。', true);
      relaySelect.focus();
      return;
    }
    if (!addressVal) {
      sshTargetAnnounce(formStatus, '请填写目标地址（username@ip:port）。', true);
      address.focus();
      return;
    }
    if ((!target || target.legacy_password) && !privateKeyVal) {
      sshTargetAnnounce(formStatus, '请填写 SSH 私钥。', true);
      privateKey.focus();
      return;
    }

    save.disabled = true;
    try {
      if (!needsProbe()) {
        await onSave({
          alias: aliasVal,
          allow_untrusted_pr: untrusted.querySelector('input').checked,
        });
        return;
      }

      sshTargetAnnounce(formStatus, mode === 'relay' ? '正在经反向中转测试 SSH 连接并验证私钥…' : '正在从控制面测试 SSH 连接并验证私钥…', false);
      const probeBody = {
        address: addressVal,
        jump_address: jumpAddressVal || null,
        relay_node: relayVal,
      };
      if (target) probeBody.target_id = target.id;
      if (privateKeyVal) probeBody.private_key = privateKeyVal;
      if (jumpPrivateKeyVal) probeBody.jump_private_key = jumpPrivateKeyVal;
      if (jumpAddressVal && reuseJumpCheckbox?.checked) probeBody.reuse_target_key_for_jump = true;

      const probed = await api(probePath, 'POST', probeBody);
      if (!isLive()) return;
      if (!probed?.ok || !probed.probe_token) {
        sshTargetAnnounce(formStatus, '连接测试失败：' + sshTargetErrorText({ code: probed?.error || 'ssh_connect_failed' }), true);
        return;
      }

      const details = [];
      if (relayVal) {
        const relayMeta = relayNodes.find(n => n.id === relayVal);
        details.push(`反向中转节点：${relayMeta ? `${relayMeta.name}（${relayVal}）` : relayVal}`);
      }
      if (probed.jump) {
        details.push(`跳板主机：${probed.jump.address}`);
        details.push(`跳板公钥算法：${probed.jump.host_key_algorithm}`);
        details.push(`跳板公钥指纹：${probed.jump.host_key_sha256}`);
        if (target?.jump_host_key_sha256 && target.jump_host_key_sha256 !== probed.jump.host_key_sha256) {
          details.push('注意：跳板主机公钥指纹与此前已保存指纹不一致，请确认跳板机是否更换了主机密钥。');
        }
      }
      details.push(`目标主机：${probed.target.address}`);
      details.push(`目标公钥算法：${probed.target.host_key_algorithm}`);
      details.push(`目标公钥指纹：${probed.target.host_key_sha256}`);
      if (target?.host_key_sha256 && target.host_key_sha256 !== probed.target.host_key_sha256) {
        details.push('注意：目标主机公钥指纹与此前已保存指纹不一致，请确认目标机是否更换了主机密钥。');
      }

      const confirmed = await askConfirm({
        title: '确认 SSH 主机公钥指纹并保存',
        body: [
          '控制面连接测试与公钥认证已通过。请核对以下主机公钥指纹，确认无误后再保存启用：',
          details,
          '确认后将固化上述指纹并正式启用；容器内仅可见别名，统一经控制面隧道连接，不暴露真实地址与私钥。',
        ],
        action: '确认指纹并保存',
      });
      if (!isLive()) return;
      if (!confirmed) {
        sshTargetAnnounce(formStatus, '已取消保存，请核对指纹或配置后重试。', false);
        return;
      }

      const saveBody = {
        alias: aliasVal,
        address: addressVal,
        jump_address: jumpAddressVal || null,
        relay_node: relayVal,
        allow_untrusted_pr: untrusted.querySelector('input').checked,
        probe_token: probed.probe_token,
      };
      if (privateKeyVal) saveBody.private_key = privateKeyVal;
      if (jumpPrivateKeyVal) saveBody.jump_private_key = jumpPrivateKeyVal;
      if (jumpAddressVal && reuseJumpCheckbox?.checked) saveBody.reuse_target_key_for_jump = true;

      await onSave(saveBody);
    } catch (err) {
      if (isLive()) sshTargetAnnounce(formStatus, sshTargetErrorText(err), true);
    } finally {
      if (isLive()) save.disabled = false;
    }
  });

  return { form, focusField: alias };
}

function sshTargetsCard(project, canManage) {
  const targetProject = typeof current !== 'undefined' ? current : null;
  const token = typeof renderToken === 'number' ? renderToken : 0;
  const root = card('SSH 远程主机');
  root.dataset.testid = 'machine-ssh-targets';
  const listing = element('div', '', 'ssh-targets-listing');
  const status = element('p', '', 'ssh-target-status muted');
  status.setAttribute('role', 'status');
  listing.append(note('正在读取 SSH 主机…'));
  root.append(
    note('项目电脑里的所有角色任务（含独立 QA 门禁）均可对已验证生效的别名使用 ssh、scp、sftp、rsync 与 -L/-R/-D 端口转发；不可信 PR 默认关闭。支持直连、跳板机与轻量单二进制反向中转（NAT 穿透），所有目标统一经控制面隧道转发，容器内隐藏真实地址、跳板机与私钥。此处绑定与增删改操作即时生效，无需点击页面保存栏。'),
    status,
    listing,
  );

  const projectPath = '/api/repositories/' + project + '/ssh-targets';
  const poolPath = '/api/ssh-targets';
  let revision = 0;

  const live = () => (typeof current === 'undefined' || current === targetProject)
    && (typeof renderToken !== 'number' || renderToken === token)
    && root.isConnected !== false;

  async function act(control, action, successText = '') {
    if (control) control.disabled = true;
    sshTargetAnnounce(status, '', false);
    try {
      await action();
      if (!live()) return;
      await load();
      if (live() && successText) sshTargetAnnounce(status, successText, false);
    } catch (err) {
      if (live()) sshTargetAnnounce(status, sshTargetErrorText(err), true);
    } finally {
      if (control && live()) control.disabled = false;
    }
  }

  async function load() {
    const version = ++revision;
    const [projectList, pool] = await Promise.all([
      api(projectPath),
      canManage ? api(poolPath) : Promise.resolve({ targets: [] }),
    ]);
    if (version !== revision || !live()) return;

    const projectTargets = Array.isArray(projectList?.targets) ? projectList.targets : [];
    const poolTargets = Array.isArray(pool?.targets) ? pool.targets : [];
    const boundIds = new Set(projectTargets.filter(row => !row.owner_project).map(row => row.id));
    const ownTargets = projectTargets.filter(row => !!row.owner_project);

    // Section 1: Bindings to the platform global SSH host pool (bind/unbind only; no global CRUD here)
    const globalSection = element('section', '', 'ssh-targets-section');
    globalSection.dataset.testid = 'project-ssh-global-bindings';
    const globalHead = element('div', '', 'heading ssh-targets-subhead');
    globalHead.append(element('h4', '绑定全局主机'));
    if (canManage) {
      const manageLink = element('a', '管理全局 SSH 主机 →', 'button-link quiet');
      manageLink.href = '#/settings/ssh-targets';
      manageLink.dataset.testid = 'machine-ssh-global-link';
      globalHead.append(manageLink);
    }
    globalSection.append(
      globalHead,
      note(canManage
        ? '从平台全局 SSH 主机池按需绑定到本项目；全局主机的新增、编辑、测试验证与删除请前往「全局设置 → SSH 远程主机」。'
        : '以下为本项目已绑定的全局 SSH 主机（只读，隐藏真实地址与跳板拓扑）。全局主机的维护与绑定由超级管理员统一管理。'),
    );

    if (canManage) {
      if (!poolTargets.length) {
        globalSection.append(note('全局主机池尚未登记主机，可点击右上方链接前往全局设置登记。'));
      } else {
        const { table, body } = projectTable(['别名', '地址', '验证状态', '操作'], '绑定全局主机');
        table.classList.add('ssh-target-table', 'ssh-target-table-bind');
        for (const row of poolTargets) {
          const linked = boundIds.has(row.id);
          const tr = document.createElement('tr');
          tr.dataset.sshId = row.id;
          tr.dataset.sshAlias = row.alias;
          const aliasCell = element('div', '', 'ssh-alias-cell');
          aliasCell.append(element('strong', row.alias), badge(linked ? '已绑定' : '未绑定', linked ? 'success' : ''));
          tableCell(tr, '别名', aliasCell);
          tableCell(tr, '地址', sshTargetAddressCell(row));
          tableCell(tr, '验证状态', sshTargetStatusCell(row));
          const actions = element('div', '', 'ssh-target-actions');
          const bind = button(linked ? '解除绑定' : '绑定', () =>
            act(
              bind,
              () => api(`${projectPath}/${row.id}/binding`, linked ? 'DELETE' : 'PUT', {}),
              linked ? `已解除绑定全局主机「${row.alias}」。` : `已绑定全局主机「${row.alias}」。`,
            ),
          linked ? 'quiet' : 'btn-secondary');
          if (!linked && !row.verified) {
            bind.disabled = true;
            bind.title = '请先前往全局设置完成密钥配置与连接验证';
          }
          actions.append(bind);
          tableCell(tr, '操作', actions);
          body.append(tr);
        }
        globalSection.append(table);
      }
    } else {
      const boundGlobals = projectTargets.filter(row => !row.owner_project);
      if (!boundGlobals.length) {
        globalSection.append(note('本项目尚未绑定全局主机。'));
      } else {
        const { table, body } = projectTable(['别名', '验证状态', '通道'], '已绑定的全局主机');
        table.classList.add('ssh-target-table', 'ssh-target-table-readonly');
        for (const row of boundGlobals) {
          const tr = document.createElement('tr');
          tr.dataset.sshId = row.id;
          tr.dataset.sshAlias = row.alias;
          const aliasCell = element('div', '', 'ssh-alias-cell');
          aliasCell.append(element('strong', row.alias), badge('已绑定', 'success'));
          tableCell(tr, '别名', aliasCell);
          tableCell(tr, '验证状态', sshTargetStatusCell(row));
          tableCell(tr, '通道', sshTargetChannelCell(row));
          body.append(tr);
        }
        globalSection.append(table);
      }
    }

    // Section 2: Project-exclusive SSH hosts
    const ownSection = element('section', '', 'ssh-targets-section');
    ownSection.dataset.testid = 'project-ssh-own-targets';
    const ownEditor = element('div', '', 'ssh-target-editor-host');
    const openOwnEditor = target => {
      const { form, focusField } = sshTargetEditorForm({
        target,
        probePath: `${projectPath}/probe`,
        scopeLabel: '项目专属主机',
        headingLevel: 'h4',
        isLive: live,
        onCancel: () => ownEditor.replaceChildren(),
        onSave: async body => {
          await api(projectPath + (target ? '/' + target.id : ''), target ? 'PUT' : 'POST', body);
          if (!live()) return;
          await load();
          if (live()) sshTargetAnnounce(status, target ? `已更新项目专属主机「${body.alias}」。` : `已新增并验证项目专属主机「${body.alias}」。`, false);
        },
      });
      ownEditor.replaceChildren(form);
      focusField.focus();
    };

    const ownHead = element('div', '', 'heading ssh-targets-subhead');
    ownHead.append(element('h4', '项目专属主机'));
    if (canManage) ownHead.append(button('新增项目专属主机', () => openOwnEditor(null), 'btn-secondary'));
    ownSection.append(
      ownHead,
      note('仅归本项目使用的专属 SSH 主机，不会对其他项目可见。' + (canManage ? '仅支持密钥认证，支持直连、跳板机与轻量单二进制反向中转，保存前须通过连接测试并确认主机指纹。' : '仅超级管理员可查看真实地址与维护主机。')),
      ownEditor,
    );

    if (!ownTargets.length) {
      ownSection.append(note('尚未登记项目专属主机。'));
    } else {
      const { table, body } = projectTable(canManage ? ['别名', '地址', '验证状态', '操作'] : ['别名', '验证状态', '通道'], '项目专属主机');
      table.classList.add('ssh-target-table', canManage ? 'ssh-target-table-project' : 'ssh-target-table-readonly');
      for (const row of ownTargets) {
        const tr = document.createElement('tr');
        tr.dataset.sshId = row.id;
        tr.dataset.sshAlias = row.alias;
        tableCell(tr, '别名', element('strong', row.alias));
        if (canManage) {
          tableCell(tr, '地址', sshTargetAddressCell(row));
          tableCell(tr, '验证状态', sshTargetStatusCell(row));
          const actions = element('div', '', 'ssh-target-actions');
          actions.append(
            sshTargetTestButton(projectPath, row, actions, live, () => load()),
            button('编辑', () => openOwnEditor(row), 'quiet'),
          );
          const remove = button('删除', async () => {
            if (!await askConfirm({
              title: `删除项目专属 SSH 主机「${row.alias}」？`,
              body: [`地址：${sshTargetAddressText(row)}`, '删除后该项目任务将立即无法使用此主机，且无法恢复。'],
              action: '删除',
              danger: true,
            })) return;
            if (!live()) return;
            await act(remove, () => api(`${projectPath}/${row.id}`, 'DELETE', {}), `已删除项目专属主机「${row.alias}」。`);
          }, 'quiet destructive');
          actions.append(remove);
          tableCell(tr, '操作', actions);
        } else {
          tableCell(tr, '验证状态', sshTargetStatusCell(row));
          tableCell(tr, '通道', sshTargetChannelCell(row));
        }
        body.append(tr);
      }
      ownSection.append(table);
    }

    listing.replaceChildren(globalSection, ownSection);
  }

  const startLoad = () => load().catch(err => {
    if (!live()) return;
    sshTargetAnnounce(status, '读取 SSH 主机失败：' + sshTargetErrorText(err), true);
    listing.replaceChildren(button('重新读取 SSH 主机', () => {
      sshTargetAnnounce(status, '', false);
      listing.replaceChildren(note('正在读取 SSH 主机…'));
      startLoad();
    }, 'quiet'));
  });
  startLoad();
  return root;
}
