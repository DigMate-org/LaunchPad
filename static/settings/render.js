async function renderSettings(request) {
  // #1555 Slice 4: Global Settings is strictly super-admin-only. Never render or issue global reads for other roles.
  if (typeof me === 'object' && me && me.role !== 'super_admin') {
    $('settings-panel')?.replaceChildren();
    return;
  }
  // Named apart from the page's own route(): the error card's 重新加载 asks the page to redraw this address.
  const address = settingsRoute(), section = address.section, activeNav = section === 'onboarding' ? 'access' : section;
  const nav = element('nav', '', 'project-nav'), content = element('div', '', 'project-content'), body = element('div', '', 'project-body settings-body');
  nav.setAttribute('aria-label', '全局设置类别');
  const groups = visibleSettingsGroups();
  for (const [groupTitle, items] of groups) {
    if (groups.length > 1) nav.append(element('p', groupTitle, 'console-nav-label'));
    for (const [key, caption] of items) {
      const item = element('a', caption); item.href = '#/settings/' + key;
      if (key === activeNav) item.setAttribute('aria-current', 'page');
      nav.append(item);
    }
  }
  const isProjectsList = section === 'projects' && (!address.id || /^(list|hidden)\.\d+$/.test(address.id));
  const showSubtabs = Object.hasOwn(settingsSubTabDefs, section) && (!address.id || isProjectsList);
  const subtabs = showSubtabs ? settingsSubTabs(section, address.subtab) : null;
  // The categories are drawn at once; the chosen category's cards follow when their data arrives.
  $('count').textContent = '';
  content.append(...(subtabs ? [subtabs] : []), element('p', '正在加载…', 'muted'));
  body.append(nav, content);
  $('settings-panel').replaceChildren(body);
  if (typeof syncConsoleShell === 'function') syncConsoleShell();
  if (typeof refreshFeedbackNavBadge === 'function' && !(section === 'operations' && address.subtab === 'feedback')) {
    void refreshFeedbackNavBadge(request);
  }
  // The hash may only choose among declared sections: never reach the prototype chain.
  const handler = Object.hasOwn(settingsCards, section) ? settingsCards[section] : settingsCards.access;
  if (typeof handler !== 'function') return;
  let cards;
  try { cards = await handler(request, address.id, address.subtab); }
  catch (err) {
    // #976: a refused read stops on the shared error card with retry instead of leaving 正在加载… forever.
    if (request !== renderVersion) return;
    const caption = settingsErrorCaption(address);
    $('count').textContent = '读取失败';
    content.replaceChildren(...(subtabs ? [subtabs] : []), consoleState(caption + '读取失败', readErrorText(err) + '。这不是空结果，当前无法判断这里是否有数据。', { tone: 'error', retry: () => route() }));
    return;
  }
  if (request !== renderVersion) return;
  content.replaceChildren(...(subtabs ? [subtabs] : []), ...cards);
}

// #1555 Slice 4: Personal Settings -> Storage (#/storage) for every role. Renders project-level storage into
// #storage-panel without mounting #settings-panel, Global Settings navigation, or platform-operations-only cards.
async function renderPersonalStorage(request) {
  const panel = $('storage-panel');
  if (!panel) return;
  const content = element('div', '', 'project-content'), body = element('div', '', 'project-body settings-body');
  $('count').textContent = '';
  content.append(element('p', '正在加载…', 'muted'));
  body.append(content);
  panel.replaceChildren(body);
  if (typeof syncConsoleShell === 'function') syncConsoleShell();
  let cards;
  try { cards = await settingsCards.storage(request, null, null, { personal: true }); }
  catch (err) {
    if (request !== renderVersion) return;
    $('count').textContent = '读取失败';
    content.replaceChildren(consoleState('存储读取失败', readErrorText(err) + '。这不是空结果，当前无法判断这里是否有数据。', { tone: 'error', retry: () => route() }));
    return;
  }
  if (request !== renderVersion) return;
  content.replaceChildren(...cards);
}

// #879: a save result is assertive only when it failed. The role and the sentence move together in one synchronous
// update: writing the text first leaves the new sentence under the old role for a rendering step (a reader can miss it),
// and setting the role in a later task has the same gap. No extra aria-live is set — role=alert and role=status already
// carry it, and a second declaration could contradict the role that was just written.
function announceSave(target, text, failed) {
  target.setAttribute('role', failed ? 'alert' : 'status');
  target.textContent = text;
}
