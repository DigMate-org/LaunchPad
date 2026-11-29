// Shared SSH remote host helpers (#1379, #1412, #1434), reused by the project「机器配置」card and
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
  ssh_target_changed: '测试期间主机配置已变更，请刷新列表后重试（ssh_target_changed）。',
  ssh_target_denied: '当前无权测试该主机（ssh_target_denied）。',
};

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
  const parts = [];
  if (row.has_jump && row.jump_address) {
    parts.push(`跳板：${row.jump_address}${row.has_jump_private_key ? '（独立私钥）' : '（复用目标私钥）'}`);
  } else if (row.has_jump) {
    parts.push('经跳板机');
  } else {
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
  wrap.append(element('span', row.has_jump ? '经跳板机 · 控制面隧道' : '控制面隧道'));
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

  const securityNotice = element(
    'p',
    '为确保安全，仅支持 SSH 密钥认证，不支持密码登录；私钥仅加密保存在控制面，绝不进入项目电脑容器。',
    'ssh-key-only-notice',
  );
  securityNotice.dataset.testid = 'ssh-key-only-notice';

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

  const needsProbe = () => !target
    || !target.verified
    || Boolean(target.legacy_password)
    || address.value.trim() !== initialAddress
    || jumpAddress.value.trim() !== initialJumpAddress
    || Boolean(privateKey.value.trim())
    || Boolean(jumpAddress.value.trim() && jumpPrivateKey.value.trim())
    || Boolean(reuseJumpCheckbox && reuseJumpCheckbox.checked);

  const syncFormState = () => {
    const hasJump = jumpAddress.value.trim() !== '';
    jumpKeyWrap.hidden = !hasJump;
    if (reuseJumpCheckbox) {
      jumpPrivateKey.disabled = reuseJumpCheckbox.checked;
      if (reuseJumpCheckbox.checked) jumpPrivateKey.value = '';
    }
    save.textContent = needsProbe() ? '测试连接并保存' : '保存更改';
  };
  for (const ctrl of [address, privateKey, jumpAddress, jumpPrivateKey]) {
    ctrl.addEventListener('input', syncFormState);
    ctrl.addEventListener('change', syncFormState);
  }
  if (reuseJumpCheckbox) reuseJumpCheckbox.addEventListener('change', syncFormState);
  syncFormState();

  const basicGrid = element('div', '', 'field-grid');
  basicGrid.append(
    field('别名', alias),
    field('目标地址（username@ip:port）', address),
  );
  const addressHint = note('省略 :port 时默认端口 22，兼容 IPv4、域名与 [IPv6]。容器内仅暴露别名，统一通过控制面隧道访问，不暴露真实地址。');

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
    note('无需先单独登记跳板主机；填写后由控制面先验证跳板机公钥与私钥再转发至目标主机，容器内不可见跳板机拓扑。'),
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
  children.push(basicGrid, addressHint, keyBlock, jumpGroup, untrusted, scopeHint, formStatus, formActions);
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

    if (!aliasVal) {
      sshTargetAnnounce(formStatus, '请填写主机别名。', true);
      alias.focus();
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

      sshTargetAnnounce(formStatus, '正在从控制面测试 SSH 连接并验证私钥…', false);
      const probeBody = {
        address: addressVal,
        jump_address: jumpAddressVal || null,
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
    note('项目电脑里的所有角色任务（含独立 QA 门禁）均可对已验证生效的别名使用 ssh、scp、sftp、rsync 与 -L/-R/-D 端口转发；不可信 PR 默认关闭。所有目标统一经控制面隧道转发，容器内隐藏真实地址、跳板机与私钥。此处绑定与增删改操作即时生效，无需点击页面保存栏。'),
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
      note('仅归本项目使用的专属 SSH 主机，不会对其他项目可见。' + (canManage ? '仅支持密钥认证，可直接填写跳板主机地址，保存前须通过连接测试并确认主机指纹。' : '仅超级管理员可查看真实地址与维护主机。')),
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
