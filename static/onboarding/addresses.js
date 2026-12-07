function githubAddresses(saved, app, mode) {
  const origin = saved.origin || location.origin;
  const activeMode = mode || saved.application_type || 'oauth_app';
  const row = (url, where) => {
    const value = element('span', '');
    value.append(element('code', url), element('span', where, 'muted'));
    return value;
  };
  const loginWhere = activeMode === 'github_app'
    ? '所选工作 GitHub App → Identifying and authorizing users → Callback URL（添加回调，不覆盖 Setup URL）'
    : '独立 OAuth App → Authorization callback URL';
  const list = facts([
    ['登录 Callback URL', row(saved.callback_url || origin + '/auth/github/callback', loginWhere)],
    ['安装 Setup URL', row(origin + '/onboarding/github/setup', '仓库 GitHub App → Post installation → Setup URL；向导自动填写')],
    ['App 注册回调', row('/onboarding/github/callback', '只在向导创建仓库 GitHub App 时使用一次，不填进登录 Callback URL')],
    ['Webhook URL', row(app?.webhook_url || origin + '/hooks/github/<account_id>/<endpoint_id>', '仓库 GitHub App → Webhook URL；由向导写入')],
  ]);
  list.classList.add('login-addresses');
  return [note('各类 GitHub 回调地址各有用途，请勿互相替代：'), list];
}
