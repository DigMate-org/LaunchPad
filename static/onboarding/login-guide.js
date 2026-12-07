// Login supports two modes: reusing an existing platform-shared GitHub App or configuring an independent OAuth App.
function githubLoginGuide(saved, controls) {
  const steps = element('ol', '', 'login-guide');
  const step = (title, ...nodes) => {
    const item = element('li', '');
    item.append(element('strong', title), ...nodes);
    steps.append(item);
  };
  step('创建独立 OAuth App',
    link('https://github.com/settings/applications/new', '在 GitHub 创建 OAuth App'),
    note('个人 Settings → Developer settings → OAuth Apps → New OAuth App。也可以由组织在组织设置中登记 OAuth App。不要选择 GitHub Apps，也不要复制第 2 步仓库 App 的凭据。'),
    note('Application name 填容易辨认的名称，例如 Bot 登录；Homepage URL 填下面的 Bot 入口；Authorization callback URL 填下面的登录回调。'),
    facts([['Homepage URL', saved.origin || location.origin]]),
    element('code', saved.callback_url, 'github-login-callback'),
    note('不需要启用 Device flow，也不需要安装到仓库。Bot 不申请额外 scope，只读取 GitHub 公开身份资料；仓库操作和权限核验由第 2 步的 GitHub App 完成。'));
  step('复制这个 OAuth App 的登录凭据',
    link('https://github.com/settings/developers', '打开已有的 OAuth Apps'),
    note('登记后进入这个 OAuth App 的设置，复制 Client ID。它不是 App ID，也不是仓库 GitHub App 的 Client ID。'),
    controls.client,
    note(saved.secret_configured
      ? '已加密保存此 OAuth App 的 Client secret；留空保留。更换 Client ID 时，必须同时填写新 App 的 secret。'
      : '在这个 OAuth App 的 Client secrets 区域点「Generate a new client secret」，把生成的值填入下面。'),
    controls.secret,
    note('Client secret 只保存、不回显。请管理员本人填写，不要经聊天、Issue 或邮件转发。'));
  step('保存并启用登录',
    controls.enabled,
    note('保存前，当前生效的登录配置继续使用；切换认证方式或更换 Client ID 后，原 GitHub 会话将失效，重新登录后保留原有绑定。也可以暂不启用，继续安装仓库 App。'),
    controls.revoke);
  return steps;
}

function githubAppLoginGuide(saved, availableApps, selectedApp, secretReady, controls) {
  const steps = element('ol', '', 'login-guide');
  const step = (title, ...nodes) => {
    const item = element('li', '');
    item.append(element('strong', title), ...nodes);
    steps.append(item);
  };

  const selectNodes = [
    note('仅支持选择已登记的平台共享 GitHub App；受信任组织的专属 GitHub App 仅用于该组织仓库连接，不可作为全平台登录认证应用。'),
  ];
  if (!availableApps.length) {
    const goStep2 = button('前往第 2 步登记 GitHub App', () => wizardNext(1), 'quiet');
    selectNodes.push(
      element('p', '当前没有已登记的平台共享工作 GitHub App。请先在第 2 步创建或登记工作 GitHub App，或改用「自定义独立 OAuth App」。', 'endpoint-warning'),
      goStep2,
    );
  } else {
    selectNodes.push(controls.account);
    if (selectedApp) {
      const appFacts = [
        ['App 名称', selectedApp.name],
        ['App ID', selectedApp.app_id],
        ...(selectedApp.app_slug ? [['Slug', selectedApp.app_slug]] : []),
        ['OAuth 凭据', selectedApp.oauth_client_id && selectedApp.oauth_secret_configured
          ? '已随 Manifest 自动保存，可直接复用'
          : selectedApp.oauth_client_id
            ? '已读取 Client ID，需补充 Client secret'
            : '手工登记账号，需在下方补充 Client ID 与 Client secret'],
      ];
      selectNodes.push(facts(appFacts));
      if (!selectedApp.credentials_configured) {
        selectNodes.push(element('p', '该 GitHub App 的账号凭据已撤销，无法启用登录；请先在「GitHub 连接」重新登记凭据，或改选其他 App。', 'endpoint-warning'));
      }
      selectNodes.push(selectedApp.settings_url
        ? link(selectedApp.settings_url, '打开该 GitHub App 设置页')
        : link('https://github.com/settings/apps', '打开 GitHub Apps 设置'));
    }
  }
  step('选择现有工作 GitHub App', ...selectNodes);

  step('在该 GitHub App 中配置登录 Callback URL',
    note('进入所选 GitHub App 设置页 → General → Identifying and authorizing users → Callback URL，点击「Add callback URL」添加下面的登录回调地址并保存。'),
    facts([['Homepage URL', saved.origin || location.origin]]),
    element('code', saved.callback_url, 'github-login-callback'),
    note('GitHub App 支持添加多个 Callback URL。请仅添加登录回调，不要覆盖原有 Post installation Setup URL 或 Webhook URL；无需勾选 Request user authorization (OAuth) during installation。'));

  const credentialNodes = [];
  if (selectedApp?.oauth_client_id) {
    credentialNodes.push(note('已从该 GitHub App 自动读取 Client ID，无需手动修改。'));
  } else {
    credentialNodes.push(note('请在所选 GitHub App 的 General 页面复制 Client ID（通常以 Iv1. 或 Iv23li 开头）填入下方。'));
  }
  credentialNodes.push(controls.client);
  credentialNodes.push(note(secretReady
    ? '已加密保存该 GitHub App 的 Client secret，留空即可直接复用；如需轮换可在下方粘贴新值。'
    : '该 GitHub App 尚未保存可用的 Client secret。请在该 App 设置页的 Client secrets 区域点「Generate a new client secret」，将生成的值粘贴到下方。'));
  credentialNodes.push(controls.secret);
  credentialNodes.push(note('Client secret 仅加密保存在登录配置中、不回显；切回独立 OAuth App 或清除登录凭据时，绝不会改动该仓库 App 的私钥、Webhook 或安装状态。'));
  step('核对或补充该 GitHub App 的 OAuth 凭据', ...credentialNodes);

  step('保存并启用登录',
    controls.enabled,
    note('保存前，当前生效的登录配置继续使用；切换认证方式、更换 GitHub App 或更换 Client ID 后，原 GitHub 会话将失效，用户重新登录后按不可变 GitHub 数字 ID 保留原有绑定。本地管理员会话与仓库连接不受影响。'),
    controls.revoke);

  return steps;
}
