import type { Row, Store } from '../storage/database.js';
import { accountActorSummary } from '../github/mentions.js';
import { resolveScopeOwnerLogin, resolveScopeOwnerType } from './account-scope.js';

interface GithubApp {
  slug?: unknown;
  html_url?: unknown;
  owner?: { login?: unknown; type?: unknown } | null;
}

export function githubOrigin(value: unknown): string {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' ? url.origin : 'https://github.com';
  } catch {
    return 'https://github.com';
  }
}

export function appSettingsUrl(app: GithubApp): string {
  const slug = encodeURIComponent(String(app.slug || '')), origin = githubOrigin(app.html_url);
  return app.owner?.type === 'Organization'
    ? `${origin}/organizations/${encodeURIComponent(String(app.owner.login))}/settings/apps/${slug}`
    : `${origin}/settings/apps/${slug}`;
}

export function installationSettingsUrl(app: { html_url?: unknown }, target: { type?: unknown; login?: unknown }, installationId: unknown): string {
  const id = String(installationId || '');
  if (!/^[1-9]\d*$/.test(id)) return '';
  const origin = githubOrigin(app.html_url), login = encodeURIComponent(String(target.login || ''));
  if (target.type === 'Organization' && login) return `${origin}/organizations/${login}/settings/installations/${id}`;
  if (target.type === 'User') return `${origin}/settings/installations/${id}`;
  return '';
}

export function rememberAppSettings(store: Store, accountId: string, app: GithubApp): void {
  const slug = typeof app.slug === 'string' && app.slug.trim() ? app.slug.trim() : '';
  const login = typeof app.owner?.login === 'string' && app.owner.login.trim() ? app.owner.login.trim() : '';
  const type = app.owner?.type;
  if (!slug || !login || !['Organization', 'User'].includes(String(type))) return;
  const value = { slug, html_url: String(app.html_url || ''), owner: { login, type: String(type) } };
  store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    `github_app.settings:${accountId}`, JSON.stringify(value));
}

function savedValue(store: Store, key: string): any {
  try {
    const raw = store.get('SELECT value FROM settings WHERE key=?', key)?.value;
    return typeof raw === 'string' && raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function accountAppSettingsUrl(store: Store, row: Row): string {
  if (String(row.type || '') !== 'github_app') return '';
  const id = String(row.id || ''), slug = accountActorSummary(store, id, 'github_app').app_slug;
  if (!slug) return '';
  const cached = savedValue(store, `github_app.settings:${id}`);
  if (cached?.slug === slug && cached.owner?.login && ['Organization', 'User'].includes(cached.owner?.type))
    return appSettingsUrl(cached);
  const onboarding = savedValue(store, 'onboarding.app');
  if (String(onboarding?.account_id || '') === id && onboarding.slug === slug && onboarding.owner && ['Organization', 'User'].includes(onboarding.owner_type)) {
    return appSettingsUrl({ slug, html_url: onboarding.settings_url, owner: { login: onboarding.owner, type: onboarding.owner_type } });
  }
  const scopeOwnerId = row.scope_owner_id ? String(row.scope_owner_id) : null;
  if (!scopeOwnerId) return '';
  const host = store.hasTable('github_installations')
    ? String(store.get('SELECT github_host FROM github_installations WHERE account_id=? ORDER BY updated_at DESC LIMIT 1', id)?.github_host || 'github.com')
    : 'github.com';
  return appSettingsUrl({
    slug,
    html_url: `https://${host}`,
    owner: { login: resolveScopeOwnerLogin(store, scopeOwnerId), type: resolveScopeOwnerType(store, scopeOwnerId) },
  });
}

export function accountAppPermissionsUrl(store: Store, row: Row): string {
  const url = accountAppSettingsUrl(store, row);
  return url ? url + '/permissions' : '';
}
