import type { Row, Store } from '../storage/database.js';
import { superAdmin, type Actor } from '../app/auth.js';
import { fail, fields, text, type Json } from '../core/security.js';
import { activeScopes, invalidateIfLost } from './authorization.js';
import { GitHubIdentity, type GitHubOAuthConfig } from './github.js';
import { loginCallbackPath, verifiedOrigin } from '../onboarding/public-url.js';
import { accountActorSummary } from '../github/mentions.js';
import { accountAppSettingsUrl } from '../app/github-links.js';

const key = 'identity.github_login';
export type GitHubLoginApplicationType = 'oauth_app' | 'github_app';
// admin_origin is the origin a configuration was saved for. The live callback follows the single public entry; the saved copy
// only serves a deployment without one (loopback testing) and keeps a console address saved before the single entry writable.
interface Configuration {
  enabled: boolean;
  client_id: string;
  client_secret: string;
  admin_origin: string;
  account_id: string | null;
  application_type?: GitHubLoginApplicationType;
  secret_revoked?: boolean;
}
export interface AvailableLoginApp extends Json {
  id: string;
  name: string;
  app_id: string;
  app_slug: string | null;
  settings_url: string | null;
  credentials_configured: boolean;
  oauth_client_id: string;
  oauth_secret_configured: boolean;
}
interface Options {
  environment?: () => GitHubOAuthConfig | undefined; identity?: GitHubIdentity;
  /** BOT_PUBLIC_ORIGIN, used until the wizard verifies a public address. */
  defaultOrigin?: string; apiUrl?: string; webUrl?: string;
}
const originOf = (uri: string | undefined) => { try { return uri ? new URL(uri).origin : undefined; } catch { return undefined; } };
export function loginOrigin(value: unknown): string {
  let url: URL;
  try { url = new URL(text(value, 2048)); } catch { return fail(400, 'invalid_admin_origin'); }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return fail(400, 'invalid_admin_origin');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) return fail(400, 'github_login_https_required');
  return url.origin;
}
const usableOrigin = (value: string) => { try { return loginOrigin(value); } catch { return undefined; } };

function resolveApplicationType(config: Configuration): GitHubLoginApplicationType {
  return config.application_type || (config.account_id || /^Iv/.test(config.client_id) ? 'github_app' : 'oauth_app');
}

function readStoredConfiguration(store: Store): { value: string; config: Configuration } | undefined {
  const row = store.get('SELECT value FROM settings WHERE key=?', key);
  return row ? { value: row.value, config: store.secrets.open(row.value, key) as unknown as Configuration } : undefined;
}

function invalidateGithubLogins(store: Store, credentialsChanged: boolean): void {
  // Neither outstanding nor in-flight callbacks may commit under a newly configured login application.
  store.run('DELETE FROM github_oauth_states');
  for (const identity of store.all("SELECT id,principal_id FROM external_identities WHERE provider='github' AND status<>'revoked'")) {
    const before = activeScopes(store, identity.principal_id);
    if (credentialsChanged) {
      store.run("UPDATE external_identities SET credentials=NULL,status='pending_verification' WHERE id=?", identity.id);
      store.run('DELETE FROM sessions WHERE identity_id=?', identity.id);
    }
    store.run("UPDATE scoped_grants SET expires_at=0 WHERE principal_id=? AND source='github_derived' AND revoked_at IS NULL", identity.principal_id);
    invalidateIfLost(store, identity.principal_id, before, 'github.login_configuration_changed');
  }
}

/** Platform-shared GitHub App account currently active for console GitHub login, if any. */
export function activeGithubLoginAccountId(store: Store): string | null {
  const stored = readStoredConfiguration(store);
  if (!stored || !stored.config.enabled) return null;
  if (resolveApplicationType(stored.config) !== 'github_app') return null;
  return stored.config.account_id ? String(stored.config.account_id) : null;
}

/** Whether `accountId` is currently enabled as the platform GitHub login application. */
export function isAccountUsedForGithubLogin(store: Store, accountId: string): boolean {
  return activeGithubLoginAccountId(store) === String(accountId);
}

/** Clears a stale `account_id` reference on a disabled GitHub login config when its account is removed. */
export function cleanupDisabledGithubLoginAccountRef(store: Store, accountId: string): void {
  const stored = readStoredConfiguration(store);
  if (!stored || stored.config.enabled) return;
  if (stored.config.account_id !== String(accountId)) return;
  const next: Configuration = { ...stored.config, account_id: null };
  store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, store.secrets.seal(next, key));
}

/**
 * Fail-closed cleanup when a platform-shared GitHub App's credentials are revoked:
 * if that App is linked to GitHub login, disables login, drops its sealed OAuth secret,
 * and ends active GitHub login sessions while keeping local admin sessions intact.
 */
export function revokeGithubLoginForAccount(store: Store, userId: string, accountId: string): boolean {
  const stored = readStoredConfiguration(store);
  if (!stored) return false;
  const config = stored.config;
  if (resolveApplicationType(config) !== 'github_app' || config.account_id !== String(accountId)) return false;
  const wasEnabled = Boolean(config.enabled);
  const next: Configuration = { ...config, enabled: false, client_secret: '', secret_revoked: true };
  store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, store.secrets.seal(next, key));
  invalidateGithubLogins(store, true);
  if (wasEnabled) store.audit(userId, 'github_login.disabled', String(accountId));
  return wasEnabled;
}

/**
 * Decides whether a `github_app_authorization.revoked` webhook arriving on `accountId` applies to the
 * active GitHub login provider. Organization-scoped Apps, unrelated Apps, and independent OAuth App
 * configurations are isolated so revoking an old or unrelated App never disrupts another login session.
 */
export function shouldRevokeGithubLoginOnAppWebhook(store: Store, accountId: string): boolean {
  const account = store.get('SELECT id,type,scope_owner_id,credentials FROM accounts WHERE id=?', accountId);
  if (!account || account.scope_owner_id) return false;
  const stored = readStoredConfiguration(store);
  // No wizard configuration saved (deployment environment variable or test harness): preserve platform-shared App revocation.
  if (!stored) return true;
  if (account.type !== 'github_app') return false;
  const config = stored.config;
  if (!config.enabled || resolveApplicationType(config) !== 'github_app') return false;
  if (config.account_id) return String(config.account_id) === String(accountId);
  // Legacy unlinked GitHub App login (no account_id): match oauth_client_id when recorded.
  try {
    const accountClientId = store.secrets.open(account.credentials, `account:${account.id}`).oauth_client_id;
    if (typeof accountClientId === 'string' && accountClientId.trim() && config.client_id) {
      return accountClientId.trim() === config.client_id;
    }
  } catch { /* fall through */ }
  return true;
}

function summarizeAvailableApp(store: Store, row: Row): AvailableLoginApp {
  const secrets = store.secrets.open(row.credentials, `account:${row.id}`);
  const actor = accountActorSummary(store, String(row.id), 'github_app');
  const oauthClientId = typeof secrets.oauth_client_id === 'string' ? secrets.oauth_client_id.trim() : '';
  const oauthSecretConfigured = typeof secrets.oauth_client_secret === 'string' && Boolean(secrets.oauth_client_secret.trim());
  return {
    id: String(row.id),
    name: String(row.name || ''),
    app_id: String(row.app_id || ''),
    app_slug: actor.app_slug || null,
    settings_url: accountAppSettingsUrl(store, row) || null,
    credentials_configured: Boolean(secrets.private_key),
    oauth_client_id: oauthClientId,
    oauth_secret_configured: oauthSecretConfigured,
  };
}

/** Wizard configuration overrides deployment defaults without writing files or exposing secrets. */
export class GitHubLogin {
  private environmentRead = false;
  private environmentConfig?: GitHubOAuthConfig;
  private cached?: { revision: string; identity: GitHubIdentity };
  constructor(readonly store: Store, readonly options: Options = {}) {}
  private stored(): { value: string; config: Configuration } | undefined {
    return readStoredConfiguration(this.store);
  }
  private environment(): GitHubOAuthConfig | undefined {
    if (this.options.identity) return this.options.identity.config;
    if (!this.environmentRead) { this.environmentConfig = this.options.environment?.(); this.environmentRead = true; }
    return this.environmentConfig;
  }
  private applicationType(config: Configuration): GitHubLoginApplicationType {
    return resolveApplicationType(config);
  }
  private configuration(origin = ''): { config: Configuration; source: string } {
    const stored = this.stored(), environment = stored ? undefined : this.environment();
    return {
      config: stored?.config || {
        enabled: !!environment,
        client_id: environment?.clientId || '',
        client_secret: environment?.clientSecret || '',
        account_id: null,
        application_type: environment?.applicationType || (/^Iv/.test(environment?.clientId || '') ? 'github_app' : 'oauth_app'),
        admin_origin: this.entry || originOf(environment?.redirectUri) || origin,
      },
      source: stored ? 'wizard' : environment ? 'deployment' : 'empty',
    };
  }
  private availableApps(): AvailableLoginApp[] {
    return this.store
      .all("SELECT * FROM accounts WHERE type='github_app' AND scope_owner_id IS NULL ORDER BY created_at, id")
      .map(row => summarizeAvailableApp(this.store, row));
  }
  /** The single public entry: the address the wizard verified, else the deployment's BOT_PUBLIC_ORIGIN. */
  get entry(): string | undefined { return verifiedOrigin(this.store) || this.options.defaultOrigin || undefined; }
  /** The origin saved with the wizard configuration; before the single entry it could be a separate console address. */
  get savedOrigin(): string | undefined { return this.stored()?.config.admin_origin || undefined; }
  /** Where GitHub returns users after they authorize, and where links to the console point. */
  get origin(): string | undefined {
    return this.entry || this.savedOrigin || (this.stored() ? undefined : originOf(this.environment()?.redirectUri));
  }
  get identity(): GitHubIdentity | undefined {
    const stored = this.stored();
    if (!stored) {
      if (this.options.identity) return this.options.identity;
      const config = this.environment(); if (!config) return undefined;
      const origin = this.entry || originOf(config.redirectUri), revision = 'environment\n' + origin;
      if (this.cached?.revision !== revision) this.cached = {
        revision,
        identity: new GitHubIdentity(this.store, {
          ...config,
          applicationType: config.applicationType || (/^Iv/.test(config.clientId) ? 'github_app' : 'oauth_app'),
          redirectUri: (origin || '') + loginCallbackPath,
        }, () => {
          if (this.store.get('SELECT 1 FROM settings WHERE key=?', key)) fail(409, 'github_login_configuration_changed');
        }),
      };
      return this.cached.identity;
    }
    if (!stored.config.enabled) return undefined;
    // A newly verified public address moves the callback with it; the saved configuration itself is unchanged.
    const origin = this.entry || stored.config.admin_origin, revision = stored.value + '\n' + origin;
    if (this.cached?.revision !== revision) {
      const c = stored.config;
      this.cached = {
        revision,
        identity: new GitHubIdentity(this.store, {
          clientId: c.client_id,
          clientSecret: c.client_secret,
          applicationType: this.applicationType(c),
          redirectUri: origin + loginCallbackPath,
          apiUrl: this.options.apiUrl || this.options.identity?.config.apiUrl,
          webUrl: this.options.webUrl || this.options.identity?.config.webUrl,
        }, () => {
          if (this.store.get('SELECT value FROM settings WHERE key=?', key)?.value !== stored.value) fail(409, 'github_login_configuration_changed');
        }),
      };
    }
    return this.cached.identity;
  }
  /** requestOrigin is where the administrator reached the console; it only counts when there is no public entry. */
  view(requestOrigin: string): Json {
    const { config, source } = this.configuration(requestOrigin), saved = this.savedOrigin;
    const origin = this.entry || saved || config.admin_origin || requestOrigin;
    const appType = this.applicationType(config);
    const availableApps = this.availableApps();
    const linkedAccount = appType === 'github_app' && config.account_id
      ? availableApps.find(app => app.id === config.account_id) || null
      : null;
    // Only a wizard-saved GitHub App login without a valid registered platform-shared App is legacy/unlinked.
    const legacyUnlinked = source === 'wizard' && appType === 'github_app' && !linkedAccount;
    return {
      enabled: config.enabled,
      client_id: config.client_id,
      secret_configured: !!config.client_secret,
      origin,
      origin_source: verifiedOrigin(this.store) ? 'public_address' : this.options.defaultOrigin ? 'deployment' : 'local',
      callback_url: origin ? origin + loginCallbackPath : '',
      // A configuration saved for another address (such as a former separate console domain) still has that callback at GitHub.
      ...(saved && saved !== origin ? { previous_callback_url: saved + loginCallbackPath } : {}),
      account_id: linkedAccount ? linkedAccount.id : null,
      account: linkedAccount,
      available_apps: availableApps,
      application_type: appType,
      legacy_unlinked: legacyUnlinked,
      migration_required: config.enabled && legacyUnlinked,
      source,
    };
  }
  update(user: Actor, input: Json, requestOrigin: string): Json {
    superAdmin(user);
    fields(input, ['enabled', 'application_type', 'account_id', 'client_id', 'client_secret', 'revoke_secret']);
    if (typeof input.enabled !== 'boolean' || input.revoke_secret !== undefined && typeof input.revoke_secret !== 'boolean') {
      return fail(400, 'invalid_github_login_configuration');
    }
    if (input.application_type !== undefined && input.application_type !== 'oauth_app' && input.application_type !== 'github_app') {
      return fail(400, 'invalid_github_login_configuration');
    }
    if (input.client_secret !== undefined && (typeof input.client_secret !== 'string' || input.client_secret.length > 32768)) {
      return fail(400, 'invalid_github_client_secret');
    }
    const suppliedSecret = typeof input.client_secret === 'string' ? input.client_secret.trim() : '';
    if (input.revoke_secret && suppliedSecret) return fail(400, 'conflicting_credentials');

    const { config: old, source } = this.configuration(requestOrigin);
    const oldType = this.applicationType(old);

    const hasAccountIdInput = input.account_id !== undefined && input.account_id !== null && input.account_id !== '';
    let nextType: GitHubLoginApplicationType;
    if (input.application_type !== undefined) {
      nextType = input.application_type;
    } else if (hasAccountIdInput) {
      nextType = 'github_app';
    } else if (input.client_id !== undefined) {
      nextType = 'oauth_app';
    } else if (source === 'wizard' || source === 'deployment') {
      nextType = oldType;
    } else {
      nextType = 'oauth_app';
    }

    if (nextType === 'oauth_app' && hasAccountIdInput) {
      return fail(400, 'invalid_github_login_configuration');
    }

    // Collect known oauth_client_ids of registered GitHub Apps to enforce clear separation and prevent mis-pairing.
    const registeredGithubApps = this.store.all("SELECT id,credentials,scope_owner_id FROM accounts WHERE type='github_app'");
    const clientIdOwner = new Map<string, string>();
    for (const row of registeredGithubApps) {
      const oauthId = this.store.secrets.open(row.credentials, `account:${row.id}`).oauth_client_id;
      if (typeof oauthId === 'string' && oauthId.trim()) clientIdOwner.set(oauthId.trim(), String(row.id));
    }

    let id = '';
    let secret = '';
    let accountId: string | null = null;
    let secretRevoked = false;

    if (nextType === 'oauth_app') {
      if (input.client_id === undefined) {
        id = oldType === 'oauth_app' ? old.client_id : '';
      } else if (typeof input.client_id === 'string') {
        id = input.client_id.trim();
      } else {
        return fail(400, 'invalid_github_client_id');
      }
      if (id && !/^[a-zA-Z0-9._-]{1,200}$/.test(id)) return fail(400, 'invalid_github_client_id');
      secret = input.revoke_secret
        ? ''
        : suppliedSecret || (oldType === 'oauth_app' && id && id === old.client_id ? old.client_secret : '');
      secretRevoked = Boolean(input.revoke_secret);
      if (input.enabled && (/^Iv/.test(id) || clientIdOwner.has(id))) return fail(400, 'github_login_oauth_app_required');
      if (input.enabled && (!id || !secret)) return fail(400, !id ? 'github_client_id_required' : 'github_login_secret_required');
    } else {
      let requestedAccountId: string | null = null;
      if (input.account_id === undefined) {
        requestedAccountId = oldType === 'github_app' && old.account_id ? String(old.account_id) : null;
      } else if (input.account_id === null || input.account_id === '') {
        requestedAccountId = null;
      } else if (typeof input.account_id === 'string') {
        requestedAccountId = input.account_id.trim() || null;
      } else {
        return fail(400, 'invalid_github_login_configuration');
      }
      if (input.enabled && !requestedAccountId) return fail(400, 'github_login_account_required');

      const account = requestedAccountId
        ? this.store.get("SELECT * FROM accounts WHERE id=? AND type='github_app'", requestedAccountId)
        : undefined;
      if (requestedAccountId && !account) {
        if (input.enabled) return fail(404, 'github_app_not_found');
        // Allowing explicit disable on a legacy config whose account no longer exists.
        requestedAccountId = null;
      }
      if (account?.scope_owner_id) return fail(409, 'org_scoped_app_not_allowed');

      const accountSecrets = account ? this.store.secrets.open(account.credentials, `account:${account.id}`) : {};
      if (input.enabled && account && !accountSecrets.private_key) return fail(409, 'github_credentials_missing');

      accountId = account ? String(account.id) : null;
      const accountClientId = typeof accountSecrets.oauth_client_id === 'string' ? accountSecrets.oauth_client_id.trim() : '';
      const accountClientSecret = typeof accountSecrets.oauth_client_secret === 'string' ? accountSecrets.oauth_client_secret.trim() : '';
      const sameApp = Boolean(accountId && oldType === 'github_app' && old.account_id === accountId);

      let suppliedClientId: string | undefined;
      if (input.client_id !== undefined) {
        if (typeof input.client_id !== 'string') return fail(400, 'invalid_github_client_id');
        suppliedClientId = input.client_id.trim();
      }
      if (accountClientId) {
        if (suppliedClientId && suppliedClientId !== accountClientId) return fail(400, 'github_login_client_id_mismatch');
        id = accountClientId;
      } else {
        id = suppliedClientId !== undefined ? suppliedClientId : (sameApp ? old.client_id : '');
      }
      if (id && !/^[a-zA-Z0-9._-]{1,200}$/.test(id)) return fail(400, 'invalid_github_client_id');
      if (input.enabled && id) {
        if (/^Ov/.test(id)) return fail(400, 'github_login_github_app_client_id_invalid');
        const matchedOwner = clientIdOwner.get(id);
        if (matchedOwner && matchedOwner !== accountId) return fail(400, 'github_login_client_id_mismatch');
      }

      if (input.revoke_secret) {
        secret = '';
        secretRevoked = true;
      } else if (suppliedSecret) {
        secret = suppliedSecret;
        secretRevoked = false;
      } else if (sameApp && id && id === old.client_id && old.client_secret) {
        secret = old.client_secret;
        secretRevoked = false;
      } else if (accountClientSecret && id && id === accountClientId && !(sameApp && old.secret_revoked)) {
        secret = accountClientSecret;
        secretRevoked = false;
      } else {
        secret = '';
        secretRevoked = Boolean(sameApp && old.secret_revoked);
      }

      if (input.enabled && (!id || !secret)) return fail(400, !id ? 'github_client_id_required' : 'github_login_secret_required');
    }

    // GitHub login needs an HTTPS (or loopback) callback; saving a disabled configuration never fails on the address.
    const callback = this.entry || requestOrigin;
    const config: Configuration = {
      enabled: input.enabled,
      client_id: id,
      client_secret: secret,
      account_id: accountId,
      application_type: nextType,
      admin_origin: input.enabled ? loginOrigin(callback) : usableOrigin(callback) || this.savedOrigin || '',
      ...(secretRevoked ? { secret_revoked: true } : {}),
    };

    this.store.transaction(() => {
      this.store.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, this.store.secrets.seal(config, key));
      const credentialsChanged =
        old.client_id !== id
        || oldType !== nextType
        || (nextType === 'github_app' && (old.account_id || null) !== (config.account_id || null))
        || !config.enabled;
      invalidateGithubLogins(this.store, credentialsChanged);
      this.store.audit(user.id, config.enabled ? 'github_login.configured' : 'github_login.disabled', config.account_id || 'system');
    });
    return this.view(requestOrigin);
  }
}
