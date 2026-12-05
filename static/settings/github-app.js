// Only Apps registered in this system are offered. Creating an App and installing it stay one-time steps of the wizard.
function appBody(view, redraw) {
  const saved = view.onboarding.app, apps = view.accounts.filter(account => account.type === 'github_app' && !account.scope_owner_id), origin = view.onboarding.public_address?.origin;
  const message = element('p', '', 'view-error'), list = element('ul', '', 'history'); message.setAttribute('role', 'alert');
  const nodes = [saved ? facts([
    [t('settings.github.app_fact_name'), apps.find(app => app.id === saved.account_id)?.name],
    [t('settings.github.app_fact_slug'), saved.slug],
    [t('settings.github.app_fact_id'), saved.app_id],
    [t('settings.github.app_fact_installations'), saved.installations],
    [t('settings.github.app_fact_webhook'), saved.webhook_url],
  ]) : note(t('settings.github.app_none_selected'))];
  if (saved?.webhook_url && origin && !saved.webhook_url.startsWith(origin + '/')) nodes.push(element('p', t('settings.github.app_webhook_warning'), 'endpoint-warning'));
  for (const app of apps) {
    const row = element('li', ''), selected = app.id === saved?.account_id, name = element('div', app.name);
    if (selected) name.append(' ', badge(t('settings.github.app_current'), 'success'));
    name.append(element('p', 'App ID ' + app.app_id, 'muted'));
    const use = button(selected ? t('settings.github.app_recheck') : t('settings.github.app_switch'), async () => {
      if (!selected && !await askConfirm({
        title: t('settings.github.app_switch_title', { name: app.name }),
        body: [
          t('settings.github.app_switch_body_1'),
          t('settings.github.app_switch_body_2', { origin }),
        ],
        action: t('settings.github.app_switch_confirm'),
      })) return;
      use.disabled = true; message.textContent = '';
      try {
        view.onboarding.app = (await api('/api/onboarding/use-app', 'POST', { account_id: app.id, update_webhook: true })).app;
        redraw(selected ? t('settings.github.app_rechecked') : t('settings.github.app_switched', { name: app.name }));
      }
      catch (err) { use.disabled = false; message.textContent = readErrorText(err); }
    });
    use.disabled = !origin; row.append(name, use); list.append(row);
  }
  if (!apps.length) list.append(element('li', t('settings.github.app_list_empty'), 'muted'));
  nodes.push(list, message, note(origin ? t('settings.github.app_note_with_origin') : t('settings.github.app_note_no_origin')));
  return nodes;
}
