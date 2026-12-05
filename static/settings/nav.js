// Global settings (super administrators only), laid out like a project page: 8 consolidated pages across 3 groups on
// the left, one page (with in-page subtabs where appropriate) on the right, each with its own address so reloads and
// legacy links stay compatible. Non-super-admin storage lives under Personal Settings (#/storage).
titles.settings = '全局设置';
titles.storage = '存储';
// waiting_token with a saved token means this deployment has no tunnel status endpoint to read.
const tunnelStates = { waiting_token: '读不到状态', not_running: 'tunnel 服务未运行', connecting: '正在连接', connected: '已连接' };
// #1555 Slice 4: Global Settings is 100% super-admin-only and consolidated into 8 pages across 3 groups.
// Completed onboarding moves out of the sidebar to the 「重新运行初始化向导」 action on 公网与外部接入 while keeping
// #/settings/onboarding[/0..6] directly routable.
const settingsGroups = [
  ['connectivity', '接入与连接', [
    ['access', '公网与外部接入'],
    ['github', 'GitHub 连接'],
    ['feishu', '飞书连接'],
  ]],
  ['compute', '模型与算力', [
    ['models', '模型与管理助手'],
    ['computers', '虚拟电脑与工具'],
    ['nodes', '计算节点与 SSH 主机'],
  ]],
  ['governance', '治理与运维', [
    ['projects', '项目与用户'],
    ['operations', '系统运维'],
  ]],
];
const settingsSections = settingsGroups.flatMap(([, , items]) => items);
const settingsGroupCaptions = {
  connectivity: 'settings.nav.group_connectivity',
  compute: 'settings.nav.group_compute',
  governance: 'settings.nav.group_governance',
};
const settingsSectionCaptions = {
  access: 'settings.nav.access',
  github: 'settings.nav.github',
  feishu: 'settings.nav.feishu',
  models: 'settings.nav.models',
  computers: 'settings.nav.computers',
  nodes: 'settings.nav.nodes',
  projects: 'settings.nav.projects',
  operations: 'settings.nav.operations',
};
const settingsCaption = (captions, key, caption) => (captions[key] ? t(captions[key]) : caption);
// #1039: a settings page carries its own h1 (全局设置, or 存储 on #/storage), so cards under it are h2.
const settingsCard = (title, level = 'h2') => card(title, level);
function settingsPageTitle() { return t('nav.settings'); }
// #1555 Slice 4: Global Settings is strictly super-admin-only; non-super-admins open personal storage at #/storage.
function storageInPersonalSettings() { return false; }
const visibleSettingsGroups = () => {
  if (typeof me === 'object' && me && me.role !== 'super_admin') return [];
  return settingsGroups.map(([group, title, items]) => [
    settingsCaption(settingsGroupCaptions, group, title),
    items.map(([key, caption]) => [key, settingsCaption(settingsSectionCaptions, key, caption)]),
  ]);
};
const visibleSettingsSections = () => visibleSettingsGroups().flatMap(([, items]) => items);

// In-page subtabs for the 5 composite Global Settings pages. GitHub connections (#/settings/github) merges bot
// accounts and installation archives into one unified Bot -> Organization -> Repository view without subtabs.
const settingsSubTabDefs = {
  models: {
    ariaLabel: () => '模型与管理助手分页',
    defaultTab: 'models',
    items: () => [
      ['models', '共享模型', '#/settings/models'],
      ['assistant', '管理助手', '#/settings/models?tab=assistant'],
      ['memory', '夜间记忆整理', '#/settings/models?tab=memory'],
    ],
  },
  computers: {
    ariaLabel: () => '虚拟电脑与工具分页',
    defaultTab: 'work',
    items: () => [
      ['work', '工作电脑', '#/settings/computers'],
      ['assistant', '助手电脑', '#/settings/computers?tab=assistant'],
      ['tools', 'Agent CLI 工具卷', '#/settings/computers?tab=tools'],
    ],
  },
  nodes: {
    ariaLabel: () => '计算节点与 SSH 主机分页',
    defaultTab: 'compute',
    items: () => [
      ['compute', '计算节点', '#/settings/nodes'],
      ['ssh', 'SSH 远程主机', '#/settings/nodes?tab=ssh'],
    ],
  },
  projects: {
    ariaLabel: () => '项目与用户分页',
    defaultTab: 'projects',
    items: () => [
      ['projects', '项目管理', '#/settings/projects'],
      ['users', '用户管理', '#/settings/projects?tab=users'],
    ],
  },
  operations: {
    ariaLabel: () => '系统运维分页',
    defaultTab: 'storage',
    items: () => [
      ['storage', t('settings.nav.storage'), '#/settings/operations'],
      ['feedback', t('settings.nav.feedback'), '#/settings/operations?tab=feedback'],
    ],
  },
};

function settingsSubTabs(section, activeKey) {
  const def = Object.hasOwn(settingsSubTabDefs, section) ? settingsSubTabDefs[section] : null;
  if (!def) return null;
  const bar = element('nav', '', 'project-subtabs');
  bar.setAttribute('aria-label', def.ariaLabel());
  for (const [key, label, href] of def.items()) {
    const link = element('a', label, 'project-subtab');
    link.href = href;
    link.dataset.testid = `settings-tab-${section}-${key}`;
    if (key === activeKey) link.setAttribute('aria-current', 'page');
    bar.append(link);
  }
  return bar;
}

// Legacy global settings routes mapped cleanly to canonical consolidated addresses without 404 regressions.
const legacySettingsListRoutes = {
  external: '#/settings/access',
  general: '#/settings/access',
  accounts: '#/settings/github',
  installations: '#/settings/github',
  'management-assistant': '#/settings/models?tab=assistant',
  'service-roles': '#/settings/models?tab=assistant',
  'memory-consolidation': '#/settings/models?tab=memory',
  'work-computers': '#/settings/computers',
  'assistant-computers': '#/settings/computers?tab=assistant',
  'agent-tools': '#/settings/computers?tab=tools',
  'compute-nodes': '#/settings/nodes',
  'ssh-targets': '#/settings/nodes?tab=ssh',
  users: '#/settings/projects?tab=users',
  storage: '#/settings/operations',
  feedback: '#/settings/operations?tab=feedback',
};

function normalizeSettingsHash(hash = location.hash) {
  const raw = String(hash || '');
  if (!raw.startsWith('#/settings/')) return null;
  const [path, query = ''] = raw.split('?');
  const match = /^#\/settings\/([a-z-]+)(?:\/(.+))?$/.exec(path);
  if (!match) return null;
  const [, key, rest] = match;
  // Preserve detail addresses (#/settings/accounts/:id, #/settings/installations/:ref, #/settings/users/:id,
  // #/settings/feedback/:id), onboarding steps (#/settings/onboarding[/0..6]), feishu wizard subpaths, and projects paging.
  if (rest) return null;
  if (Object.hasOwn(legacySettingsListRoutes, key)) return legacySettingsListRoutes[key];
  if (key === 'github' && query) {
    const params = new URLSearchParams(query);
    if (params.has('tab')) {
      params.delete('tab');
      const remaining = params.toString();
      return `#/settings/github${remaining ? '?' + remaining : ''}`;
    }
  }
  if (Object.hasOwn(settingsSubTabDefs, key) && query) {
    const params = new URLSearchParams(query);
    if (params.get('tab') === settingsSubTabDefs[key].defaultTab) {
      params.delete('tab');
      const remaining = params.toString();
      return `#/settings/${key}${remaining ? '?' + remaining : ''}`;
    }
  }
  return null;
}

// Resolve a settings address to { section, subtab, id }. Works both for canonical addresses and for direct legacy hashes
// (including unit tests that call renderSettings() directly without route()). Unknown / prototype names fall back to the
// first settings category (access). Malformed percent-encoded ids read as null so the list still renders (#736).
function settingsRoute(rawHash = location.hash) {
  const raw = String(rawHash || '');
  const [path, query = ''] = raw.split('?');
  const params = new URLSearchParams(query);
  const requestedTab = params.get('tab') || '';
  const resolveTab = (section, fallback) => {
    const def = settingsSubTabDefs[section];
    if (!def) return null;
    const valid = def.items().map(([k]) => k);
    if (requestedTab && valid.includes(requestedTab)) return requestedTab;
    if (fallback && valid.includes(fallback)) return fallback;
    return def.defaultTab;
  };
  if (/^#\/settings\/onboarding(?:\/|$)/.test(path)) return { section: 'onboarding', subtab: null, id: null };
  if (/^#\/settings\/feishu(?:\/|$)/.test(path)) return { section: 'feishu', subtab: null, id: null };
  const match = /^#\/settings\/([a-z-]+)(?:\/(.+))?$/.exec(path);
  const key = match?.[1] || '';
  const id = match?.[2] ? safeDecode(match[2]) : null;
  if (key === 'external' || key === 'general' || key === 'access') return { section: 'access', subtab: null, id: null };
  if (key === 'accounts') return { section: 'github', subtab: id ? 'accounts' : null, id };
  if (key === 'installations') return { section: 'github', subtab: id ? 'installations' : null, id };
  if (key === 'github') return { section: 'github', subtab: null, id: null };
  if (key === 'management-assistant' || key === 'service-roles') return { section: 'models', subtab: 'assistant', id: null };
  if (key === 'memory-consolidation') return { section: 'models', subtab: 'memory', id: null };
  if (key === 'models') return { section: 'models', subtab: resolveTab('models'), id: null };
  if (key === 'work-computers') return { section: 'computers', subtab: 'work', id: null };
  if (key === 'assistant-computers') return { section: 'computers', subtab: 'assistant', id: null };
  if (key === 'agent-tools') return { section: 'computers', subtab: 'tools', id: null };
  if (key === 'computers') return { section: 'computers', subtab: resolveTab('computers'), id: null };
  if (key === 'compute-nodes') return { section: 'nodes', subtab: 'compute', id: null };
  if (key === 'ssh-targets') return { section: 'nodes', subtab: 'ssh', id: null };
  if (key === 'nodes') return { section: 'nodes', subtab: resolveTab('nodes'), id: null };
  if (key === 'users') return { section: 'projects', subtab: 'users', id };
  if (key === 'projects') return { section: 'projects', subtab: resolveTab('projects'), id };
  if (key === 'storage') return { section: 'operations', subtab: 'storage', id: null };
  if (key === 'feedback') return { section: 'operations', subtab: 'feedback', id };
  if (key === 'operations') return { section: 'operations', subtab: resolveTab('operations'), id: null };
  const first = settingsSections[0][0];
  return { section: first, subtab: resolveTab(first), id: null };
}

function settingsErrorCaption(address) {
  if (address.section === 'projects' && address.subtab === 'projects') return '项目管理';
  if (address.section === 'projects' && address.subtab === 'users') return '用户';
  if (address.section === 'operations' && address.subtab === 'storage') return '存储';
  if (address.section === 'operations' && address.subtab === 'feedback') return '意见箱';
  if (address.section === 'models' && address.subtab === 'models') return '模型';
  if (address.section === 'models' && address.subtab === 'assistant') return '管理助手';
  if (address.section === 'models' && address.subtab === 'memory') return '夜间记忆整理';
  if (address.section === 'onboarding') return '系统初始化';
  const def = Object.hasOwn(settingsSubTabDefs, address.section) ? settingsSubTabDefs[address.section] : null;
  if (def && address.subtab) {
    const match = def.items().find(([k]) => k === address.subtab);
    if (match) return match[1];
  }
  return visibleSettingsSections().find(([key]) => key === address.section)?.[1] ?? '设置';
}

// What the cards draw from; the model cards are redrawn together because deleting the default model clears it.
let settingsView = null;
