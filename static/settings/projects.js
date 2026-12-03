let projectActionsMenuBound = false;
function globalProjectActions(row, actions) {
  const menu = element('div', '', 'project-actions-menu'), panel = element('div', '', 'project-actions-panel');
  const setOpen = open => {
    menu.classList.toggle('open', open); panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  };
  const toggle = button('操作', () => setOpen(!menu.classList.contains('open')), 'quiet project-actions-toggle');
  toggle.setAttribute('aria-label', row.full_name + ' 操作'); toggle.setAttribute('aria-expanded', 'false');
  panel.hidden = true; panel.append(actions); menu.append(toggle, panel);
  menu.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault(); setOpen(false); toggle.focus();
  });
  if (!projectActionsMenuBound) {
    projectActionsMenuBound = true;
    document.addEventListener('click', event => {
      for (const open of document.querySelectorAll('.project-actions-menu.open') ) if (!open.contains(event.target)) {
        open.classList.remove('open'); open.querySelector('.project-actions-panel').hidden = true;
        open.querySelector('.project-actions-toggle').setAttribute('aria-expanded', 'false');
      }
    });
  }
  return menu;
}
function globalProjectRow(row, hidden) {
  const item = element('article', '', 'row project-list-row global-project-row');
  item.setAttribute('role', 'listitem'); item.dataset.key = row.id; item.dataset.repositoryId = row.id;
  const content = element('div', '', 'row-content project-cell'); content.dataset.label = 'project'; content.dataset.colLabel = projectColumnText('project'); content.setAttribute('aria-labelledby', projectColumnId('project'));
  const heading = element('strong', row.full_name, 'row-title'); heading.title = row.full_name; content.append(heading);
  if (hidden) {
    item.append(content, projectCell('actions', button('恢复', () => restoreInstalled(row, () => route()).catch(error), 'quiet')));
    return item;
  }
  if (row.registered) content.append(consoleLink('#/projects/' + row.id + '/basic', '项目设置', '策略、模型、角色和成员'));
  const detail = element('p', installedDetail(row)); detail.title = detail.textContent; content.append(detail);
  const cells = projectRowCells(row, null, true), board = cells.find(cell => cell.dataset.label === 'board'), permission = cells.find(cell => cell.dataset.label === 'access');
  permission.replaceChildren(permissionCell(row));
  board.replaceChildren(boardChip(row), projectListControls(row, { showStatus: false, showTasks: false }));
  const actions = installedActions(row, () => route(), { includeSettings: false });
  item.append(content, ...cells, projectCell('actions', row.registered ? globalProjectActions(row, actions) : actions));
  return item;
}
async function globalProjectSettings(request, id) {
  const selection = settingsCard('项目管理');
  selection.append(note('按统一列查看项目状态并进入管理操作。仅超级管理员可配置；项目管理员请使用项目内的「设置」。'));
  const listing = /^(list|hidden)\.(\d+)$/.exec(id || ''), hidden = listing?.[1] === 'hidden';
  const pageSize = 50, initialOffset = Number(listing?.[2] || 0);
  let query = hidden ? '' : new URLSearchParams(location.hash.split('?')[1]).get('q')?.trim() || '';
  const queryString = value => value ? new URLSearchParams({ q: value }).toString() : '';
  const address = (offset, value) => '#/settings/projects/' + (hidden ? 'hidden.' : 'list.') + offset + (value ? '?' + queryString(value) : '');
  // Read one extra row to distinguish a full final page from a page with a successor.
  const load = (offset, value, signal) => api('/api/installations' + (hidden ? '/hidden' : '')
    + '?offset=' + offset + '&limit=' + (pageSize + 1) + (value ? '&' + queryString(value) : ''), 'GET', undefined, { signal });
  const { repositories: initialRows } = await load(initialOffset, query);
  const tools = element('div', '', 'actions');
  tools.append(button('同步安装列表', async event => {
    const control = event.currentTarget, owner = me; control.disabled = true;
    try { const result = await api('/api/installations/sync', 'POST', {}); if (me !== owner) return;
      forgetConsoleGaps(); syncConsoleShell(); if (request !== renderVersion) return; const conclusion = installationSyncNotice(result); notice('message', conclusion.text, conclusion.tone); await route();
    } catch (err) { if (request === renderVersion) notice('message', readErrorText(err), '', 'alert'); } finally { control.disabled = false; }
  }), consoleLink('#/settings/projects/' + (hidden ? 'list.0' : 'hidden.0'), hidden ? '返回项目管理' : '管理已隐藏仓库'));
  selection.append(tools);
  const status = note(''), results = element('div');
  status.setAttribute('role', 'status');
  // Deployments without an integration checker keep the table's default gate badge.
  const integrations = hidden ? null : api('/api/integrations').then(result => result.integrations || [], err => err.status === 404 ? [] : null);
  const renderResults = (rows, offset, value) => {
    const installed = rows.slice(0, pageSize);
    status.textContent = `${hidden ? '已隐藏仓库' : value ? '搜索结果' : '项目'} · 第 ${offset / pageSize + 1} 页 · 本页 ${installed.length} 个`;
    if (installed.length) {
      const table = element('div', '', 'global-project-table' + (hidden ? ' is-hidden' : ''));
      table.setAttribute('role', 'list'); table.setAttribute('aria-label', hidden ? '已隐藏仓库' : '全局项目列表');
      table.append(projectTableHead(hidden ? ['project', 'actions'] : projectColumnLabels));
      const pending = [], pendingLines = [];
      for (const row of installed) {
        const line = globalProjectRow(row, hidden);
        if (!hidden && row.installed && !row.registered) { pending.push(row); pendingLines.push(line); }
        else table.append(line);
      }
      if (pending.length) table.append(...groupProjectRows(pending, pendingLines, {
        folding: value ? new Map() : ownerFoldState('global-projects'), headingTag: 'h3'
      }));
      results.replaceChildren(table);
      void integrations?.then(items => updateIntegrationChips(items ?? installed.map(row => ({ repository_id: row.id, gate_state: 'unknown' })), table));
    } else results.replaceChildren(value
      ? consoleState(offset ? '本页没有匹配的仓库' : '没有匹配的仓库', offset ? '可返回上一页或更换关键词。' : '请试试其他组织名、仓库名或仓库全名，或清空搜索。')
      : consoleState(hidden ? '没有已隐藏的仓库' : '还没有项目', hidden ? '当前没有从项目列表隐藏的仓库。' : '安装 GitHub App 后，仓库会出现在这里。'));
    const paging = element('nav', '', 'actions'); paging.setAttribute('aria-label', '全局项目分页');
    if (offset) paging.append(consoleLink(address(Math.max(0, offset - pageSize), value), '上一页'));
    if (rows.length > pageSize) paging.append(consoleLink(address(offset + pageSize, value), '下一页'));
    if (paging.childElementCount) results.append(paging);
  };
  if (!hidden) {
    const search = document.createElement('input');
    search.type = 'search'; search.value = query; search.autocomplete = 'off'; search.placeholder = '组织名、仓库名或 owner/repo';
    const label = field('搜索仓库', search); label.classList.add('global-project-search');
    selection.append(label);
    let timer, activeSearch;
    const runSearch = async value => {
      if (request !== renderVersion) return;
      const controller = new AbortController();
      activeSearch = controller;
      const current = () => request === renderVersion && !controller.signal.aborted;
      try {
        const { repositories } = await load(0, value, controller.signal);
        if (current()) renderResults(repositories, 0, value);
      } catch (err) {
        if (!current()) return;
        status.textContent = '';
        results.replaceChildren(consoleState('仓库列表读取失败', readErrorText(err), { tone: 'error', retry: () => runSearch(value) }));
      }
    };
    search.addEventListener('input', () => {
      const value = search.value.trim();
      if (value === query) return;
      query = value;
      history.replaceState(history.state, '', address(0, value));
      clearTimeout(timer); activeSearch?.abort();
      status.textContent = value ? '正在搜索仓库…' : '正在读取仓库…';
      results.replaceChildren();
      timer = setTimeout(() => { void runSearch(value); }, 200);
    });
  }
  selection.append(status, results);
  renderResults(initialRows, initialOffset, query);
  return hidden ? [selection] : [selection, await trustedOrganizations(request)];
}
// #848: GitHub owners (organizations or personal accounts) whose repository administrators start their own repositories.
async function trustedOrganizations(request) {
  const box = settingsCard('受信任的组织');
  box.append(note('受信任组织的仓库管理员可以在项目列表里自己启动仓库：模型和能力上限用下面的默认值，资源用全局默认值，机器配置仍只由超级管理员修改。撤销信任只影响以后的启动，已启动的项目照常运行。'));
  // A failed read stays inside this card: the project list above keeps working.
  let organizations, candidates, models;
  try { [{ organizations, candidates }, { models }] = await Promise.all([api('/api/trusted-organizations'), api('/api/models')]); }
  catch (err) { box.append(consoleState('受信任的组织读取失败', readErrorText(err), { tone: 'error', retry: () => route() })); return box; }
  if (request !== renderVersion) return box;
  const message = element('p', '', 'view-error'); message.setAttribute('role', 'alert');
  const shared = models.filter(model => model.repository_id === null);
  const defaults = (owner, value) => {
    const model = document.createElement('select'); model.setAttribute('aria-label', `${owner} 的默认模型`);
    model.add(new Option('不设默认模型（项目会等待模型配置）', '')); shared.forEach(m => model.add(new Option(modelChoiceName(m), m.id))); model.value = value?.model?.id || '';
    // #850: projects started under the organization get this capability ceiling.
    const ceiling = document.createElement('select'); ceiling.setAttribute('aria-label', `${owner} 的默认能力上限`);
    projectCeilingOptions.forEach(([level, title]) => ceiling.add(new Option(title, level))); ceiling.value = value?.capability_ceiling || 'comment';
    return { model, ceiling, controls: [field('默认模型', model), field('默认能力上限', ceiling)] };
  };
  const save = async (owner, form) => {
    message.textContent = '';
    try { await api('/api/trusted-organizations/' + owner, 'PUT', { model_id: form.model.value || null, capability_ceiling: form.ceiling.value }); await route(); }
    catch (err) { if (request === renderVersion) message.textContent = readErrorText(err); }
  };
  for (const organization of organizations) {
    const item = element('article', '', 'channel-binding trusted-organization'), form = defaults(organization.owner_login, organization);
    item.dataset.key = organization.owner_id;
    const actions = element('div', '', 'actions');
    actions.append(button('保存默认值', () => save(organization.owner_id, form)),
      button('撤销信任', async () => {
        if (!await askConfirm({ title: `撤销对 ${organization.owner_login} 的信任？`, body: ['之后它的仓库管理员不能再自己启动仓库；已启动的项目照常运行。'], action: '撤销信任', danger: true })) return;
        try { await api('/api/trusted-organizations/' + organization.owner_id, 'DELETE', {}); await route(); }
        catch (err) { if (request === renderVersion) message.textContent = readErrorText(err); }
      }, 'quiet destructive'));
    item.append(element('strong', organization.owner_login), note(`由 ${organization.trusted_by || '超级管理员'} 于 ${timestamp(Date.parse(organization.trusted_at))} 信任`), ...form.controls, actions);
    box.append(item);
  }
  if (!organizations.length) box.append(note('还没有受信任的组织；启动某个组织的第一个仓库时也可以勾选信任它。'));
  if (candidates.length) {
    const owner = document.createElement('select'); owner.setAttribute('aria-label', '要信任的组织');
    candidates.forEach(candidate => owner.add(new Option(`${candidate.owner_login}（${candidate.repositories} 个已安装仓库）`, candidate.owner_id)));
    const form = defaults('新组织'), add = element('div', '', 'trusted-organization-add');
    const actions = element('div', '', 'actions'); actions.append(button('信任', () => save(owner.value, form)));
    add.append(element('h3', '信任一个组织', 'card-sub'), field('组织', owner), ...form.controls, actions);
    box.append(add);
  }
  box.append(message);
  return box;
}
