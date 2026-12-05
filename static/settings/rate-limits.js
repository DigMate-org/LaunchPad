// GitHub's hourly request windows per credential, grouped by account: the App's own (JWT), each installation (an
// organization or user, shared by every repository and task agent there) and a bot account's user.
const windowNames = { core: 'REST', graphql: 'GraphQL', search: () => t('settings.github.rate_window_search') };
function rateLimitWindowName(resource) {
  const entry = windowNames[resource];
  return typeof entry === 'function' ? entry() : (entry || resource);
}
function rateLimitBody(view, redraw) {
  const nodes = [note(t('settings.github.rate_intro'))];
  if (!view.limits) { nodes.push(element('p', t('settings.github.rate_unavailable'), 'view-error')); return nodes; }
  for (const account of view.accounts) {
    const recorded = view.limits.accounts.find(row => row.account_id === account.id), head = element('div', '', 'actions settings-list-head');
    const probe = button(t('settings.github.rate_probe'), async () => {
      probe.disabled = true;
      try { view.limits = await api(`/api/accounts/${account.id}/rate-limits/probe`, 'POST', {}); redraw(t('settings.github.rate_probed', { name: account.name })); }
      catch (err) { probe.disabled = false; message.textContent = readErrorText(err); }
    }, ''), message = element('p', '', 'view-error');
    message.setAttribute('role', 'alert');
    const accountKind = account.type === 'github_app' ? 'GitHub App' : t('settings.github.rate_token_kind');
    const headingText = t('settings.github.rate_account_heading', { name: account.name, kind: accountKind });
    head.append(element('h3', headingText, 'rate-account'), probe); nodes.push(head, message);
    if (!recorded?.buckets.length) { nodes.push(note(t('settings.github.rate_empty'))); continue; }
    const captions = [
      t('settings.github.rate_col_subject'),
      t('settings.github.rate_col_quota'),
      t('settings.github.rate_col_used'),
      t('settings.github.rate_col_remaining'),
      t('settings.github.rate_col_reset'),
      t('settings.github.rate_col_status'),
    ];
    const table = element('table', '', 'rule-table rate-table'), headRow = element('tr', '');
    for (const caption of captions) headRow.append(element('th', caption));
    const thead = document.createElement('thead'), body = document.createElement('tbody'); thead.append(headRow); table.append(thead, body);
    for (const bucket of recorded.buckets) for (const window of bucket.windows) {
      const row = element('tr', ''), cell = (label, value) => { const td = element('td', ''); td.dataset.label = label; td.append(value); row.append(td); };
      const who = bucket.kind === 'app'
        ? t('settings.github.rate_who_app')
        : bucket.kind === 'user'
          ? t('settings.github.rate_who_user', { owner: bucket.owner || t('settings.github.rate_login_unknown') })
          : bucket.owner
            ? t('settings.github.rate_who_install_owner', { owner: bucket.owner, id: bucket.installation_id })
            : t('settings.github.rate_who_install', { id: bucket.installation_id });
      const share = window.quota ? window.remaining / window.quota : 1, meter = element('span', '', 'rate-meter'), fill = element('span', '');
      fill.style.width = `${Math.round(Math.min(1, window.used / (window.quota || 1)) * 100)}%`; if (share < 0.1) fill.className = 'low'; meter.append(fill);
      const status = window.resource === 'core' && bucket.blocked_until
        ? badge(t('settings.github.rate_status_blocked', { time: timestamp(new Date(bucket.blocked_until).toISOString()).slice(11, 19) }), 'danger')
        : window.expired
          ? badge(t('settings.github.rate_status_expired'), '')
          : share < 0.1
            ? badge(t('settings.github.rate_status_low'), 'warning')
            : badge(t('settings.github.rate_status_ok'), 'success');
      const state = element('span', ''); state.append(status);
      if (window.resource === 'core' && bucket.waiting_tasks) state.append(' ', element('span', t('settings.github.rate_waiting_tasks', { count: bucket.waiting_tasks }), 'muted'));
      cell(captions[0], `${who} · ${rateLimitWindowName(window.resource)}`);
      cell(captions[1], String(window.quota)); const used = element('span', String(window.used)); used.append(' ', meter); cell(captions[2], used);
      cell(captions[3], String(window.remaining)); cell(captions[4], window.reset_at ? timestamp(new Date(window.reset_at).toISOString()) : '—'); cell(captions[5], state);
      body.append(row);
    }
    const wrap = element('div', '', 'rule-table-wrap'); wrap.append(table); nodes.push(wrap);
    const observed = recorded.buckets.flatMap(b => b.windows.map(w => w.observed_at)).sort().at(-1);
    if (observed) nodes.push(note(t('settings.github.rate_last_read', { time: timestamp(observed) })));
  }
  if (!view.accounts.length) nodes.push(note(t('settings.github.empty_accounts')));
  return nodes;
}
