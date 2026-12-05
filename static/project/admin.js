// Strictly super-admin-only project settings (#/projects/:id/admin, #1555).
// Isolates project lifecycle/danger controls, public board visibility toggle, legacy admin assignments,
// per-project container resource & egress overrides, compute node binding, SSH host management, and technical diagnostics.

function projectAdminSection() {
  if (!isSuperAdminUser()) return [pageNotFoundState(current.id)];
  const id = String(current.id);
  const rawTab = projectQueryParams().get('tab') || '';
  const activeTab = ['compute', 'ssh'].includes(rawTab) ? rawTab : 'controls';
  const tabs = projectSubTabs('超管设置页签', [
    { key: 'controls', label: '管控与状态', href: `#/projects/${id}/admin`, testId: 'admin-tab-controls' },
    { key: 'compute', label: '资源与节点', href: `#/projects/${id}/admin?tab=compute`, testId: 'admin-tab-compute' },
    { key: 'ssh', label: 'SSH 主机', href: `#/projects/${id}/admin?tab=ssh`, testId: 'admin-tab-ssh' },
  ], activeTab);

  if (activeTab === 'compute') return [tabs, ...adminComputeTab()];
  if (activeTab === 'ssh') return [tabs, sshTargetsCard(id, true)];
  return [tabs, ...adminControlsTab()];
}

function adminControlsTab() {
  const layout = element('div', '', 'project-admin-layout');
  layout.append(
    adminProjectAccountCard(),
    adminBoardVisibilityCard(),
    adminProjectDangerCard(),
    adminLegacyMembersCard(),
    adminTechInfoFold(),
  );
  return [layout];
}

function adminProjectAccountCard() {
  const target = current, { repository, account, installed } = target, id = String(target.id);
  const host = card('处理账号');
  host.dataset.testid = 'admin-project-account';
  const candidates = Array.isArray(target.availableAccounts) && target.availableAccounts.length
    ? target.availableAccounts
    : (Array.isArray(installed?.available_accounts) ? installed.available_accounts : []);
  const currentCandidate = candidates.find(c => c.account_id === repository.account_id) || null;
  const currentName = account?.name || currentCandidate?.account_name || installed?.account_name || repository.account_id;
  const currentType = account?.type || currentCandidate?.account_type || '';
  const currentAppId = account?.app_id || currentCandidate?.app_id || null;
  const currentSlug = account?.app_slug || currentCandidate?.app_slug || null;
  const currentLabel = currentType === 'github_app'
    ? `${currentName}（GitHub App${currentAppId ? ` · App ID ${currentAppId}` : ''}）`
    : currentType === 'bot_account'
      ? `${currentName}（用户 Token）`
      : currentName;
  const installSummary = (() => {
    if (installed?.installed === false) return '当前账号已移出安装，建议切换到其他已安装就绪的账号';
    if (currentCandidate && !currentCandidate.ready) return `未就绪（${typeof accountNotReadyReasonText === 'function' ? accountNotReadyReasonText(currentCandidate.not_ready_reason) : currentCandidate.not_ready_reason}）`;
    if (installed?.installation_id || currentCandidate?.installation_id) return `安装 ${installed?.installation_id || currentCandidate?.installation_id}（已就绪）`;
    if (installed?.installed === true || currentCandidate?.installed) return '已就绪';
    return '待同步安装范围';
  })();
  const mentionHint = currentSlug
    ? `@${currentSlug} / @${currentSlug}[bot]（同时保留 @bot）`
    : account?.actor_login
      ? `@${account.actor_login}（同时保留 @bot）`
      : '同步安装列表或首次识别身份后自动启用当前 App 名称（同时保留 @bot）';

  host.append(
    facts([
      ['当前处理账号', currentLabel],
      ['安装状态', installSummary],
      ['自适应 @ 提及', mentionHint],
    ]),
    note('切换处理账号会无损保留全部历史任务、策略、角色、技能、密钥、项目笔记、公开看板与虚拟电脑，仅更新项目绑定的 GitHub 账号；运行中的任务须先结束或停止。'),
  );

  const others = candidates.filter(c => c.account_id !== repository.account_id);
  const readyOthers = others.filter(c => c.ready);
  const feedback = element('p', '', 'view-error');
  feedback.setAttribute('role', 'alert');

  if (!others.length) {
    const guide = element('div', '', 'account-switch-guide');
    guide.dataset.testid = 'admin-account-switch-guide';
    guide.append(
      note('当前没有其他覆盖此仓库的已安装账号。请先在「全局设置 → 机器人账号」添加新的 GitHub App、在 GitHub 将其安装到此仓库并同步安装列表，之后即可在此无损切换。'),
    );
    const linkWrap = element('div', '', 'actions');
    const goAccounts = element('a', '前往机器人账号设置', 'button-link btn-secondary');
    goAccounts.href = '#/settings/github';
    linkWrap.append(goAccounts);
    guide.append(linkWrap);
    host.append(guide);
    return host;
  }

  const controls = element('div', '', 'account-switch-controls');
  const select = document.createElement('select');
  select.name = 'target_account_id';
  select.setAttribute('aria-label', '目标处理账号');
  select.dataset.testid = 'admin-account-switch-select';
  for (const candidate of others) {
    const label = typeof accountCandidateLabel === 'function'
      ? accountCandidateLabel(candidate)
      : `${candidate.account_name}${candidate.ready ? '（已就绪）' : '（未就绪）'}`;
    const opt = new Option(label, candidate.account_id);
    opt.disabled = !candidate.ready;
    select.add(opt);
  }
  const preferred = readyOthers[0] || others[0];
  if (preferred) select.value = preferred.account_id;

  const switchBtn = button('切换处理账号', async () => {
    const chosen = others.find(c => c.account_id === select.value);
    if (!chosen || !chosen.ready) return;
    feedback.textContent = '';
    const confirmed = await askConfirm({
      title: `将 ${repository.full_name} 切换到 ${chosen.account_name}？`,
      body: [
        `切换后由「${chosen.account_name}」接管该项目的 Webhook、评论、检视与开发写入。`,
        '全部历史任务、策略、角色、密钥、项目笔记、公开看板与虚拟电脑均无损保留；@ 提及触发名会立即自适应为新账号（同时保留 @bot）。',
        '跨 App 编辑历史评论遇 403 时将自动发布新评论并更新锚点；若有正在运行中的任务，服务端将拒绝本次切换。',
      ],
      action: '确认切换',
      run: async () => {
        try {
          await api(`/api/repositories/${encodeURIComponent(id)}/account`, 'PATCH', { account_id: chosen.account_id });
        } catch (err) {
          throw new Error(typeof accountSwitchErrorMessage === 'function' ? accountSwitchErrorMessage(err) : readErrorText(err));
        }
      },
    });
    if (!confirmed || current !== target) return;
    if (Array.isArray(repositories)) {
      const entry = repositories.find(r => String(r.id) === id);
      if (entry) entry.account_id = chosen.account_id;
    }
    if (typeof forgetConsoleGaps === 'function') forgetConsoleGaps();
    await reloadWith(`处理账号已切换为 ${chosen.account_name}。`);
  }, 'btn-primary');
  switchBtn.dataset.testid = 'admin-account-switch-submit';
  switchBtn.disabled = !readyOthers.length;

  controls.append(field('切换到目标账号', select));
  const actions = element('div', '', 'actions');
  actions.append(switchBtn);
  if (!readyOthers.length) {
    const goAccounts = element('a', '查看机器人账号与安装', 'button-link quiet');
    goAccounts.href = '#/settings/github';
    actions.append(goAccounts);
    controls.append(note('覆盖此仓库的其他账号当前均未就绪（缺少凭据或安装已暂停/待同步），请先在全局设置修复后再切换。'));
  }
  host.append(controls, actions, feedback);
  return host;
}

function adminBoardVisibilityCard() {
  const target = current, id = String(target.id), token = renderToken;
  const host = card('公开看板可见性');
  host.dataset.testid = 'admin-board-visibility';
  const body = element('div', '');
  body.append(note('正在读取公开看板状态…'));
  host.append(body);
  const live = () => current === target && renderToken === token && current.section === 'admin' && host.isConnected !== false;

  const load = async (flashText = '') => {
    try {
      const data = await api(`/api/repositories/${encodeURIComponent(id)}/board`);
      if (!live()) return;
      const board = data.board || {};
      const origin = data.board_origin || {};
      const nodes = [];
      if (flashText) {
        const flash = element('p', flashText, 'view-success flash');
        flash.setAttribute('role', 'status');
        nodes.push(flash);
      }
      const stateText = !board.enabled
        ? '未公开'
        : board.state === 'published'
          ? '已公开（已生成快照）'
          : '已开启公开，等待首次采集';
      const visibilityMode = !board.enabled_explicit
        ? '跟随仓库可见性（公开仓默认开启，私有仓默认关闭）'
        : board.enabled ? '已手动开启（包括私有仓显式公开）' : '已手动关闭';
      const urlNode = (() => {
        if (!board.enabled) return '未开启公开访问';
        if (!board.url) return '尚未配置公网地址，暂无法生成直达链接';
        const wrap = element('span', '', 'project-board-url-row');
        const anchor = link(board.url, '打开公开看板 ↗', 'button-link btn-secondary');
        anchor.setAttribute('aria-label', `打开 ${target.repository.full_name} 公开看板`);
        wrap.append(anchor, element('code', board.url));
        return wrap;
      })();
      const originNode = (() => {
        if (origin.origin) {
          const sourceText = origin.source === 'console' ? '控制台已验证' : '环境变量 BOT_PUBLIC_BOARD_ORIGIN';
          return `${origin.origin}（已跨 Origin 隔离，来源：${sourceText}）`;
        }
        const wrap = element('span', '未配置独立看板域名（复用控制台域名）。');
        const accessLink = element('a', '前往「全局设置 → 公网与外部接入」配置');
        accessLink.href = '#/settings/access';
        wrap.append(' ', accessLink);
        return wrap;
      })();
      nodes.push(
        facts([
          ['公开状态', stateText],
          ['可见性策略', visibilityMode],
          ['看板直达地址', urlNode],
          ['独立看板域名', originNode],
        ]),
        note('公开状态与项目自动化启停分别保存，与项目列表开关保持一致；私有仓也可显式开启公开。'),
      );
      const feedback = element('p', '', 'muted');
      feedback.setAttribute('role', 'status');
      feedback.setAttribute('aria-live', 'polite');
      const errLine = element('p', '', 'view-error');
      errLine.setAttribute('role', 'alert');
      const actions = element('div', '', 'actions project-board-status-actions');
      const toggleBtn = button(board.enabled ? '关闭公开看板' : '开启公开看板', async () => {
        const nextEnabled = !board.enabled;
        if (!await confirmBoardVisibility(target.repository, nextEnabled)) return;
        toggleBtn.disabled = true;
        errLine.textContent = '';
        feedback.textContent = '正在保存公开状态…';
        try {
          const { board: updated } = await api(`/api/installations/${encodeURIComponent(id)}/board`, 'PATCH', { enabled: nextEnabled });
          if (!live()) return;
          if (target.installed) {
            Object.assign(target.installed, { board_enabled: updated.enabled, board_state: updated.state, board_url: updated.url });
          }
          await load(updated.enabled ? '已开启公开看板；数据允许免登录公开访问。' : '已关闭公开看板。');
        } catch (err) {
          if (!live()) return;
          feedback.textContent = '';
          errLine.textContent = '公开设置保存失败：' + projectBoardErrorMessage(err);
          toggleBtn.disabled = board.installed !== true;
        }
      }, board.enabled ? 'quiet destructive' : 'btn-primary');
      toggleBtn.disabled = board.installed !== true;
      if (board.installed !== true) toggleBtn.title = '仓库当前不在 GitHub App 安装范围内';
      const configLink = element('a', '调整看板基础配置 →', 'button-link quiet');
      configLink.href = `#/projects/${id}/members?tab=board`;
      actions.append(toggleBtn, configLink);
      nodes.push(actions, feedback, errLine);
      body.replaceChildren(...nodes);
    } catch (err) {
      if (!live()) return;
      body.replaceChildren(consoleState('公开看板状态读取失败', projectBoardErrorMessage(err), {
        tone: 'error',
        retry: () => load(),
        retryLabel: '重新读取',
      }));
    }
  };
  void load();
  return host;
}

function adminProjectDangerCard() {
  const target = current, { repository, policy } = target, id = String(target.id);
  const danger = card('项目启停与删除');
  danger.classList.add('project-danger');
  danger.dataset.testid = 'admin-project-danger';
  danger.append(note('禁用会停止新任务、中止正在执行的任务并停止虚拟电脑，保留已有数据；删除会清除本系统项目数据，且仍须通过服务端实时检查。'));
  const impact = element('p', '', 'muted');
  impact.dataset.projectDangerTasks = '';
  impact.setAttribute('role', 'status');
  impact.textContent = '正在读取推进中的任务…';
  danger.append(impact, consoleLink(`#/projects/${id}/overview/active`, '查看推进中的任务', '打开总览里同一范围的任务记录'));
  api(`/api/tasks?${new URLSearchParams({ repository_id: id, summary: '1', group: 'active', limit: '1' })}`).then(data => {
    if (current !== target) return;
    const active = data.summary?.active;
    if (!Number.isSafeInteger(active)) throw new Error('任务计数格式无法识别');
    impact.textContent = active
      ? `当前 ${active} 项任务在推进中；禁用会中止其中正在执行的任务，已有数据保留。`
      : '当前没有推进中的任务；禁用后不再处理新的 Issue／PR。';
  }).catch(() => {
    if (current !== target) return;
    impact.classList.add('view-error');
    impact.textContent = '暂时无法读取推进中的任务数；禁用会中止正在执行的任务，这里不按零处理。可用页面上的“刷新项目设置”重试。';
  });
  const feedback = element('p', '', 'view-error');
  feedback.setAttribute('role', 'alert');
  const actions = element('div', '', 'actions');
  const change = button(policy.enabled ? '禁用项目' : '启用项目', async () => {
    if (!await askConfirm({
      title: `${policy.enabled ? '禁用' : '启用'} ${repository.full_name}？`,
      body: [
        policy.enabled ? '新 Issue／PR 不再处理；正在执行的任务会中止，虚拟电脑停止，已有数据保留。' : '恢复按当前自动化与模型配置处理任务。',
        '公开看板可见性由上方「公开看板可见性」独立控制。',
      ],
      action: policy.enabled ? '禁用' : '启用',
      danger: !!policy.enabled,
    })) return;
    change.disabled = true;
    feedback.textContent = '';
    try {
      await api(`/api/installations/${id}/${policy.enabled ? 'disable' : 'activate'}`, 'POST', {});
      if (current === target) await reloadProject();
    } catch (err) {
      feedback.textContent = `项目${policy.enabled ? '禁用' : '启用'}失败：${readErrorText(err)}`;
    } finally {
      change.disabled = false;
    }
  }, policy.enabled ? 'destructive' : '');
  const remove = button('删除项目', () => deleteProject({ id, full_name: repository.full_name, registered: true }, async () => {
    const fromList = !!(history.state && history.state.projectListOrigin);
    if (current === target) { current = null; location.hash = target.globalSettings || fromList ? '#/settings/projects' : '#/projects'; }
  }), 'quiet destructive');
  actions.append(change, remove);
  danger.append(actions, feedback);
  return danger;
}

function adminLegacyMembersCard() {
  const target = current, address = location.hash;
  const host = card('项目管理员分配');
  host.dataset.testid = 'admin-legacy-members';
  host.append(note('正在读取项目管理员分配…'));
  const isCurrent = () => current === target && location.hash === address && host.isConnected;
  void renderLegacyProjectAdminAssignments(host, target, isCurrent);
  return host;
}

function adminTechInfoFold() {
  const { repository, account, installed, environment } = current;
  const advanced = element('details', '', 'fold basic-advanced');
  advanced.dataset.testid = 'admin-tech-info';
  advanced.append(element('summary', '仓库安装与技术信息'));
  const tech = card('技术信息');
  tech.append(facts([
    ['仓库 ID', repository.id],
    ['所有者', installed?.owner_login ? `${installed.owner_login}（${repository.owner_id}）` : repository.owner_id],
    ['处理账号', account?.name || installed?.account_name || repository.account_id],
    ['安装', !installed ? null : installed.installed === null ? '不在安装列表' : `${installed.installation_id ? '安装 ' + installed.installation_id : '机器人账号可见'}${installed.installed === false ? '（已移出）' : ''}`],
    ['虚拟电脑', projectEnvironmentState()],
    ['机器规格', environment?.environment.computer ? `${environment.environment.computer.cpus} CPU · ${environment.environment.computer.memory_mb} MB` : null],
  ]));
  advanced.append(tech);
  return advanced;
}

function adminComputeTab() {
  const { environment } = current, pc = environment?.environment.computer;
  const nodeBinding = nodeBindingCard(true);
  if (!pc) {
    return [
      card('容器资源覆写与外网访问'),
      nodeBinding,
    ].map((node, i) => {
      if (i === 0) {
        node.append(
          note('暂时读不到虚拟电脑规格。连接恢复后可重新读取配置。'),
          button('重新读取电脑配置', () => reloadProject().catch(error)),
        );
      }
      return node;
    });
  }
  const unread = !current.rules;
  const effective = current.rules?.computer || pc;
  const shown = {
    ...pc,
    ...effective,
    network_policy: effective.egress === undefined ? pc.network_policy : effective.egress ? 'internet egress' : 'internal, no egress',
  };
  const own = name => current.rules?.computer ? current.rules.computer[name] : pc.inherited?.includes(name) ? undefined : pc[name];
  const names = { cpus: 'CPU', memory_mb: '内存', pids: '进程数', tmp_mb: '/tmp', egress: '外网访问' };
  const configField = (label, control, name) => machineConfigField(label, control, name, pc, own, unread);

  const resourceGrid = element('div', '', 'field-grid');
  resourceGrid.append(
    configField('CPU（核）', buildMachineResourceControl(pc, own, 'cpus', '0.25'), 'cpus'),
    configField('内存（MB）', buildMachineResourceControl(pc, own, 'memory_mb', '128'), 'memory_mb'),
    configField('进程数上限', buildMachineResourceControl(pc, own, 'pids', '1'), 'pids'),
    configField('/tmp 大小（MB）', buildMachineResourceControl(pc, own, 'tmp_mb', '16'), 'tmp_mb'),
  );
  const egressControl = checkbox('egress', shown.network_policy === 'internet egress', '允许访问外网（安装依赖、访问测试地址）');

  const resourceNote = '留空跟随全局默认（全局设置 → 虚拟电脑与工具）。构建预编译镜像时按此项目的 CPU 与内存上限执行。'
    + (pc.host_memory_cap_mb != null ? ` 当前宿主机单容器内存安全上限为 ${pc.host_memory_cap_mb} MB（预留 25% 给宿主机与控制面）` : '')
    + (pc.host_clamped ? `，已将原目标 ${pc.configured_memory_mb} MB 自动收紧至 ${pc.memory_mb} MB 生效。` : pc.host_memory_cap_mb != null ? '。' : '');

  const group = (title, text, ...children) => {
    const section = element('section', '', 'machine-config-group');
    section.append(element('h4', title), note(text), ...children);
    return section;
  };
  const fields = element('div', '', 'machine-config-fields');
  fields.append(
    group('资源上限', resourceNote, resourceGrid),
    group('网络访问', '控制项目电脑是否允许访问外网。', configField('网络访问', egressControl, 'egress')),
  );

  const impact = element('aside', '', 'machine-config-impact'), draft = element('p', '', 'machine-config-draft');
  draft.setAttribute('role', 'status');
  impact.append(
    element('h4', '保存影响'),
    draft,
    note('保存后将按新的资源上限或外网策略更新项目电脑；工作卷、笔记与代次保留。'),
  );
  if (pc.resources_pending) impact.append(note('全局默认已变化，电脑等待空闲后重建。'));

  const layout = element('div', '', 'machine-config-layout');
  layout.append(fields, impact);
  const nodes = [
    note(unread ? '暂时读不到已保存的机器配置，目前显示电脑报告的值。' : '留空某项即恢复继承全局默认；仅保存与当前已保存覆写不同的字段。'),
    layout,
  ];

  const readSpec = (form, releasing = false) => {
    const spec = {};
    for (const name of specFields) {
      const control = form.elements[name], text = control.value.trim();
      if (releasing) control.machineReleaseIfAccepted?.();
      const reason = control.machineValueError?.(text) ?? '';
      if (control.dataset.invalidNumber === '1' || reason) {
        throw new Error(`${names[name]}：${reason || '这个字段只能填数字'}`);
      }
      const value = text === '' ? null : Number(text);
      if (value !== (own(name) ?? null)) spec[name] = value;
    }
    if (form.elements.egress.checked !== (shown.network_policy === 'internet egress')) spec.egress = form.elements.egress.checked;
    return spec;
  };

  const canEdit = !unread;
  const form = settingsForm('容器资源覆写与外网访问', nodes, async (form, progress) => {
    const spec = readSpec(form, true);
    if (!Object.keys(spec).length) return '没有改动';
    progress('正在按新配置更新虚拟电脑…');
    await api(`/api/environments/${current.id}/configure`, 'POST', {
      operation_id: operationId(),
      generation: environment.environment.generation,
      spec,
    });
    return '已保存，虚拟电脑已按新配置重建';
  }, { editable: canEdit, hideActions: canEdit });
  form.classList.add('machine-config-card');
  form.dataset.testid = 'admin-resource-overrides';

  const update = () => {
    try {
      const changes = Object.keys(readSpec(form.querySelector('form')));
      draft.textContent = changes.length ? '有未保存的更改：' + changes.map(key => names[key]).join('、') : '已保存';
    } catch (err) {
      draft.textContent = '有未保存的更改：' + readErrorText(err);
    }
  };
  form.addEventListener('input', update);
  form.addEventListener('change', update);
  update();
  form.settingDirty = () => { try { return !!Object.keys(readSpec(form.querySelector('form'))).length; } catch { return true; } };
  form.settingClearDraft = () => {};

  const sourceReadError = element('p', '', 'view-error');
  sourceReadError.hidden = true;
  const reread = button('重新读取电脑配置', async () => {
    const target = current, actor = me, address = location.hash, live = () => current === target && me === actor && location.hash === address;
    let dirty = true; try { dirty = !!Object.keys(readSpec(form.querySelector('form'))).length; } catch {}
    if (dirty && !await askConfirm({ title: '重新读取已保存配置？', body: ['本组未保存的输入将被替换。取消可继续保留草稿。'], action: '重新读取' })) return;
    if (!live()) return;
    reread.disabled = true; sourceReadError.hidden = true;
    try { if (live()) await reloadProject(); }
    catch (err) {
      if (live()) {
        sourceReadError.textContent = '重新读取失败：' + readErrorText(err);
        sourceReadError.setAttribute('role', 'alert');
        sourceReadError.hidden = false;
      }
    } finally { reread.disabled = false; }
  }, 'quiet');

  const heading = form.querySelector('h3'), toolbar = element('div', '', 'heading');
  heading.replaceWith(toolbar);
  if (!canEdit) toolbar.append(heading, reread);
  else toolbar.append(heading);
  toolbar.after(sourceReadError);
  if (unread) toolbar.after(note('已保存的机器配置读取失败，不能区分项目自己的值和默认值。请重新读取配置后保存。'));

  const page = element('div', '', 'machine-settings');
  page.append(form, nodeBinding);
  if (canEdit) {
    attachUnifiedSettingsBar(page, [form], {
      dirty: () => form.settingDirty(),
      advanced: [reread],
    });
  }
  return [page];
}
