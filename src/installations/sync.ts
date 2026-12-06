import type { Store, Row } from '../storage/database.js';
import { HttpError, fail, type Json } from '../core/security.js';
import { appEvents, appJwt, appPermissions, missingEvents, missingPermissions } from '../github/client.js';
import { appBucket, installationBucket, observeAll, rateLimitView, userBucket, type Bucket } from '../github/rate-limits.js';
import { GithubPacerBlockedError, GithubPacerDeferredError } from '../github/pacer.js';
import { GithubGatewayNetworkError, storeGithubGateway } from '../github/gateway.js';
import { dropUninstalledIntegrations } from '../projects/integrations.js';
import { recordAccountActor } from '../github/mentions.js';
import { appGaps } from '../app/access.js';
import { appSettingsUrl, rememberAppSettings } from '../app/github-links.js';
import { installationRef, accountRef } from './archive.js';
import { assertSyncClaim, claimInstallationSync, commitInstallationProjection, finishInstallationSync, validateInstallation, type SyncClaim } from './projection.js';

// Installation scope: which repositories each account can see on GitHub. Seeing a repository never registers or
// enables it; an administrator starts it in the console, and can disable it again.
interface Installed { repository_id: string; installation_id: string | null; full_name: string; owner_id: string; owner_login: string; private: boolean; permissions: string | null; events: string | null }
export type PermissionGap = ReturnType<typeof missingPermissions>;
// GitHub's answer, read just now, on whether an account still reaches a repository. 'gone': no access at all;
// 'limited': still reachable, with less than the bot needs; 'full': reachable with everything it needs.
export interface Access { state: 'gone' | 'limited' | 'full'; reason: string; missing: PermissionGap }
const gone = (reason: string): Access => ({ state: 'gone', reason, missing: [] });
const reachable = (missing: PermissionGap): Access => ({ state: missing.length ? 'limited' : 'full', reason: missing.length ? 'permissions_insufficient' : 'accessible', missing });
export const PERMISSIONS_FRESH_MS = 10 * 60_000;

const granted = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? JSON.stringify(value) : null;
// What the account was granted against what the bot needs; null while the grant has not been read. An App compares the
// installation's permissions with appPermissions. A bot account works through its own role, so anything below write is short.
export function permissionGap(accountType: string, value: string | null): PermissionGap | null {
  let grant: unknown; try { grant = value ? JSON.parse(value) : null; } catch { return null; }
  if (!grant || typeof grant !== 'object') return null;
  if (accountType === 'github_app') return missingPermissions(grant);
  const role = grant as Record<string, unknown>;
  if (role.admin === true || role.maintain === true || role.push === true) return [];
  return [{ permission: 'repository_role', required: 'write', current: role.triage === true ? 'triage' : role.pull === true ? 'read' : null }];
}
function installed(repo: Json, installationId: string | null, permissions?: unknown, events?: unknown): Installed | null {
  const owner = repo.owner as Json | undefined;
  if (!/^[1-9]\d*$/.test(String(repo.id || '')) || !/^[\w.-]+\/[\w.-]+$/.test(String(repo.full_name || '')) || !/^[1-9]\d*$/.test(String(owner?.id || ''))) return null;
  return { repository_id: String(repo.id), installation_id: installationId, full_name: String(repo.full_name), owner_id: String(owner!.id),
    owner_login: String(owner!.login || ''), private: repo.private === true, permissions: granted(permissions), events: Array.isArray(events) ? JSON.stringify(events) : null };
}
// A listing without permissions (an event that does not carry them) keeps the grant read before.
function upsert(store: Store, accountId: string, rows: Installed[], now: string): void {
  // `hidden` is never in the UPDATE list, so a sync keeps a row hidden. A row first seen for another account of a hidden
  // repository is born hidden too, so syncing can never pull the repository back into the visible list.
  for (const r of rows) store.run(`INSERT INTO installed_repositories(account_id,repository_id,installation_id,full_name,owner_id,owner_login,private,installed,synced_at,permissions,events,permissions_at,hidden)
    VALUES(?,?,?,?,?,?,?,1,?,?,?,?,(SELECT COALESCE(MAX(hidden),0) FROM installed_repositories WHERE repository_id=?))
    ON CONFLICT(account_id,repository_id) DO UPDATE SET installation_id=excluded.installation_id,full_name=excluded.full_name,
    owner_id=excluded.owner_id,owner_login=excluded.owner_login,private=excluded.private,installed=1,synced_at=excluded.synced_at,
    permissions=coalesce(excluded.permissions,installed_repositories.permissions),
    events=coalesce(excluded.events,installed_repositories.events),
    permissions_at=CASE WHEN excluded.permissions IS NULL THEN installed_repositories.permissions_at ELSE excluded.permissions_at END`,
  accountId, r.repository_id, r.installation_id, r.full_name, r.owner_id, r.owner_login, Number(r.private), now, r.permissions, r.events, r.permissions ? now : null, r.repository_id);
}
function grantInstallation(store: Store, accountId: string, installationId: string, permissions: unknown, events: unknown, now: string): void {
  const value = granted(permissions), subscribed = Array.isArray(events) ? JSON.stringify(events) : null;
  if (value) store.run('UPDATE installed_repositories SET permissions=?,events=coalesce(?,events),permissions_at=? WHERE account_id=? AND installation_id=?', value, subscribed, now, accountId, installationId);
}

// Applied inside the signed delivery's transaction. Returns whether a full sync should follow.
export function recordInstallationEvent(store: Store, accountId: string, event: string, payload: Json): boolean {
  if (event !== 'installation' && event !== 'installation_repositories') return false;
  const accountRow = store.get('SELECT scope_owner_id FROM accounts WHERE id=?', accountId);
  const scopeOwnerId = accountRow?.scope_owner_id ? String(accountRow.scope_owner_id) : null;
  const installation = payload.installation as Json | undefined, account = installation?.account as Json | undefined;
  const installationOwnerId = account?.id ? String(account.id) : null;
  if (scopeOwnerId && installationOwnerId !== scopeOwnerId) return false;
  const installationId = installation?.id ? String(installation.id) : null, now = new Date().toISOString();
  // Repository items in these events carry no owner; it is the installation account. The installation object carries
  // what it currently grants, which applies to every repository it covers.
  const rows = (list: unknown) => (Array.isArray(list) ? list : [])
    .map(r => installed({ ...(r as Json), owner: account }, installationId, installation?.permissions, installation?.events))
    .filter((r): r is Installed => !!r && (!scopeOwnerId || r.owner_id === scopeOwnerId));
  if (installationId) grantInstallation(store, accountId, installationId, installation?.permissions, installation?.events, now);
  if (event === 'installation_repositories') {
    upsert(store, accountId, rows(payload.repositories_added), now);
    for (const r of Array.isArray(payload.repositories_removed) ? payload.repositories_removed : [])
      store.run('UPDATE installed_repositories SET installed=0 WHERE account_id=? AND repository_id=?', accountId, String((r as Json)?.id || ''));
  } else if (['created', 'new_permissions_accepted', 'unsuspend'].includes(String(payload.action))) upsert(store, accountId, rows(payload.repositories), now);
  else if (['deleted', 'suspend'].includes(String(payload.action)) && installationId)
    store.run('UPDATE installed_repositories SET installed=0 WHERE account_id=? AND installation_id=?', accountId, installationId);
  // A repository that left every installation is no longer checked, so its cached status would stay stale for good.
  dropUninstalledIntegrations(store);
  return true;
}

export class InstallationSync {
  private readonly running = new Map<string, Promise<Json>>();
  private readonly leases = new Map<string, SyncClaim>();
  private timer?: ReturnType<typeof setInterval>;
  // The rate-limit window each credential in use counts against, so every response here updates it too.
  private readonly windows = new Map<string, Bucket>();
  onSynced?: (accountId: string) => void;
  constructor(readonly store: Store, readonly apiUrl = 'https://api.github.com') {}
  start(): void {
    if (this.timer) return;
    void this.drain();
    this.timer = setInterval(() => void this.drain(), 1000); this.timer.unref();
  }
  async close(): Promise<void> { clearInterval(this.timer); this.timer = undefined; await Promise.allSettled(this.running.values()); }
  async drain(): Promise<void> {
    for (const job of this.store.all(`SELECT j.account_id FROM installation_sync_jobs j JOIN accounts a ON a.id=j.account_id
      WHERE (j.state IN ('pending','retry') AND j.next_attempt<=?) OR (j.state='running' AND j.lease_until<=?)`, Date.now(), Date.now()))
      this.schedule(String(job.account_id));
  }
  private keep(token: string, bucket: Bucket): string { if (this.windows.size > 500) this.windows.clear(); if (token) this.windows.set(token, bucket); return token; }
  private appToken(account: Row, secrets: Json): string { return this.keep(appJwt(String(account.app_id), String(secrets.private_key)), appBucket(account.id)); }
  // A Token account's window is its GitHub user's, named by the login so the console can say whose it is. GET /user counts
  // against that window, so it is sent only while no login is stored; tasks read the user each hour and keep it current.
  private async userToken(account: Row, secrets: Json): Promise<string> {
    const stored = this.store.get("SELECT owner FROM github_rate_limits WHERE bucket=? AND owner IS NOT NULL LIMIT 1", 'user:' + account.id)?.owner;
    const token = this.keep(String(secrets.token), userBucket(account.id, stored));
    if (stored) {
      recordAccountActor(this.store, String(account.id), String(stored));
      return token;
    }
    const user = await this.request('/user', token).catch(() => null);
    if (user?.login) {
      recordAccountActor(this.store, String(account.id), String(user.login), user.id ? String(user.id) : '');
      return this.keep(token, userBucket(account.id, String(user.login)));
    }
    return token;
  }
  private installationToken(account: Row, installation: Json, access: Json): string {
    return this.keep(String(access.token || ''), installationBucket(account.id, String(installation.id), (installation.account as Json | undefined)?.login ? String((installation.account as Json).login) : null));
  }
  schedule(accountId: string): void { void this.sync(accountId).catch(() => {}); }
  async syncAll(): Promise<Json[]> {
    const results: Json[] = [];
    for (const account of this.store.all('SELECT id FROM accounts ORDER BY created_at'))
      results.push(await this.sync(account.id).catch(error => ({ account_id: account.id, error: (error as Error).message })));
    return results;
  }
  sync(accountId: string): Promise<Json> {
    const current = this.running.get(accountId); if (current) return current;
    const claim = claimInstallationSync(this.store, accountId);
    if (!claim) return Promise.resolve({ account_id: accountId, status: 'sync_running' });
    this.leases.set(accountId, claim);
    const run = this.run(accountId, claim).then(result => { finishInstallationSync(this.store, claim); return result; }, error => {
      finishInstallationSync(this.store, claim, error); throw error;
    }).finally(() => { this.running.delete(accountId); this.leases.delete(accountId); });
    this.running.set(accountId, run); return run;
  }
  private async send(path: string, token: string, method = 'GET', body?: Json): Promise<Response> {
    for (const claim of this.leases.values()) this.store.run('UPDATE installation_sync_jobs SET lease_until=? WHERE account_id=? AND lease_token=?', Date.now() + 60_000, claim.accountId, claim.token);
    const window = this.windows.get(token);
    try {
      const { response } = await storeGithubGateway(this.store).request({
        apiUrl: this.apiUrl,
        method,
        path,
        token,
        bucket: window,
        body,
        timeoutMs: 30000,
        // Preserve explicit admin probes (`/rate_limit` & manual sync) without skipping quota recording.
        checkBlocked: false,
        observeRateLimit: !!window,
        recordRefusal: !!window,
      });
      return response;
    } catch (error) {
      if (error instanceof GithubPacerDeferredError || error instanceof GithubPacerBlockedError) throw new Error('github_rate_limited');
      if (error instanceof GithubGatewayNetworkError) throw new Error('github_unavailable');
      throw error;
    }
  }
  // GET /rate_limit reports every window of a credential without counting against them; a failure keeps the last report.
  private async window(token: string): Promise<void> {
    const bucket = this.windows.get(token); if (!bucket) return;
    const value = await this.request('/rate_limit', token).catch(() => null); if (value) observeAll(this.store, bucket, value);
  }
  // Reads an account's windows now: the App's own and each installation's, with a metadata token revoked afterwards, or
  // the bot account's. Installations are read one after another; suspended ones have no window to read.
  async probe(accountId: string): Promise<Json> {
    const account = this.store.get('SELECT * FROM accounts WHERE id=?', accountId); if (!account) return fail(404, 'account_not_found');
    const secrets = this.store.secrets.open(account.credentials, `account:${account.id}`);
    try {
      if (account.type === 'github_app') {
        if (!secrets.private_key) throw new Error('github_credentials_missing');
        const scopeOwnerId = account.scope_owner_id ? String(account.scope_owner_id) : null;
        const jwt = this.appToken(account, secrets); await this.window(jwt);
        for (const installation of await this.pages('/app/installations', jwt)) {
          if (installation.suspended_at) continue;
          if (scopeOwnerId && String((installation.account as Json | undefined)?.id ?? '') !== scopeOwnerId) continue;
          const token = this.installationToken(account, installation, await this.request(`/app/installations/${installation.id}/access_tokens`, jwt, 'POST', { permissions: { metadata: 'read' } }));
          await this.window(token); await storeGithubGateway(this.store).revokeToken(this.apiUrl, token, { bucket: this.windows.get(token) }).catch(() => false);
        }
      } else {
        if (!secrets.token) throw new Error('github_credentials_missing');
        await this.window(await this.userToken(account, secrets));
      }
    } catch (error) {
      const code = (error as Error).message;
      return fail(code === 'github_credentials_missing' ? 409 : 502, /^[a-z_0-9]+$/.test(code) ? code : 'github_unavailable');
    }
    return rateLimitView(this.store);
  }
  private async request(path: string, token: string, method = 'GET', body?: Json): Promise<any> {
    const response = await this.send(path, token, method, body);
    if (!response.ok) throw new Error('github_http_' + response.status);
    return response.json();
  }
  private async pages(path: string, token: string, key?: string): Promise<Json[]> {
    const rows: Json[] = []; let total: number | undefined;
    for (let page = 1; page <= 100; page++) {
      const value = await this.request(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, token), list = key ? value?.[key] : value;
      if (!Array.isArray(list)) throw new Error('github_invalid_page');
      if (key && value.total_count !== undefined) {
        if (!Number.isSafeInteger(value.total_count) || value.total_count < 0 || total !== undefined && total !== value.total_count) throw new Error('github_incomplete_page');
        total = value.total_count;
      }
      rows.push(...list); if (list.length < 100) {
        if (total !== undefined && rows.length !== total) throw new Error('github_incomplete_page');
        return rows;
      }
    }
    throw new Error('github_pagination_limit');
  }
  // Global settings check only the App definition. Installation grants are reported on repository rows and after a sync.
  async permissions(accountId: string): Promise<Json> {
    const account = this.store.get('SELECT * FROM accounts WHERE id=?', accountId); if (!account) return fail(404, 'account_not_found');
    if (account.type !== 'github_app') return fail(409, 'github_app_required');
    const secrets = this.store.secrets.open(account.credentials, `account:${account.id}`); if (!secrets.private_key) return fail(409, 'github_credentials_missing');
    const jwt = this.appToken(account, secrets);
    let app: any;
    try { app = await this.request('/app', jwt); }
    catch (error) { return fail(502, /^[a-z_0-9]+$/.test((error as Error).message) ? (error as Error).message : 'github_unavailable'); }
    if (typeof app?.slug === 'string' && app.slug.trim()) recordAccountActor(this.store, accountId, `${app.slug.trim()}[bot]`);
    rememberAppSettings(this.store, accountId, app);
    const owner = app.owner as Json | undefined, settings = appSettingsUrl(app) + '/permissions';
    const appMissing = missingPermissions(app.permissions), appEventsMissing = missingEvents(app.events), gaps = appGaps(app.permissions, app.events);
    // What only some features need beyond the baseline; reported alongside, without failing the baseline check.
    const featureGaps = gaps.filter(gap => gap.kind === 'permission' ? !appMissing.some(item => item.permission === gap.name) : !appEventsMissing.includes(gap.name));
    return { required: appPermissions, required_events: appEvents, app: { slug: String(app.slug || ''), owner: String(owner?.login || ''), missing: appMissing, missing_events: appEventsMissing,
      gaps, feature_gaps: featureGaps, settings_url: settings }, ok: !appMissing.length && !appEventsMissing.length };
  }
  // Asked before a project is deleted, because the list's flags may be stale. 'gone' covers a deleted repository, one no
  // longer in the installation (even when it is public and anyone can still read it), a suspended or missing installation,
  // and a read answered with 404 or 403. Anything uncertain (GitHub unreachable, missing credentials, a rate limit or an
  // unexpected answer) throws instead of answering.
  async access(accountId: string, repositoryId: string): Promise<Access> {
    const account = this.store.get('SELECT * FROM accounts WHERE id=?', accountId); if (!account) return fail(404, 'account_not_found');
    const secrets = this.store.secrets.open(account.credentials, `account:${account.id}`);
    try { return account.type === 'github_app' ? await this.appAccess(account, secrets, repositoryId) : await this.botAccess(account, secrets, repositoryId); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      const code = (error as Error).message;
      return fail(code === 'github_credentials_missing' ? 409 : 502, /^[a-z_0-9]+$/.test(code) ? code : 'github_unavailable');
    }
  }
  private async read(repositoryId: string, token: string): Promise<'ok' | 'repository_not_found' | 'repository_forbidden'> {
    const response = await this.send('/repositories/' + repositoryId, token);
    if (response.ok) { if (String((await response.json())?.id) !== repositoryId) throw new Error('github_invalid_response'); return 'ok'; }
    if (response.status === 404) return 'repository_not_found';
    // GitHub also answers a rate limit with 403; that says nothing about access.
    const limited = response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after');
    if (response.status === 403 && !limited) return 'repository_forbidden';
    throw new Error(response.status === 403 || response.status === 429 ? 'github_rate_limited' : 'github_http_' + response.status);
  }
  private async appAccess(account: Row, secrets: Json, repositoryId: string): Promise<Access> {
    if (!secrets.private_key) throw new Error('github_credentials_missing');
    const scopeOwnerId = account.scope_owner_id ? String(account.scope_owner_id) : null;
    const jwt = this.appToken(account, secrets), installations = await this.pages('/app/installations', jwt);
    // An App is installed at most once per GitHub account: the owner's installation, or the one the repository was last listed in.
    const seen = this.store.all('SELECT installation_id,owner_id FROM installed_repositories WHERE account_id=? AND repository_id=?', account.id, repositoryId);
    const owners = new Set([this.store.get('SELECT owner_id FROM repositories WHERE id=?', repositoryId)?.owner_id, ...seen.map(r => r.owner_id)].filter(Boolean).map(String));
    if (scopeOwnerId && owners.size > 0 && !owners.has(scopeOwnerId)) return gone('installation_missing');
    const ids = new Set(seen.map(r => String(r.installation_id || '')).filter(Boolean));
    const candidates = installations.filter(i => {
      const targetOwner = String((i.account as Json | undefined)?.id ?? '');
      if (scopeOwnerId && targetOwner !== scopeOwnerId) return false;
      return ids.has(String(i.id)) || owners.has(targetOwner);
    });
    if (!candidates.length) return gone('installation_missing');
    for (const installation of candidates.filter(i => !i.suspended_at)) {
      const access = await this.request(`/app/installations/${installation.id}/access_tokens`, jwt, 'POST', { permissions: { metadata: 'read' } });
      const token = this.installationToken(account, installation, access); if (!token) throw new Error('github_token_missing');
      // Membership comes from the installation's own listing: an installation token can still read a public repository it does not cover.
      if (!(await this.pages('/installation/repositories', token, 'repositories')).some(r => String(r.id) === repositoryId)) continue;
      const read = await this.read(repositoryId, token);
      return read === 'ok' ? reachable(missingPermissions(installation.permissions)) : gone(read);
    }
    return gone(candidates.every(i => i.suspended_at) ? 'installation_suspended' : 'repository_not_in_installation');
  }
  private async botAccess(account: Row, secrets: Json, repositoryId: string): Promise<Access> {
    if (!secrets.token) throw new Error('github_credentials_missing');
    const token = this.keep(String(secrets.token), userBucket(account.id)), read = await this.read(repositoryId, token); if (read !== 'ok') return gone(read);
    // A public repository stays readable to anyone; only the account's own listing says whether it still has access.
    const row = (await this.pages('/user/repos', token)).find(r => String(r.id) === repositoryId);
    return row ? reachable(permissionGap('bot_account', granted(row.permissions)) || []) : gone('repository_not_in_installation');
  }
  // Re-reads permissions and events without relisting repositories; suspended installations lose their active grants.
  async refreshPermissions(): Promise<Json[]> {
    const errors: Json[] = [];
    for (const account of this.store.all('SELECT * FROM accounts ORDER BY created_at')) {
      try {
        // App permission reads and repository snapshots share the same generation fence.
        if (account.type === 'github_app') { await this.sync(account.id); continue; }
        const secrets = this.store.secrets.open(account.credentials, `account:${account.id}`), now = new Date().toISOString();
        if (!secrets.token) throw new Error('github_credentials_missing');
        const repos = await this.pages('/user/repos', this.keep(String(secrets.token), userBucket(account.id)));
        this.store.transaction(() => { for (const repo of repos) { const value = granted(repo.permissions);
          if (value) this.store.run('UPDATE installed_repositories SET permissions=?,permissions_at=? WHERE account_id=? AND repository_id=?', value, now, account.id, String(repo.id)); } });
      } catch (error) { errors.push({ account_id: account.id, error: /^[a-z_0-9]+$/.test((error as Error).message) ? (error as Error).message : 'github_unavailable' }); }
    }
    return errors;
  }
  private async run(accountId: string, claim: SyncClaim): Promise<Json> {
    const account = this.store.get('SELECT * FROM accounts WHERE id=?', accountId); if (!account) throw new Error('account_not_found');
    const expected = new Map(this.store.all("SELECT ref,revision FROM github_installations WHERE github_host='github.com' AND app_id=?", String(account.app_id)).map(row => [row.ref, row.revision]));
    const secrets = this.store.secrets.open(account.credentials, `account:${account.id}`), rows: Installed[] = [], installations: Json[] = [], snapshots: Json[] = [];
    const scopeOwnerId = account.scope_owner_id ? String(account.scope_owner_id) : null;
    try {
      if (account.type === 'github_app') {
        if (!secrets.private_key) throw new Error('github_credentials_missing');
        const jwt = this.appToken(account, secrets); await this.window(jwt);
        for (let installation of await this.pages('/app/installations', jwt)) {
          validateInstallation(installation, String(account.app_id));
          if (scopeOwnerId && String((installation.account as Json | undefined)?.id ?? '') !== scopeOwnerId) continue;
          const previous = this.store.get('SELECT status FROM github_installations WHERE ref=?', installationRef(accountRef(account, String(installation.id))));
          if (previous?.status === 'suspended' && !installation.suspended_at) {
            const reread = await this.request(`/app/installations/${installation.id}`, jwt);
            validateInstallation(reread, String(account.app_id));
            if (String(reread.id) !== String(installation.id)) throw new Error('github_invalid_installation');
            installation = reread;
          }
          snapshots.push(installation);
          if (installation.suspended_at || previous?.status === 'deleted') continue;
          installations.push({ id: String(installation.id), account: String((installation.account as Json | undefined)?.login || ''),
            missing: missingPermissions(installation.permissions), missing_events: missingEvents(installation.events), gaps: appGaps(installation.permissions, installation.events) });
          // A metadata-only token is enough to list the installation's repositories; its window is the installation's.
          const token = this.installationToken(account, installation, await this.request(`/app/installations/${installation.id}/access_tokens`, jwt, 'POST', { permissions: { metadata: 'read' } }));
          if (!token) throw new Error('github_token_missing');
          try {
            for (const repo of await this.pages('/installation/repositories', token, 'repositories')) {
              const row = installed(repo, String(installation.id), installation.permissions, installation.events);
              if (!row || row.owner_id !== String((installation.account as Json).id) || rows.some(r => r.repository_id === row.repository_id)) throw new Error('github_invalid_repository');
              if (scopeOwnerId && row.owner_id !== scopeOwnerId) continue;
              rows.push(row);
            }
            await this.window(token);
          } finally { await storeGithubGateway(this.store).revokeToken(this.apiUrl, token, { bucket: this.windows.get(token) }).catch(() => false); this.windows.delete(token); }
        }
      } else {
        if (!secrets.token) throw new Error('github_credentials_missing');
        const token = await this.userToken(account, secrets);
        for (const repo of await this.pages('/user/repos', token)) {
          const row = installed(repo, null, repo.permissions);
          if (row && (!scopeOwnerId || row.owner_id === scopeOwnerId)) rows.push(row);
        }
        await this.window(token);
      }
    } catch (error) {
      const code = /^[a-z_0-9]+$/.test((error as Error).message) ? (error as Error).message : 'sync_failed';
      this.store.run(`INSERT INTO installation_syncs(account_id,synced_at,error,repositories) VALUES(?,NULL,?,NULL)
        ON CONFLICT(account_id) DO UPDATE SET error=excluded.error`, accountId, code);
      throw new Error(code);
    }
    const now = new Date().toISOString();
    this.store.transaction(() => {
      assertSyncClaim(this.store, claim);
      // Distinct credential configurations can point at the same App; account-level jobs alone cannot fence those races.
      if (account.type === 'github_app' && this.store.all("SELECT ref,revision FROM github_installations WHERE github_host='github.com' AND app_id=?", String(account.app_id))
        .some(row => expected.get(row.ref) !== row.revision)) throw new Error('github_installation_sync_superseded');
      this.store.run('UPDATE installed_repositories SET installed=0 WHERE account_id=?', accountId);
      upsert(this.store, accountId, rows, now);
      // A full listing is authoritative: anything not seen is no longer installed. Enabled repositories stay as they are.
      if (account.type === 'github_app') commitInstallationProjection(this.store, account, snapshots, rows, now);
      dropUninstalledIntegrations(this.store);
      this.store.run(`INSERT INTO installation_syncs VALUES(?,?,NULL,?) ON CONFLICT(account_id) DO UPDATE SET synced_at=excluded.synced_at,error=NULL,
        repositories=excluded.repositories`, accountId, now, rows.length);
    });
    // App definition failures must not discard a successfully synchronized repository list.
    const app = account.type === 'github_app' ? await this.permissions(accountId).then(report => report.app).catch(() => ({ error: 'app_check_failed' })) : null;
    if (account.type === 'github_app') { try { this.onSynced?.(accountId); } catch {} }
    return { account_id: accountId, repositories: rows.length, synced_at: now, installations, app };
  }
}
