function projectAccountCard() {
  const target = current, { repository, account, installed } = target, id = String(target.id);
  const host = card('处理账号');
  host.dataset.testid = 'project-account-card';
  if (!isSuperAdminUser() && !target.canConfigure) {
    host.append(consoleState('需要项目配置权限', '仅本项目管理员或超级管理员可查看并无损切换处理账号。'));
    return host;
  }
  const candidates = Array.isArray(target.availableAccounts) && target.availableAccounts.length
    ? target.availableAccounts
    : (Array.isArray(installed?.available_accounts) ? installed.available_accounts : []);
  const currentCandidate = candidates.find(c => c.account_id === repository.account_id) || null;
  const currentName = account?.name || currentCandidate?.account_name || installed?.account_name || repository.account_id;
  const currentType = account?.type || currentCandidate?.account_type || '';
  const currentAppId = account?.app_id || currentCandidate?.app_id || null;
  const currentSlug = account?.app_slug || currentCandidate?.app_slug || null;
  const currentScopeOwnerId = account?.scope_owner_id ?? currentCandidate?.scope_owner_id ?? null;
  const currentScopeOwnerLogin = account?.scope_owner_login ?? currentCandidate?.scope_owner_login ?? null;
  const currentScopeText = currentScopeOwnerId ? `组织专属：${currentScopeOwnerLogin || currentScopeOwnerId}` : '平台共享';
  const currentLabel = currentType === 'github_app'
    ? `${currentName}（GitHub App${currentAppId ? ` · App ID ${currentAppId}` : ''} · ${currentScopeText}）`
    : currentType === 'bot_account'
      ? `${currentName}（用户 Token · ${currentScopeText}）`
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
      ['账号归属', currentScopeText],
      ['安装状态', installSummary],
      ['自适应 @ 提及', mentionHint],
    ]),
    note('切换处理账号会无损保留全部历史任务、策略、角色、技能、密钥、项目笔记、公开看板与虚拟电脑，仅更新项目绑定的 GitHub 账号；仅允许切换到「平台共享」或「本组织专属」的已安装就绪账号，且运行中的任务须先结束或停止。'),
  );

  const others = candidates.filter(c => c.account_id !== repository.account_id);
  const readyOthers = others.filter(c => c.ready);
  const feedback = element('p', '', 'view-error');
  feedback.setAttribute('role', 'alert');

  if (!others.length) {
    const guide = element('div', '', 'account-switch-guide');
    guide.dataset.testid = 'project-account-switch-guide';
    const isSuper = isSuperAdminUser();
    guide.append(
      note(isSuper
        ? '当前没有其他覆盖此仓库的已安装账号。请先在「全局设置 → 机器人账号」添加新的 GitHub App、在 GitHub 将其安装到此仓库并同步安装列表，之后即可在此无损切换。'
        : '当前没有其他覆盖此仓库的已安装账号。若所属组织已受信任，可在「个人设置 → 组织 GitHub App」创建并安装本组织专属 GitHub App、同步安装列表后再来此无损切换。'),
    );
    const linkWrap = element('div', '', 'actions');
    const goAccounts = element('a', isSuper ? '前往机器人账号设置' : '前往组织 GitHub App', 'button-link btn-secondary');
    goAccounts.href = isSuper ? '#/settings/github' : '#/identity/github-apps';
    linkWrap.append(goAccounts);
    guide.append(linkWrap);
    host.append(guide);
    return host;
  }

  const controls = element('div', '', 'account-switch-controls');
  const select = document.createElement('select');
  select.name = 'target_account_id';
  select.setAttribute('aria-label', '目标处理账号');
  select.dataset.testid = 'project-account-switch-select';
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
  switchBtn.dataset.testid = 'project-account-switch-submit';
  switchBtn.disabled = !readyOthers.length;

  controls.append(field('切换到目标账号', select));
  const actions = element('div', '', 'actions');
  actions.append(switchBtn);
  if (!readyOthers.length) {
    const isSuper = isSuperAdminUser();
    const goAccounts = element('a', isSuper ? '查看机器人账号与安装' : '查看组织 GitHub App', 'button-link quiet');
    goAccounts.href = isSuper ? '#/settings/github' : '#/identity/github-apps';
    actions.append(goAccounts);
    controls.append(note('覆盖此仓库的其他账号当前均未就绪（缺少凭据或安装已暂停/待同步），请先修复后再切换。'));
  }
  host.append(controls, actions, feedback);
  return host;
}

function membersSection() {
  const target = current, id = String(target.id);
  const rawTab = projectQueryParams().get('tab') || '';
  const activeTab = ['account', 'board', 'external'].includes(rawTab) ? rawTab : 'members';
  const tabs = projectSubTabs('成员与集成页签', [
    { key: 'members', label: '成员', href: `#/projects/${id}/members`, testId: 'members-tab-members' },
    { key: 'account', label: '处理账号', href: `#/projects/${id}/members?tab=account`, testId: 'members-tab-account' },
    { key: 'board', label: '公开看板', href: `#/projects/${id}/members?tab=board`, testId: 'members-tab-board' },
    { key: 'external', label: '外部执行', href: `#/projects/${id}/members?tab=external`, testId: 'members-tab-external' },
  ], activeTab);
  if (activeTab === 'account') return [tabs, projectAccountCard()];
  if (activeTab === 'board') return [tabs, ...projectBoardSection({ showVisibilityToggle: false })];
  if (activeTab === 'external') return [tabs, ...externalSection()];

  const address = location.hash;
  const section = card('项目成员与授权来源');
  const wrap = element('div', '', 'members-layout members-layout-single');
  wrap.append(section);
  const live = () => current === target && location.hash === address && wrap.isConnected;
  let readVersion = 0;
  const load = async () => {
    const request = ++readVersion, isCurrent = () => live() && request === readVersion;
    let data;
    try { data = await api(`/api/repositories/${id}/members`); }
    catch (err) {
      if (isCurrent()) section.replaceChildren(element('h3', '项目成员与授权来源'), consoleState('成员权限读取失败',
        err.status === 403 ? '需要本项目配置权限才能查看或授权项目成员。' : readErrorText(err),
        { tone: 'error', retry: load }));
      return;
    }
    if (!isCurrent()) return;
    section.replaceChildren(element('h3', '项目成员与授权来源'), note(`本次读取：${timestamp(data.read_at)}。`));
    const list = element('div', '', 'project-member-list');
    for (const grant of data.grants) {
      const row = element('article', '', 'project-member'), inherited = grant.scope === 'tenant', github = grant.source === 'github_derived', delegated = grant.policy === 'project_delegation';
      row.append(element('h4', grant.principal_name), badge(({ active: '有效', revoked: '已撤销', inactive: '账号已停用', pending_verification: '待验证', quarantined: '归属待处理', suspended: '授权人已失去该权限' })[grant.state] || grant.state, grant.state === 'active' ? 'success' : 'warning'),
        facts([['角色', ({ project_admin: '项目管理员', org_admin: '组织管理员', project_member: '项目成员', project_reader: '项目读者', delegated: '受委派成员', service: '项目服务身份' })[grant.role] || grant.role],
          ['生效范围', inherited ? '整个组织，包含本项目' : '仅本项目'],
          ['授权来源', github ? ({ project_member: '来自 GitHub：Write／Maintain 协作者', project_reader: '来自 GitHub：Triage／Read 协作者' })[grant.role] || '来自 GitHub（继承）'
            : inherited ? '来自组织授权（继承）' : delegated ? `项目管理员 ${grant.grantor_name || ''} 授予` : '本项目手动分配'],
          ['最近核验', grant.verified_at ? timestamp(grant.verified_at) : '未提供核验时间'], ['到期时间', grant.expires_at == null ? '未设置到期时间' : timestamp(grant.expires_at)]]));
      const capabilities = element('details', '', 'fold'); capabilities.append(element('summary', '查看授权能力'), note(grant.capabilities.join('、') || '当前无有效能力')); row.append(capabilities);
      row.append(note(github ? '由当前 GitHub 身份和安装范围核验；请在 GitHub 修改后重新验证。' : inherited ? '继承自组织授权，移除项目单独授权不会移除继承权限。' : grant.policy === 'legacy' ? '由单独的项目分配维护。'
        : delegated ? '在授予人保持相应权限期间有效。' : '单独指定的项目授权独立保存。'));
      if (grant.can_revoke) row.append(button('撤销这条授权', async () => {
        if (!await askConfirm({ title: `撤销 ${grant.principal_name} 在本项目的这条授权？`, body: ['只撤销这一条；来自 GitHub 和其他来源的权限不受影响。'], action: '撤销', danger: true })) return;
        try { await api('/api/identity/grants/' + encodeURIComponent(grant.id), 'DELETE', {}); } catch (err) { if (live()) delegateMessage.textContent = '撤销失败：' + readErrorText(err); return; }
        if (live()) await load();
      }, 'btn-text destructive'));
      list.append(row);
    }
    if (!data.grants.length) list.append(consoleState('没有本项目授权记录', '需要其他成员访问时，可由本项目管理员在下方授权。'));
    section.append(button('刷新成员权限', load, 'btn-text'), list);
    if (data.can_delegate) section.append(delegateForm(data));
  };
  // #847: a project administrator grants and revokes, in this project only, what they hold here themselves.
  const delegateMessage = element('p', '', 'view-error'); delegateMessage.setAttribute('role', 'alert');
  const presets = [['只读：提问和查看任务', ['tasks.read']], ['成员：提问、创建任务、管理自己发起的任务', ['tasks.read', 'tasks.write', 'tasks.manage_own']]];
  const delegateForm = data => {
    const form = element('div', '', 'actions member-add'), login = document.createElement('input'), level = document.createElement('select');
    login.type = 'text'; login.placeholder = 'GitHub 用户名'; login.setAttribute('aria-label', '被授权人的 GitHub 用户名');
    level.setAttribute('aria-label', '授权级别');
    const levels = [...presets, ['项目管理员：本项目的全部能力，也能再授权', data.delegable_capabilities]]
      .filter(([, capabilities]) => capabilities.length && capabilities.every(capability => data.delegable_capabilities.includes(capability)));
    levels.forEach(([label], index) => level.add(new Option(label, String(index))));
    const submit = button('授权', async () => {
      const name = login.value.trim(); if (!name || !live()) return;
      submit.disabled = true; delegateMessage.textContent = '';
      try { await api('/api/identity/grants', 'POST', { github_login: name, tenant_id: data.tenant_id, project_id: id, capabilities: levels[Number(level.value)][1] }); login.value = ''; if (live()) await load(); }
      catch (err) { if (live()) delegateMessage.textContent = (err.status === 404 ? '没有找到用这个 GitHub 用户名登录过本平台的账号。' : '授权失败：') + (err.status === 404 ? '' : readErrorText(err)); }
      finally { submit.disabled = false; }
    });
    form.append(login, level, submit);
    const wrap = element('div', '', 'member-delegate');
    wrap.append(element('h4', '授权成员'), note('按 GitHub 用户名给本项目的成员授权（对方须先用 GitHub 登录过本平台）；仅可授出你在本项目拥有的权限。'), form, delegateMessage);
    return wrap;
  };
  section.append(consoleState('正在读取项目授权', '按本项目范围核对有效授权和历史来源。', { tone: 'loading' }));
  void load();
  return [tabs, wrap];
}

// Super-admin-only legacy single-repository assignment card, mounted exclusively on #/projects/:id/admin (#1555).
async function renderLegacyProjectAdminAssignments(container, target, isCurrent, onChanged = null) {
  const id = String(target.id);
  try {
    const [{ users }, { assignments, organization_assignments: organizations, organizations: installed }] = await Promise.all([
      api('/api/users'),
      api('/api/project-admin-assignments'),
    ]);
    if (!isCurrent()) return;
    const list = element('ul', '', 'history'), add = element('div', '', 'actions member-add'), message = element('p', '', 'view-error');
    message.setAttribute('role', 'alert');
    container.replaceChildren(
      element('h3', '项目管理员分配'),
      note('管理本地项目管理员账号对本项目的单独分配；来自 GitHub 和整个组织的授权保持各自来源。'),
      list,
      add,
      message,
    );
    const assigned = user => assignments.filter(a => a.user_id === user.id).map(a => a.repository_id);
    const wholeOrganization = user => organizations.some(o => o.user_id === user.id && o.owner_id === target.repository.owner_id);
    const grantable = new Set([...installed.flatMap(o => o.repositories.map(r => r.id)), ...repositories.map(r => r.id)]);
    let pending = false;
    const update = async (user, ids) => {
      if (pending || !isCurrent()) return;
      pending = true;
      container.querySelectorAll('button,select').forEach(control => control.disabled = true);
      message.textContent = '';
      try {
        await api('/api/project-admin-assignments', 'PUT', { user_id: user.id, repository_ids: ids.filter(rid => grantable.has(rid)) });
        if (!isCurrent()) return;
        if (onChanged) await onChanged();
        else await renderLegacyProjectAdminAssignments(container, target, isCurrent);
      } catch (err) {
        if (isCurrent()) message.textContent = '项目分配保存失败：' + readErrorText(err);
      } finally {
        pending = false;
        if (isCurrent()) container.querySelectorAll('button,select').forEach(control => control.disabled = false);
      }
    };
    for (const user of users.filter(u => u.role === 'project_admin' && (assigned(u).includes(id) || wholeOrganization(u)))) {
      const li = element('li', '');
      li.append(element('span', user.username + (user.active ? '' : '（已停用）')));
      if (wholeOrganization(user)) li.append(element('span', '整个组织授权，在「用户」页修改', 'muted'));
      if (assigned(user).includes(id)) {
        li.append(button('移除', async () => {
          if (await askConfirm({
            title: `移除 ${user.username} 的项目分配？`,
            body: ['只移除此项目的单独分配；来自组织和 GitHub 的权限，以及其他手动分配，仍按各自条件生效。'],
            action: '移除分配',
            danger: true,
          })) await update(user, assigned(user).filter(value => value !== id));
        }));
      }
      list.append(li);
    }
    if (!list.childElementCount) list.append(element('li', '还没有单独分配的项目管理员。', 'muted'));
    const candidates = users.filter(u => u.role === 'project_admin' && u.active && !assigned(u).includes(id) && !wholeOrganization(u));
    const select = document.createElement('select');
    select.setAttribute('aria-label', '添加项目管理员');
    select.add(new Option(candidates.length ? '选择项目管理员' : '没有可添加的项目管理员（在“用户”页创建）', ''));
    candidates.forEach(u => select.add(new Option(u.username, u.id)));
    add.append(select, button('添加', () => { const user = candidates.find(u => u.id === select.value); if (user) return update(user, [...assigned(user), id]); }));
  } catch (err) {
    if (isCurrent()) {
      container.replaceChildren(
        element('h3', '项目管理员分配'),
        consoleState('项目分配读取失败', readErrorText(err), {
          tone: 'error',
          retry: () => renderLegacyProjectAdminAssignments(container, target, isCurrent, onChanged),
        }),
      );
    }
  }
}

