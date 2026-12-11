// Strictly super-admin-only project settings (#/projects/:id/admin, #1555).
// Isolates project lifecycle/danger controls, public board visibility toggle, legacy admin assignments,
// per-project container resource & egress overrides, compute node binding, SSH host management, and technical diagnostics.

function projectAdminSection() {
  if (!isSuperAdminUser()) return [pageNotFoundState(current.id)];
  const id = String(current.id);
  const rawTab = projectQueryParams().get('tab') || '';
  // The experimental eval task bank (#83) exists only while its default-off flag is on: without it
  // the tab is not listed and an old ?tab=eval address falls back to the controls tab unchanged.
  const evalBank = evalBankUiEnabled();
  // Same pattern for the experimental skill-candidate pipeline: no flag, no tab, no candidate view.
  const skillCandidates = skillCandidatesUiEnabled();
  const activeTab = ['compute', 'ssh'].includes(rawTab) || (evalBank && rawTab === 'eval') || (skillCandidates && rawTab === 'skill-candidates') ? rawTab : 'controls';
  const tabs = projectSubTabs('超管设置页签', [
    { key: 'controls', label: '管控与状态', href: `#/projects/${id}/admin`, testId: 'admin-tab-controls' },
    { key: 'compute', label: '资源与节点', href: `#/projects/${id}/admin?tab=compute`, testId: 'admin-tab-compute' },
    { key: 'ssh', label: 'SSH 主机', href: `#/projects/${id}/admin?tab=ssh`, testId: 'admin-tab-ssh' },
    ...(evalBank ? [{ key: 'eval', label: '评测题库（实验性）', href: `#/projects/${id}/admin?tab=eval`, testId: 'admin-tab-eval' }] : []),
    ...(skillCandidates ? [{ key: 'skill-candidates', label: '技能候选（实验版）', href: `#/projects/${id}/admin?tab=skill-candidates`, testId: 'admin-tab-skill-candidates' }] : []),
  ], activeTab);

  if (activeTab === 'compute') return [tabs, ...adminComputeTab()];
  if (activeTab === 'ssh') return [tabs, sshTargetsCard(id, true)];
  if (activeTab === 'eval') return [tabs, ...adminEvalBankTab(id)];
  if (activeTab === 'skill-candidates') return [tabs, ...adminSkillCandidatesTab(id)];
  return [tabs, ...adminControlsTab()];
}

function adminControlsTab() {
  const layout = element('div', '', 'project-admin-layout');
  layout.append(
    adminBoardVisibilityCard(),
    adminProjectDangerCard(),
    adminLegacyMembersCard(),
    adminTechInfoFold(),
    adminEvalBankFlagCard(),
    adminSkillCandidatesFlagCard(),
  );
  return [layout];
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
        : board.state === 'origin_required'
          ? '待配置独立看板域名（暂不可访问）'
          : board.state === 'published'
            ? '已公开（已生成快照）'
            : '已开启公开，等待首次采集';
      const visibilityMode = !board.enabled_explicit
        ? '跟随仓库可见性（公开仓默认开启，私有仓默认关闭）'
        : board.enabled ? '已手动开启（包括私有仓显式公开）' : '已手动关闭';
      const urlNode = (() => {
        if (!board.enabled) return '未开启公开访问';
        if (!origin.origin) return '需先配置独立公开看板域名后才能对外提供看板';
        if (!board.url) return '暂无法生成直达链接';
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
        const wrap = element('span', '未配置独立看板域名（必须配置独立域名后才能使用公开看板）。');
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
          toggleBtn.disabled = board.installed !== true || (!board.enabled && !origin.origin);
        }
      }, board.enabled ? 'quiet destructive' : 'btn-primary');
      toggleBtn.disabled = board.installed !== true || (!board.enabled && !origin.origin);
      if (board.installed !== true) toggleBtn.title = '仓库当前不在 GitHub App 安装范围内';
      else if (!board.enabled && !origin.origin) toggleBtn.title = '需先在「全局设置 → 公网与外部接入」配置公开看板独立域名';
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
  danger.append(note('停用会停止新任务、中止正在执行的任务并停止虚拟电脑，保留已有数据；删除会清除本系统项目数据，且仍须通过服务端实时检查。'));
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
      ? `当前 ${active} 项任务在推进中；停用会中止其中正在执行的任务，已有数据保留。`
      : '当前没有推进中的任务；停用后不再处理新的 Issue／PR。';
  }).catch(() => {
    if (current !== target) return;
    impact.classList.add('view-error');
    impact.textContent = '暂时无法读取推进中的任务数；停用会中止正在执行的任务，这里不按零处理。可用页面上的“刷新项目设置”重试。';
  });
  const feedback = element('p', '', 'view-error');
  feedback.setAttribute('role', 'alert');
  const actions = element('div', '', 'actions');
  // Issue #1: the danger area keeps its own longer action beside the short 停用/启用 entries elsewhere on the page; the
  // shared control also keeps a failed page refresh after a successful write from reading as a failed stop/start.
  const change = typeof projectLifecycleControl === 'function'
    ? projectLifecycleControl({ id, full_name: repository.full_name, registered: true, enabled: !!policy.enabled }, () => reloadProject(),
      { caption: policy.enabled ? '停用项目' : '启用项目', className: policy.enabled ? 'destructive' : '', feedback })
    : null;
  if (change) actions.append(change);
  const remove = button('删除项目', () => deleteProject({ id, full_name: repository.full_name, registered: true }, async () => {
    const fromList = !!(history.state && history.state.projectListOrigin);
    if (current === target) { current = null; location.hash = target.globalSettings || fromList ? '#/settings/projects' : '#/projects'; }
  }), 'quiet destructive');
  actions.append(remove);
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
