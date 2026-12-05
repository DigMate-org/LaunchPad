const accessOriginErrorHints = {
  board_origin_must_differ_from_console: '公开看板独立域名必须与控制台公网地址使用不同的主机名，才能实现浏览器跨 Origin 隔离。',
  public_https_origin_required: '请填写完整的公网 HTTPS 域名（如 https://boards.example.com），不能包含路径、查询参数或凭据。',
  public_address_required: '目标域名解析到私网或回环地址，已拒绝探测。',
  webhook_probe_failed: '探针校验未通过：请确认该域名已正确转发到当前 launchpad 实例的 8791 端口且不发生重定向。',
  public_webhook_unreachable: '无法连接到目标域名，请检查 DNS、TLS 证书与反向代理 / Tunnel 路由配置。',
};
function accessOriginError(err) {
  const code = err?.code || '';
  if (Object.hasOwn(accessOriginErrorHints, code)) return accessOriginErrorHints[code];
  return readErrorText(err);
}
function addressBody(view, redraw) {
  const saved = view.onboarding.public_address, origin = input('origin', saved?.origin || '', { type: 'url', placeholder: 'https://你的域名，不带路径' });
  return [saved ? facts([['已验证地址', saved.origin], ['检查时间', timestamp(saved.checked_at)]]) : note('还没有验证过的公网地址。'),
    note('Bot 唯一公网入口（业务端口 8791），用于 GitHub Webhook 与控制台登录。改地址后需在「GitHub 连接」重新检查 App webhook，并在 GitHub App 同步更新回调地址。'),
    actionForm([field('公网 HTTPS 地址', origin)], '检查并保存', async () => {
      if (!origin.value.trim()) throw new Error('先填写公网 HTTPS 地址');
      try {
        view.onboarding.public_address = (await api('/api/onboarding/address', 'POST', { origin: origin.value.trim() })).public_address;
      } catch (err) {
        throw new Error(accessOriginError(err));
      }
      redraw('已检查并保存 ' + view.onboarding.public_address.origin); view.boardOrigin?.redraw(); view.app?.redraw();
    })];
}
const boardOriginSources = { console: '控制台已验证地址', deployment: '部署环境变量（BOT_PUBLIC_BOARD_ORIGIN）', none: '未配置' };
function boardOriginBody(view, redraw) {
  const state = view.onboarding.public_board_origin || { origin: null, source: 'none', saved_origin: null, checked_at: null, deployment_origin: null };
  const origin = input('board_origin', state.saved_origin || state.origin || '', { type: 'url', placeholder: 'https://boards.你的域名，不带路径' });
  const clearBtn = button('清除独立域名', async () => {
    if (!await askConfirm({
      title: '清除公开看板独立域名？',
      body: [
        state.deployment_origin
          ? `清除控制台保存的独立域名后，将回退使用部署环境变量 BOT_PUBLIC_BOARD_ORIGIN（${state.deployment_origin}）。`
          : '清除后公开看板将停止对外提供服务与采集（不再支持复用控制台域名），需重新配置独立域名后才能使用。',
      ],
      action: '清除',
      danger: true,
    })) return;
    clearBtn.disabled = true;
    try {
      view.onboarding.public_board_origin = (await api('/api/onboarding/board-origin', 'DELETE', {})).public_board_origin;
      redraw('已清除控制台保存的公开看板独立域名');
    } catch (err) {
      clearBtn.disabled = false;
      error(err);
    }
  }, 'quiet destructive');
  const rows = [
    ['生效独立域名', state.origin || '未配置（公开看板未启用）'],
    ['配置来源', boardOriginSources[state.source] || state.source],
    ['检查时间', state.checked_at ? timestamp(state.checked_at) : null],
    ['环境变量默认值', state.source === 'console' && state.deployment_origin ? state.deployment_origin : null],
  ];
  return [
    facts(rows),
    note('必须配置独立的 HTTPS 看板域名才能使用公开看板（/dashboard/*、/boards/*）；主机名须与控制台域名不同并保留原始 Host 头转发至 8791，未配置时不提供公开看板服务。'),
    actionForm([field('公开看板独立 HTTPS 域名', origin)], '检查并保存', async () => {
      if (!origin.value.trim()) throw new Error('先填写公开看板独立 HTTPS 域名');
      try {
        view.onboarding.public_board_origin = (await api('/api/onboarding/board-origin', 'POST', { origin: origin.value.trim() })).public_board_origin;
      } catch (err) {
        throw new Error(accessOriginError(err));
      }
      redraw('已检查并保存公开看板独立域名 ' + view.onboarding.public_board_origin.origin);
    }, state.saved_origin ? [clearBtn] : []),
  ];
}
// The token is write-only: the page shows whether one is saved, never the token or the pasted command.
function tunnelBody(view, redraw) {
  const tunnel = view.onboarding.tunnel, configured = tunnel.token_configured;
  const credential = tunnelCredential(configured ? '已保存；粘贴新的 token 或命令来替换' : '粘贴 tunnel token 或 Cloudflare 完整命令');
  const revoke = button('撤销 token', async () => {
    if (!await askConfirm({ title: '撤销 Cloudflare Tunnel token？', body: ['删除保存的 token，tunnel 服务随之断开；经 tunnel 转发的 webhook 不再到达，直到重新保存 token。', '已验证的公网地址和 GitHub App 的 webhook 地址都不变。'], action: '撤销', danger: true })) return;
    revoke.disabled = true;
    try { view.onboarding.tunnel = (await api('/api/onboarding/tunnel', 'POST', { revoke: true })).tunnel; redraw('已撤销 tunnel token'); }
    catch (err) { revoke.disabled = false; error(err); }
  }, 'quiet destructive');
  const nodes = [facts([['Token', configured ? '已保存' : '未配置'], ['连接状态', configured ? tunnelStates[tunnel.state] || tunnel.state : null], ['Service URL', tunnel.origin]]),
    note('自建 HTTPS 反代时无需配置。可粘贴原始 token 或完整 cloudflared 命令（仅保存 token，不回显）；Service URL 须为 http://webhook:8791。')];
  if (!tunnel.available) nodes.push(note('这台部署没有配置 tunnel 服务，保存和撤销都会失败。'));
  nodes.push(actionForm([field('Tunnel token 或完整命令', credential)], '保存 token', async () => {
    if (!credential.value.trim()) throw new Error('先粘贴 tunnel token 或完整命令');
    view.onboarding.tunnel = (await api('/api/onboarding/tunnel', 'POST', { token: credential.value })).tunnel; redraw('已保存 tunnel token');
  }, configured ? [revoke] : []));
  return nodes;
}
// The GitHub login configuration as it is in force: the OAuth App, where GitHub returns the user, and what a change does.
// It is read-only here; the wizard's third step is the only place that writes it, so the two never disagree about a value.
const loginOriginSources = { public_address: '已验证的公网地址', deployment: '部署配置的入口（BOT_PUBLIC_ORIGIN）', local: '本机地址（只在本地测试时可用）' };
const loginConfigSources = { wizard: '控制台向导保存', deployment: '部署环境变量', empty: '未配置' };
function loginAccessCard(login) {
  const section = settingsCard('GitHub 登录（只读）');
  if (!login) { section.append(note('这个部署没有登录配置接口，读不到 GitHub 登录设置。')); return section; }
  const separate = login.application_type === 'oauth_app', configured = login.source !== 'empty';
  section.append(facts([['登录状态', login.enabled ? '已启用：用户可以用 GitHub 账号登录' : '未启用：只能用本地账号登录'],
    // Nothing saved means no App at all: naming one here would contradict「Client ID 未填写」on the next line.
    ['OAuth App', !configured ? '未配置' : separate ? '独立 OAuth App（只用于登录）' : '仍复用仓库 GitHub App（登录与仓库连接没有分开）'],
    ['Client ID', login.client_id || '未填写'],
    ['Client secret', login.secret_configured ? '已保存（接口不回读）' : '未保存'],
    ['登录 Callback URL', login.callback_url || '还没有可用的公网地址'],
    ['回调地址来源', loginOriginSources[login.origin_source] || login.origin_source],
    ['配置来源', loginConfigSources[login.source] || login.source]]));
  // A configuration saved under another address still has that callback registered at GitHub.
  if (login.previous_callback_url) section.append(note(`这个配置是在旧地址保存的：GitHub 目前仍把用户送回 ${login.previous_callback_url}。请在该 OAuth App 里把 Authorization callback URL 改成上面的登录 Callback URL。`));
  if (login.migration_required) section.append(note('登录仍复用仓库 GitHub App：切换成独立 OAuth App 后，仓库 App 与它的安装都不变，但登录凭据要换。'));
  section.append(note('换 OAuth App 或 Client ID 后，现有 GitHub 会话失效，需重新登录；不影响「GitHub 连接」中的仓库 App 与安装。'));
  // Read-only on purpose: the wizard owns the editor, this page only states what is in force and what changing it means.
  const onlyRead = element('p', '这里只显示当前生效的登录配置，不在这里修改；改配置或换凭据请到 ', 'muted');
  onlyRead.append(settingsLink('#/settings/onboarding/2', '系统初始化第 3 步（GitHub 登录）'), '。');
  section.append(onlyRead);
  return section;
}
