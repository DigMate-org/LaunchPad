// Global SSH remote host pool & reverse relay management (#1412, #1434, #1443): super-administrator settings page (#/settings/ssh-targets).
// Reuses shared SSH form, public-key setup guide, relay command/delete helpers, address summary and connectivity test helpers from static/project/ssh-targets.js.

async function sshTargetsSettingsPage(request) {
  const poolPath = '/api/ssh-targets';
  const [targetsRes, nodesRes, catalogRes] = await Promise.all([
    api(poolPath),
    api('/api/nodes').then(data => ({ ok: true, data })).catch(err => ({ ok: false, err })),
    api('/api/relay-binaries').catch(() => null),
  ]);
  let rows = Array.isArray(targetsRes?.targets) ? targetsRes.targets : [];
  let relayNodes = nodesRes.ok && Array.isArray(nodesRes.data?.nodes)
    ? nodesRes.data.nodes.filter(n => n.driver === 'relay' && n.status !== 'revoked')
    : [];
  let relayLoadError = nodesRes.ok ? '' : ('读取反向中转列表失败：' + sshTargetErrorText(nodesRes.err));
  let relayCatalog = catalogRes && typeof catalogRes === 'object' ? catalogRes : null;

  const section = settingsCard('全局 SSH 远程主机池', 'h2');
  section.dataset.testid = 'global-ssh-targets';

  const guidance = element('p', '整台虚拟电脑跑在远端 Linux Docker 主机上，请前往 ', 'ssh-targets-guidance');
  const computeNodesLink = settingsLink('#/settings/nodes', '计算节点');
  computeNodesLink.dataset.testid = 'ssh-to-compute-nodes-link';
  guidance.append(computeNodesLink, '；任务内通过 ssh / scp / rsync 与端口转发访问异构主机、测试机或嵌入式设备，请在此登记全局 SSH 主机。');

  const intro = note('仅支持 SSH 密钥认证：新增主机时默认自动预生成专用 Ed25519 密钥对，也支持上传或粘贴自有私钥（私钥仅经加密保存在控制面，绝不进入容器或浏览器）；可现场一步测试启用，或先保存稍后测试。');

  const toolbar = element('div', '', 'actions ssh-targets-toolbar');
  const status = element('p', '', 'ssh-target-status muted');
  status.setAttribute('role', 'status');
  const editorHost = element('div', '', 'ssh-target-editor-host');
  const listHost = element('div', '', 'ssh-targets-pool-list');

  const relayCard = settingsCard('反向中转节点管理', 'h2');
  relayCard.dataset.testid = 'ssh-relay-nodes-card';
  const relayIntro = note('管理私网 / NAT 穿透用的轻量反向中转（bot-ssh-relay，仅转发 SSH 隧道），支持查看状态与关联主机、重命名、重签配对令牌及删除。');
  const relayToolbar = element('div', '', 'actions ssh-targets-toolbar');
  const relayStatus = element('p', '', 'ssh-target-status muted');
  relayStatus.setAttribute('role', 'status');
  const relayDetailHost = element('div', '', 'ssh-target-editor-host');
  relayDetailHost.dataset.testid = 'ssh-relay-detail-host';
  const relayListHost = element('div', '', 'ssh-targets-pool-list');

  const live = () => request === renderVersion && section.isConnected !== false;
  let listRevision = 0;
  let relayRevision = 0;
  let activeEditor = null;
  let inspectedRelayId = null;

  const openGuide = (row, justSaved = false, relayContext = null) => {
    activeEditor = null;
    const { root: guideRoot, focusEl } = sshTargetSetupGuide({
      target: row,
      basePath: poolPath,
      headingLevel: 'h3',
      justSaved,
      relayContext,
      isLive: live,
      onVerified: async () => {
        await refresh(`已验证并启用全局主机「${row.alias}」。`);
      },
      onClose: () => editorHost.replaceChildren(),
    });
    editorHost.replaceChildren(guideRoot);
    if (focusEl && typeof focusEl.focus === 'function') focusEl.focus();
  };

  const refreshRelays = async (successText = '') => {
    const version = ++relayRevision;
    try {
      const [freshNodes, freshCatalog] = await Promise.all([
        api('/api/nodes'),
        relayCatalog ? Promise.resolve(relayCatalog) : api('/api/relay-binaries').catch(() => null),
      ]);
      if (version !== relayRevision || !live()) return;
      relayNodes = Array.isArray(freshNodes?.nodes)
        ? freshNodes.nodes.filter(n => n.driver === 'relay' && n.status !== 'revoked')
        : [];
      if (freshCatalog && typeof freshCatalog === 'object') relayCatalog = freshCatalog;
      relayLoadError = '';
      if (inspectedRelayId && !relayNodes.some(n => n.id === inspectedRelayId)) {
        inspectedRelayId = null;
        relayDetailHost.replaceChildren();
      }
      renderRelayList();
      if (successText) sshTargetAnnounce(relayStatus, successText, false);
    } catch (err) {
      if (version !== relayRevision || !live()) return;
      relayLoadError = '读取反向中转列表失败：' + sshTargetErrorText(err);
      renderRelayList();
      sshTargetAnnounce(relayStatus, relayLoadError, true);
    }
  };

  const refreshTargetsOnly = async () => {
    const version = ++listRevision;
    const fresh = await api(poolPath);
    if (version !== listRevision || !live()) return;
    rows = Array.isArray(fresh?.targets) ? fresh.targets : [];
    renderList();
  };

  const refresh = async (successText = '', reopenGuide = null) => {
    const version = ++listRevision;
    const [fresh] = await Promise.all([
      api(poolPath),
      refreshRelays().catch(() => {}),
    ]);
    if (version !== listRevision || !live()) return;
    rows = Array.isArray(fresh?.targets) ? fresh.targets : [];
    activeEditor = null;
    editorHost.replaceChildren();
    renderList();
    if (reopenGuide) {
      const matched = rows.find(r => r.id === reopenGuide.targetId);
      if (matched) openGuide(matched, reopenGuide.justSaved, reopenGuide.relayContext);
    }
    if (successText) sshTargetAnnounce(status, successText, false);
  };

  const openEditor = target => {
    sshTargetAnnounce(status, '', false);
    const editorCtrl = sshTargetEditorForm({
      target,
      basePath: poolPath,
      scopeLabel: '全局主机',
      headingLevel: 'h3',
      isLive: live,
      onRelaysChanged: async () => {
        await Promise.all([
          refreshRelays().catch(() => {}),
          refreshTargetsOnly().catch(() => {}),
        ]);
      },
      onCancel: () => {
        activeEditor = null;
        editorHost.replaceChildren();
      },
      onSave: async (body, meta = {}) => {
        const saved = await api(poolPath + (target ? '/' + target.id : ''), target ? 'PUT' : 'POST', body);
        if (!live()) return;
        const label = body.alias || target?.alias || '';
        const shouldGuide = !saved?.verified || Boolean(meta.rotatedKey);
        const isCustom = saved?.key_source === 'custom' || Boolean(meta.customKey);
        const msg = meta.rotatedKey
          ? `已为全局主机「${label}」重新生成密钥，请将新公钥配置到目标机器后点击「测试连接」。`
          : (meta.verifiedOnSave
            ? `已验证并启用全局主机「${label}」。`
            : (saved?.verified
              ? `已更新全局主机「${label}」。`
              : (isCustom
                ? `已保存全局主机「${label}」的自有私钥（待测试），请点击下方「测试连接」验证私钥与主机指纹后启用。`
                : `已保存全局主机「${label}」（待测试），请按下方指引配置公钥后随时测试启用。`)));
        await refresh(msg, shouldGuide ? { targetId: saved.id, justSaved: true, relayContext: meta.relayContext || null } : null);
      },
    });
    activeEditor = editorCtrl;
    editorHost.replaceChildren(editorCtrl.form);
    editorCtrl.focusField.focus();
  };

  const addButton = button('新增全局主机', () => openEditor(null), 'btn-primary');
  const refreshButton = button('刷新列表', async () => {
    refreshButton.disabled = true;
    sshTargetAnnounce(status, '', false);
    try {
      await refresh();
    } catch (err) {
      if (live()) sshTargetAnnounce(status, '刷新失败：' + sshTargetErrorText(err), true);
    } finally {
      if (live()) refreshButton.disabled = false;
    }
  }, 'quiet');
  toolbar.append(addButton, refreshButton);

  const renderList = () => {
    if (!rows.length) {
      listHost.replaceChildren(note('尚未登记全局 SSH 主机。点击「新增全局主机」添加供各项目按需绑定的共享主机。'));
      return;
    }
    const { table, body } = projectTable(['别名', '地址', '验证状态', '已绑定项目', '操作'], '全局 SSH 远程主机池');
    table.classList.add('ssh-target-table', 'ssh-target-table-global');
    for (const row of rows) {
      const tr = document.createElement('tr');
      tr.dataset.sshId = row.id;
      tr.dataset.sshAlias = row.alias;
      tableCell(tr, '别名', element('strong', row.alias));
      tableCell(tr, '地址', sshTargetAddressCell(row));
      tableCell(tr, '验证状态', sshTargetStatusCell(row));

      const boundProjects = Array.isArray(row.bound_projects) ? row.bound_projects : [];
      const boundCell = element('div', '', 'ssh-bound-projects');
      if (!boundProjects.length) {
        boundCell.append(element('span', '未绑定项目', 'muted'));
      } else {
        for (const project of boundProjects) {
          const linkEl = settingsLink(`#/projects/${encodeURIComponent(project.id)}/machine`, project.full_name || project.id);
          linkEl.className = 'ssh-bound-project-link';
          boundCell.append(linkEl);
        }
      }
      tableCell(tr, '已绑定项目', boundCell);

      const actions = element('div', '', 'ssh-target-actions');
      actions.append(
        sshTargetTestButton(poolPath, row, actions, live, () => refresh(`已验证并启用全局主机「${row.alias}」。`)),
        button('公钥与指引', () => openGuide(row, false), 'quiet'),
        button('编辑', () => openEditor(row), 'quiet'),
      );
      const remove = button('删除', async () => {
        const confirmBody = [`地址：${sshTargetAddressText(row)}`];
        if (boundProjects.length) {
          confirmBody.push(`当前有 ${boundProjects.length} 个项目绑定了此全局主机，删除后这些项目将立即解除绑定并失去访问权限：`);
          confirmBody.push(boundProjects.map(project => project.full_name || project.id));
        } else {
          confirmBody.push('删除后无法恢复。');
        }
        if (!await askConfirm({
          title: `删除全局 SSH 主机「${row.alias}」？`,
          body: confirmBody,
          action: '删除',
          danger: true,
        })) return;
        if (!live()) return;
        remove.disabled = true;
        sshTargetAnnounce(status, '', false);
        try {
          await api(`${poolPath}/${row.id}`, 'DELETE', {});
          if (!live()) return;
          await refresh(`已删除全局主机「${row.alias}」。`);
        } catch (err) {
          if (live()) sshTargetAnnounce(status, sshTargetErrorText(err), true);
        } finally {
          if (live()) remove.disabled = false;
        }
      }, 'quiet destructive');
      actions.append(remove);
      tableCell(tr, '操作', actions);
      body.append(tr);
    }
    listHost.replaceChildren(table);
  };

  // ---- Reverse Relay Node Management Card ----

  const openRelayCommands = (node, pairingToken = null, defaultPlatform = 'linux-amd64') => {
    inspectedRelayId = node.id;
    sshTargetAnnounce(relayStatus, '', false);
    const panel = element('section', '', 'ssh-setup-guide');
    panel.dataset.testid = 'ssh-relay-commands-panel';

    const online = Boolean(node.connected || node.ws_connected || node.status === 'online');
    const [stLabel, stTone] = sshRelayStatusBadgeInfo(node.status, online);
    const head = element('div', '', 'ssh-setup-guide-head');
    const titleWrap = element('div', '', 'ssh-alias-cell');
    titleWrap.append(
      element('h3', `反向中转命令与客户端：${node.name}`, 'card-sub'),
      element('code', node.id),
      badge(stLabel, stTone),
    );
    const closeBtn = button('关闭', () => {
      inspectedRelayId = null;
      relayDetailHost.replaceChildren();
    }, 'quiet');
    closeBtn.dataset.testid = 'ssh-relay-detail-close';
    head.append(titleWrap, closeBtn);

    const panelStatus = element('p', '', 'ssh-target-status muted');
    panelStatus.setAttribute('role', 'status');

    let currentToken = pairingToken;
    const savedPolicy = sshExtractRelayPolicy(node);
    const dlSection = sshRelayDownloadSection({
      catalog: relayCatalog,
      origin: sshRelayCurrentOrigin(),
      defaultPlatform,
      pairingToken: currentToken,
      hasNode: true,
      nodeId: node.id,
      nodeOnline: online,
      nodeStatus: node.status,
      background: true,
      showPlatformBar: true,
      onIssueToken: async () => {
        if (online) {
          const ok = await askConfirm({
            title: `为反向中转「${node.name}」重签一次性配对令牌？`,
            body: ['将签发新的 60 分钟一次性配对令牌，可用于在目标机重新配对或迁移中转客户端。'],
            action: '重签令牌',
          });
          if (!ok || !live()) return;
        }
        sshTargetAnnounce(panelStatus, '', false);
        try {
          const reissued = await api(`/api/nodes/${encodeURIComponent(node.id)}/token`, 'POST', { ttl_minutes: 60 });
          if (!live()) return;
          currentToken = reissued?.pairing_token || null;
          dlSection.update({ pairingToken: currentToken });
          sshTargetAnnounce(panelStatus, `已为「${node.name}」签发新的一次性配对令牌并更新完整运行命令。`, false);
        } catch (err) {
          if (live()) sshTargetAnnounce(panelStatus, '重签配对令牌失败：' + sshTargetErrorText(err), true);
        }
      },
    });

    panel.append(head);
    if (savedPolicy) {
      panel.append(element('p', `已生效转发策略：${sshFormatRelayPolicySummary(savedPolicy)}`, 'muted ssh-target-meta'));
    }
    panel.append(panelStatus, dlSection.root);
    relayDetailHost.replaceChildren(panel);
    closeBtn.focus();
  };

  const openRelayRenameForm = node => {
    inspectedRelayId = node.id;
    sshTargetAnnounce(relayStatus, '', false);
    const form = element('form', '', 'project-form ssh-target-editor');
    form.dataset.testid = 'ssh-relay-rename-form';
    const nameInput = input('relay_name', node.name, { required: true, placeholder: '如 办公室 Mac 中转' });
    const formStatus = element('p', '', 'ssh-target-status muted');
    formStatus.setAttribute('role', 'status');
    const saveBtn = element('button', '保存名称', 'btn-primary');
    saveBtn.type = 'submit';
    const cancelBtn = button('取消', () => {
      inspectedRelayId = null;
      relayDetailHost.replaceChildren();
    }, 'quiet');
    const actions = element('div', '', 'actions form-actions');
    actions.append(saveBtn, cancelBtn);

    form.append(
      element('h3', `重命名反向中转：${node.name}`, 'card-sub'),
      field('中转名称', nameInput),
      formStatus,
      actions,
    );

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (saveBtn.disabled) return;
      const nextName = nameInput.value.trim();
      if (!nextName) {
        sshTargetAnnounce(formStatus, '请填写中转名称。', true);
        nameInput.focus();
        return;
      }
      saveBtn.disabled = true;
      sshTargetAnnounce(formStatus, '', false);
      try {
        await api(`/api/nodes/${encodeURIComponent(node.id)}`, 'PATCH', { name: nextName });
        if (!live()) return;
        inspectedRelayId = null;
        relayDetailHost.replaceChildren();
        await Promise.all([
          refreshRelays(`已将反向中转重命名为「${nextName}」。`),
          refreshTargetsOnly().catch(() => {}),
        ]);
        if (activeEditor) void activeEditor.reloadRelays();
      } catch (err) {
        if (live()) sshTargetAnnounce(formStatus, sshTargetErrorText(err), true);
      } finally {
        if (live()) saveBtn.disabled = false;
      }
    });

    relayDetailHost.replaceChildren(form);
    nameInput.focus();
  };

  const openRelayCreateForm = () => {
    inspectedRelayId = null;
    sshTargetAnnounce(relayStatus, '', false);
    const form = element('form', '', 'project-form ssh-target-editor');
    form.dataset.testid = 'ssh-relay-create-form';
    const nameInput = input('relay_name', '', { required: true, placeholder: '如 办公室 Mac、测试机房中转' });
    let plat = 'linux-amd64';
    const platBar = element('div', '', 'ssh-relay-platforms');
    platBar.setAttribute('role', 'group');
    platBar.setAttribute('aria-label', '选择目标主机操作系统');
    const platButtons = SSH_RELAY_PLATFORMS.map(spec => {
      const b = button(spec.shortLabel, () => {
        plat = spec.platform;
        syncPlat();
      }, 'quiet ssh-platform-btn');
      b.dataset.relayPlatform = spec.platform;
      platBar.append(b);
      return { spec, b };
    });
    const syncPlat = () => {
      for (const { spec, b } of platButtons) {
        const active = spec.platform === plat;
        b.className = active ? 'btn-secondary ssh-platform-btn is-active' : 'quiet ssh-platform-btn';
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    };
    syncPlat();

    const formStatus = element('p', '', 'ssh-target-status muted');
    formStatus.setAttribute('role', 'status');
    const createBtn = element('button', '创建并生成运行命令', 'btn-primary');
    createBtn.type = 'submit';
    createBtn.dataset.testid = 'ssh-relay-create-submit';
    const cancelBtn = button('取消', () => relayDetailHost.replaceChildren(), 'quiet');
    const actions = element('div', '', 'actions form-actions');
    actions.append(createBtn, cancelBtn);

    form.append(
      element('h3', '新建反向中转', 'card-sub'),
      note('创建后将立即生成一次性配对令牌与对应平台的后台运行命令，后续新增 SSH 主机时可直接复用此中转。'),
      field('中转名称', nameInput),
      element('p', '目标主机操作系统', 'muted ssh-target-meta'),
      platBar,
      formStatus,
      actions,
    );

    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (createBtn.disabled) return;
      const name = nameInput.value.trim();
      if (!name) {
        sshTargetAnnounce(formStatus, '请填写中转名称。', true);
        nameInput.focus();
        return;
      }
      createBtn.disabled = true;
      sshTargetAnnounce(formStatus, '', false);
      try {
        const created = await api('/api/nodes', 'POST', { name, driver: 'relay', ttl_minutes: 60 });
        if (!live()) return;
        await refreshRelays(`已创建反向中转「${created?.node?.name || name}」。`);
        if (activeEditor) void activeEditor.reloadRelays();
        if (created?.node) openRelayCommands(created.node, created.pairing_token || null, plat);
      } catch (err) {
        if (live()) sshTargetAnnounce(formStatus, sshTargetErrorText(err), true);
      } finally {
        if (live()) createBtn.disabled = false;
      }
    });

    relayDetailHost.replaceChildren(form);
    nameInput.focus();
  };

  const addRelayBtn = button('新建反向中转', () => openRelayCreateForm(), 'btn-secondary');
  addRelayBtn.dataset.testid = 'ssh-relay-create-btn';
  const refreshRelaysBtn = button('刷新中转列表', async () => {
    refreshRelaysBtn.disabled = true;
    sshTargetAnnounce(relayStatus, '', false);
    try {
      await refreshRelays();
    } finally {
      if (live()) refreshRelaysBtn.disabled = false;
    }
  }, 'quiet');
  refreshRelaysBtn.dataset.testid = 'ssh-relay-list-refresh';
  relayToolbar.append(addRelayBtn, refreshRelaysBtn);

  const renderRelayList = () => {
    if (relayLoadError && !relayNodes.length) {
      const retry = button('重试读取中转列表', () => { void refreshRelays(); }, 'quiet');
      relayListHost.replaceChildren(element('p', relayLoadError, 'view-error'), retry);
      return;
    }
    if (!relayNodes.length) {
      relayListHost.replaceChildren(note('尚未创建反向中转节点。点击「新建反向中转」，或在上方新增 SSH 主机时选择「反向中转（私网 / NAT 穿透）」创建。'));
      return;
    }
    const { table, body } = projectTable(['中转名称', '状态与策略', '关联 SSH 主机', '操作'], '反向中转节点');
    table.classList.add('ssh-target-table', 'ssh-relay-table');
    for (const node of relayNodes) {
      const tr = document.createElement('tr');
      tr.dataset.relayNodeId = node.id;
      tr.dataset.relayNodeName = node.name;

      const nameCell = element('div', '', 'ssh-address-cell');
      nameCell.append(
        element('strong', node.name),
        element('code', node.id),
        element('p', `${node.os || 'linux'}/${node.arch || 'amd64'}${node.agent_version ? ' · ' + node.agent_version : ''}`, 'muted ssh-target-meta'),
      );
      tableCell(tr, '中转名称', nameCell);

      const online = Boolean(node.connected || node.ws_connected || node.status === 'online');
      const [stLabel, stTone] = sshRelayStatusBadgeInfo(node.status, online);
      const statusCell = element('div', '', 'ssh-status-cell');
      statusCell.append(badge(stLabel, stTone));
      statusCell.append(element('p', node.last_heartbeat_at ? `最近心跳：${timeText(node.last_heartbeat_at)}` : '尚未连接', 'muted ssh-target-meta'));
      const savedPolicy = sshExtractRelayPolicy(node);
      if (savedPolicy) {
        statusCell.append(element('p', `策略：${sshFormatRelayPolicySummary(savedPolicy)}`, 'muted ssh-target-meta'));
      }
      tableCell(tr, '状态与策略', statusCell);

      const linkedTargets = Array.isArray(node.ssh_targets) ? node.ssh_targets : [];
      const hostsCell = element('div', '', 'ssh-bound-projects');
      if (!linkedTargets.length) {
        hostsCell.append(element('span', '未关联主机', 'muted'));
      } else {
        for (const t of linkedTargets) {
          if (t.owner_project) {
            const linkEl = settingsLink(`#/projects/${encodeURIComponent(t.owner_project)}/machine`, `${t.alias}（${t.owner_project_name || t.owner_project}）`);
            linkEl.className = 'ssh-bound-project-link';
            hostsCell.append(linkEl);
          } else {
            hostsCell.append(element('span', `${t.alias}（全局）`, 'ssh-relay-host-chip'));
          }
        }
      }
      tableCell(tr, '关联 SSH 主机', hostsCell);

      const actions = element('div', '', 'ssh-target-actions');
      actions.append(
        button('命令与重签', () => openRelayCommands(node, null), 'quiet'),
        button('重命名', () => openRelayRenameForm(node), 'quiet'),
      );
      const removeBtn = button('删除', async () => {
        if (!await sshConfirmDeleteRelayNode(node)) return;
        if (!live()) return;
        removeBtn.disabled = true;
        sshTargetAnnounce(relayStatus, '', false);
        try {
          await api(`/api/nodes/${encodeURIComponent(node.id)}`, 'DELETE', { confirm: true });
          if (!live()) return;
          if (inspectedRelayId === node.id) {
            inspectedRelayId = null;
            relayDetailHost.replaceChildren();
          }
          await Promise.all([
            refreshRelays(`已删除反向中转「${node.name}」。`),
            refreshTargetsOnly().catch(() => {}),
          ]);
          if (activeEditor) void activeEditor.reloadRelays();
        } catch (err) {
          if (live()) sshTargetAnnounce(relayStatus, '删除反向中转失败：' + sshTargetErrorText(err), true);
        } finally {
          if (live()) removeBtn.disabled = false;
        }
      }, 'quiet destructive');
      actions.append(removeBtn);
      tableCell(tr, '操作', actions);

      body.append(tr);
    }
    relayListHost.replaceChildren(table);
  };

  renderList();
  renderRelayList();
  section.append(guidance, intro, toolbar, status, editorHost, listHost);
  relayCard.append(relayIntro, relayToolbar, relayStatus, relayDetailHost, relayListHost);
  return [section, relayCard];
}
