function githubLoginForm(saved, app) {
  saved ||= {
    enabled: false,
    client_id: '',
    secret_configured: false,
    origin: location.origin,
    callback_url: location.origin + '/auth/github/callback',
    application_type: 'oauth_app',
    account_id: null,
    account: null,
    available_apps: [],
    legacy_unlinked: false,
    migration_required: false,
    source: 'empty',
  };
  const availableApps = Array.isArray(saved.available_apps) ? saved.available_apps : [];
  const legacyUnlinked = Boolean(saved.legacy_unlinked || saved.migration_required);
  const savedIsLinkedApp = saved.application_type === 'github_app' && Boolean(saved.account_id);
  const initialMode = savedIsLinkedApp
    ? 'github_app'
    : saved.source === 'deployment' && saved.application_type === 'github_app' && availableApps.length
      ? 'github_app'
      : 'oauth_app';

  const pickInitialAppId = () => {
    if (saved.account_id && availableApps.some(item => item.id === saved.account_id)) return saved.account_id;
    if (app?.account_id && availableApps.some(item => item.id === app.account_id)) return app.account_id;
    const ready = availableApps.find(item => item.credentials_configured);
    return (ready || availableApps[0])?.id || '';
  };

  let mode = initialMode;
  let selectedAccountId = pickInitialAppId();
  let oauthDraftClientId = saved.application_type === 'oauth_app' && !legacyUnlinked ? (saved.client_id || '') : '';
  const manualAppDraftClientIds = new Map();
  if (savedIsLinkedApp && saved.client_id) {
    manualAppDraftClientIds.set(saved.account_id, saved.client_id);
  }

  const findSelectedApp = () => availableApps.find(item => item.id === selectedAccountId) || null;
  const appSecretReady = selected => {
    if (!selected) return false;
    if (savedIsLinkedApp && saved.account_id === selected.id) return Boolean(saved.secret_configured);
    return Boolean(selected.oauth_secret_configured);
  };

  const client = input('client_id', '', { maxLength: 200, autocomplete: 'off' });
  const secret = input('client_secret', '', { type: 'password', autocomplete: 'new-password', maxLength: 32768 });
  const enabled = checkbox('enabled', !!saved.enabled, '启用 GitHub 账号登录');
  const revoke = checkbox('revoke_secret', false, '清除登录 Client secret，并停用 GitHub 登录');
  const loginEnabled = enabled.querySelector('input');
  const revokeBox = revoke.querySelector('input');

  const accountSelect = document.createElement('select');
  accountSelect.name = 'account_id';
  accountSelect.dataset.testid = 'github-login-app-select';
  for (const item of availableApps) {
    const statusTag = !item.credentials_configured
      ? '（凭据已撤销）'
      : item.oauth_client_id && item.oauth_secret_configured
        ? ' · 已含 OAuth 凭据'
        : item.oauth_client_id
          ? ' · 需补填 Client secret'
          : ' · 需补填 OAuth 凭据';
    const slugPart = item.app_slug ? ` (${item.app_slug})` : '';
    accountSelect.add(new Option(`${item.name}${slugPart} · App ID ${item.app_id}${statusTag}`, item.id));
  }
  if (selectedAccountId) accountSelect.value = selectedAccountId;

  const clientWrap = field('Client ID', client);
  const secretWrap = field('Client secret（只保存，不回读）', secret);
  const accountWrap = field('选择工作 GitHub App', accountSelect);

  const modeFieldset = element('fieldset', '', 'login-mode-fieldset');
  const modeLegend = element('legend', '认证方式', 'login-mode-legend');
  const modeChoices = element('div', '', 'choices login-mode-choices');
  const buildChoice = (value, title, description, testid) => {
    const label = element('label', '', 'choice login-mode-choice');
    const radio = input('application_type', value, { type: 'radio', checked: mode === value });
    radio.dataset.testid = testid;
    const copy = element('span', '', 'login-mode-copy');
    copy.append(element('strong', title), element('span', description, 'muted'));
    label.append(radio, copy);
    return { label, radio };
  };
  const oauthChoice = buildChoice(
    'oauth_app',
    '自定义独立 OAuth App',
    '单独登记仅用于登录的 OAuth App（空 scope），与仓库 GitHub App 完全解耦。',
    'github-login-mode-oauth-app',
  );
  const githubAppChoice = buildChoice(
    'github_app',
    '使用现有工作 GitHub App',
    '复用已登记的平台共享工作 GitHub App 完成登录认证，无需额外创建独立 OAuth App。',
    'github-login-mode-github-app',
  );
  modeChoices.append(oauthChoice.label, githubAppChoice.label);
  modeFieldset.append(modeLegend, modeChoices);

  const guideHost = element('div', '', 'login-guide-host');
  const addressesHost = element('div', '', 'login-addresses-host');

  const requireClient = () => {
    const selected = findSelectedApp();
    if (mode === 'github_app') {
      client.required = loginEnabled.checked && Boolean(selected) && !selected.oauth_client_id;
    } else {
      client.required = loginEnabled.checked;
    }
  };

  const syncControls = () => {
    if (mode === 'oauth_app') {
      client.readOnly = false;
      client.value = oauthDraftClientId;
      client.placeholder = '粘贴独立 OAuth App 的 Client ID';
      const oauthSecretSaved = saved.application_type === 'oauth_app' && !legacyUnlinked && Boolean(saved.secret_configured);
      secret.placeholder = oauthSecretSaved ? '已保存；留空保留原值' : '粘贴独立 OAuth App 的 Client secret';
      const oauthDraftView = {
        ...saved,
        client_id: oauthDraftClientId,
        secret_configured: oauthSecretSaved,
      };
      guideHost.replaceChildren(githubLoginGuide(oauthDraftView, {
        client: clientWrap,
        secret: secretWrap,
        enabled,
        revoke,
      }));
    } else {
      const selected = findSelectedApp();
      const readySecret = appSecretReady(selected);
      if (selected?.oauth_client_id) {
        client.value = selected.oauth_client_id;
        client.readOnly = true;
        client.placeholder = '';
      } else {
        client.readOnly = false;
        client.value = selected ? (manualAppDraftClientIds.get(selected.id) || '') : '';
        client.placeholder = '粘贴该 GitHub App 的 Client ID（如 Iv1. 或 Iv23li...）';
      }
      secret.placeholder = readySecret ? '已保存；留空直接复用' : '粘贴该 GitHub App 的 Client secret';
      guideHost.replaceChildren(githubAppLoginGuide(saved, availableApps, selected, readySecret, {
        account: accountWrap,
        client: clientWrap,
        secret: secretWrap,
        enabled,
        revoke,
      }));
    }
    addressesHost.replaceChildren(wizardDetails('GitHub 地址及用途', ...githubAddresses(saved, app, mode)));
    requireClient();
  };

  client.addEventListener('input', () => {
    if (mode === 'oauth_app') {
      oauthDraftClientId = client.value;
    } else if (selectedAccountId && !findSelectedApp()?.oauth_client_id) {
      manualAppDraftClientIds.set(selectedAccountId, client.value);
    }
  });
  loginEnabled.addEventListener('change', requireClient);
  revokeBox.addEventListener('change', e => {
    if (e.target.checked) loginEnabled.checked = false;
    requireClient();
  });

  const switchMode = nextMode => {
    if (mode === nextMode) return;
    mode = nextMode;
    secret.value = '';
    revokeBox.checked = false;
    if (mode === 'github_app' && !selectedAccountId && availableApps.length) {
      selectedAccountId = pickInitialAppId();
      accountSelect.value = selectedAccountId;
    }
    syncControls();
  };
  oauthChoice.radio.addEventListener('change', () => { if (oauthChoice.radio.checked) switchMode('oauth_app'); });
  githubAppChoice.radio.addEventListener('change', () => { if (githubAppChoice.radio.checked) switchMode('github_app'); });
  accountSelect.addEventListener('change', () => {
    selectedAccountId = accountSelect.value;
    secret.value = '';
    revokeBox.checked = false;
    syncControls();
  });

  syncControls();

  const notices = [];
  if (legacyUnlinked) {
    notices.push(element('p', '当前登录仍使用历史遗留的 GitHub App 凭据（未关联到已登记的工作 GitHub App 账号）。你可以直接关联一个现有的工作 GitHub App，或切换为自定义独立 OAuth App；保存前旧登录继续可用。切换后原 GitHub 会话失效，已有账号在重新登录后保留绑定。', 'endpoint-warning'));
  }
  if (saved.previous_callback_url) {
    const targetLabel = saved.application_type === 'github_app' ? '所选 GitHub App' : 'OAuth App';
    notices.push(element('p', `Callback URL 已随统一入口从 ${saved.previous_callback_url} 改为 ${saved.callback_url}。请在${targetLabel}中更新回调地址，再保存一次。`, 'endpoint-warning'));
  }
  if (saved.origin_source === 'local') {
    notices.push(element('p', '还没有验证公网 HTTPS 地址，下面的 Callback URL 只适合在本机测试。完成第 1 步后它会改为公网地址。', 'endpoint-warning'));
  }

  const section = wizardForm('GitHub 登录配置', [
    note('支持两种 GitHub 登录认证方式并可随时互切：复用平台已登记的工作 GitHub App，或配置自定义独立 OAuth App。仓库权限核验与自动化始终由已安装的仓库 GitHub App 完成；更换第 2 步的仓库默认 App 不会自动更改此处的登录配置。'),
    ...notices,
    modeFieldset,
    guideHost,
    note('保存后立即生效，重启后保留。已有环境变量配置可继续使用；在这里保存后，以向导配置为准。'),
    note('首次 GitHub 登录会创建独立账号；已有本地账号应先登录后绑定。项目与组织管理员不会获得系统超级管理员权限。'),
  ], '保存登录配置', async (value, form) => {
    const clear = form.elements.revoke_secret.checked;
    const enableLogin = form.elements.enabled.checked && !clear;
    const payload = {
      application_type: mode,
      enabled: enableLogin,
      ...(mode === 'github_app' ? { account_id: selectedAccountId || null } : {}),
      client_id: client.value,
      client_secret: clear ? '' : secret.value,
      revoke_secret: clear,
    };
    try {
      await api('/api/onboarding/github-login', 'PUT', payload);
    } catch (err) {
      const code = err.code || String(err.message).replace(/^\d+\s*·\s*/, '');
      const messages = {
        github_client_id_required: mode === 'github_app'
          ? '请填写所选工作 GitHub App 的 Client ID。'
          : '请填写独立 OAuth App 的 Client ID。',
        github_login_secret_required: mode === 'github_app'
          ? '启用前需要保存所选工作 GitHub App 的 Client secret。'
          : '启用前需要保存这个 OAuth App 的 Client secret。',
        github_login_oauth_app_required: '当前选择的是「自定义独立 OAuth App」模式，不能使用仓库 GitHub App 的 Client ID；如需使用现有工作 GitHub App，请将上方认证方式切换为「使用现有工作 GitHub App」，或到 Developer settings → OAuth Apps 创建独立 OAuth App。',
        github_login_account_required: '请先选择一个平台共享的工作 GitHub App，或切换为「自定义独立 OAuth App」。',
        github_app_not_found: '所选工作 GitHub App 不存在，请刷新页面后重新选择。',
        org_scoped_app_not_allowed: '组织专属 GitHub App 仅用于对应组织的仓库连接，不能用于全平台 GitHub 登录认证；请选择平台共享 GitHub App 或切换为自定义独立 OAuth App。',
        github_credentials_missing: '所选工作 GitHub App 的凭据已撤销，请先在「GitHub 连接」重新登记凭据，或改选其他认证方式。',
        github_login_client_id_mismatch: '填写的 Client ID 与所选工作 GitHub App 不一致，请核对该 App 的 Client ID。',
        github_login_github_app_client_id_invalid: '这个 Client ID 属于独立 OAuth App（Ov...）；如需使用独立 OAuth App，请将上方认证方式切换为「自定义独立 OAuth App」。',
        github_login_https_required: 'GitHub 登录需要 HTTPS 地址：先在第 1 步验证公网 HTTPS 地址；本机测试可从 127.0.0.1 或 localhost 打开。',
        invalid_admin_origin: '无法生成登录回调，请先验证公网 HTTPS 地址。',
        invalid_github_client_id: 'Client ID 格式无效，请从 GitHub 应用设置页面复制。',
        conflicting_credentials: '不能同时填写新的 Client secret 并勾选清除凭据。',
      };
      throw new Error(messages[code] || readErrorText(err));
    }
    secret.value = '';
    await start();
    const enabledMessage = mode === 'github_app'
      ? `GitHub 登录已启用（工作 GitHub App：${findSelectedApp()?.name || client.value}），用户可从登录页授权登录。`
      : 'GitHub 登录已启用，用户可从登录页授权登录。';
    notice('message', payload.enabled ? enabledMessage : '已保存；当前使用本地账号登录。');
    return false;
  });

  const docLinks = element('div', '', 'login-doc-links');
  docLinks.append(
    githubLinkElement('GitHub 文档：创建 OAuth App', 'https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app'),
    ' · ',
    githubLinkElement('GitHub 文档：使用 GitHub App 生成用户访问令牌', 'https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app'),
  );
  section.append(addressesHost, docLinks);
  return section;
}
