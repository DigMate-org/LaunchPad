import { InstallationArchive, installationSnapshot, installationRef, queueInstallationSync, installationExecutionDenied, type InstallationIdentity } from '../installations/archive.js';
import { PERMISSIONS_FRESH_MS, permissionGap, type InstallationSync } from '../installations/sync.js';
import { projectActivityColumns, projectActivityJoin } from './project-activity.js';
import { projectListPage } from './project-list.js';
import type { Store, Row } from '../storage/database.js';
import { type Actor, superAdmin } from './auth.js';
import { boardStatus, independentBoardOrigin, setRepositoryBoardVisibility } from '../public-board/state.js';
import { fail, fields, text, type Json } from '../core/security.js';
import { missingEvents } from '../github/client.js';
import { rateLimitView } from '../github/rate-limits.js';
import { accessGaps } from './access.js';
import { pendingInstalledRepositories } from '../identity/github-status.js';
import { identityProjection, markRepositoryMemberCacheDirty } from '../identity/storage.js';
import { requestedCeiling, trustCeiling, trustedOrganization, trustOrganization } from './trusted-organizations.js';
import { adoptOnboardingUsage } from '../management/storage.js';
import { covers, projectCeiling, setCeiling } from '../projects/ceiling.js';
import { activateActions } from '../actions/storage.js';
import { accountHasCredentials, allRepositoryAccountCandidates } from './account-switch.js';
import { accountMatchesOwner } from './account-scope.js';
import { githubConnectionsView } from './github-connections.js';
import { accountAppPermissionsUrl } from './github-links.js';

export { InstallationSync, PERMISSIONS_FRESH_MS, permissionGap, recordInstallationEvent, type Access, type PermissionGap } from '../installations/sync.js';

// Listing, starting and disabling need only the database; a full sync needs the configured GitHub client.
export async function installationApi(store: Store, sync: InstallationSync | undefined, user: Actor, method: string, url: URL, input: Json, identity?: InstallationIdentity): Promise<Json | undefined> {
  const path = url.pathname, check = /^\/api\/accounts\/([^/]+)\/permissions$/.exec(path);
  if (check && method === 'GET') { superAdmin(user); if (!sync) return fail(503, 'sync_not_configured'); return sync.permissions(check[1]!); }
  // Unified super-admin GitHub connections topology (Bot/App -> Organization/Installation -> Repository).
  if (path === '/api/github/connections' && method === 'GET') { superAdmin(user); return githubConnectionsView(store); }
  const accountSync = /^\/api\/accounts\/([^/]+)\/sync$/.exec(path);
  if (accountSync && method === 'POST') {
    superAdmin(user);
    fields(input, []);
    if (!sync) return fail(503, 'sync_not_configured');
    const accountId = accountSync[1]!;
    if (!store.get('SELECT id FROM accounts WHERE id=?', accountId)) return fail(404, 'account_not_found');
    try {
      const result = await sync.sync(accountId);
      return { result, ...githubConnectionsView(store) };
    } catch (error) {
      const code = (error as Error).message;
      return fail(code === 'github_credentials_missing' ? 409 : 502, /^[a-z_0-9]+$/.test(code) ? code : 'sync_failed');
    }
  }
  // GitHub's request windows per App, installation (organization) and bot account, as last reported; probe reads them now.
  if (path === '/api/github/rate-limits' && method === 'GET') { superAdmin(user); return rateLimitView(store); }
  const probe = /^\/api\/accounts\/([^/]+)\/rate-limits\/probe$/.exec(path);
  if (probe && method === 'POST') { superAdmin(user); fields(input, []); if (!sync) return fail(503, 'sync_not_configured'); return sync.probe(probe[1]!); }
  if (!path.startsWith('/api/installations')) return undefined;
  const start = /^\/api\/installations\/([1-9]\d*)\/activate$/.exec(path);
  if (start && method === 'POST' && user.role !== 'super_admin') return selfStart(store, user, start[1]!, input);
  if (user.role !== 'super_admin' && identity && user.context) {
    const match = /^\/api\/installations\/archive\/([^/]+)\/([1-9]\d*)\/([1-9]\d*)(?:\/(repositories|sync))?$/.exec(path);
    if (!match) return fail(403, 'installation_forbidden');
    const archive = new InstallationArchive(store, identity), ref = { github_host: match[1]!, app_id: match[2]!, installation_id: match[3]! };
    // The server passes a session reference through a scoped adapter, never from request parameters.
    const sessionRef = user.context.request_id;
    if (method === 'GET') return match[4] === 'repositories' ? archive.listInstallationRepositories(sessionRef, ref) : { installation: await archive.getInstallationSnapshot(sessionRef, ref) };
    if (method === 'POST' && match[4] === 'sync') { fields(input, []); return archive.requestInstallationSync(sessionRef, ref); }
    return fail(404, 'not_found');
  }
  superAdmin(user);
  if (path === '/api/installations/archive' && method === 'GET') return { contract_version: 1,
    installations: store.all('SELECT ref FROM github_installations ORDER BY ref').map(row => installationSnapshot(store, row.ref)) };
  const archive = /^\/api\/installations\/archive\/([^/]+)\/([1-9]\d*)\/([1-9]\d*)(?:\/(repositories|events|sync))?$/.exec(path);
  if (archive) {
    const ref = installationRef({ github_host: archive[1]!, app_id: archive[2]!, installation_id: archive[3]! });
    const snapshot = installationSnapshot(store, ref); if (!snapshot) return fail(404, 'installation_not_found');
    if (!archive[4] && method === 'GET') return { installation: snapshot };
    if (archive[4] === 'repositories' && method === 'GET') return { contract_version: 1,
      repositories: store.all('SELECT repository_id,full_name,owner_id,owner_login,private,present,last_success_at FROM installation_repositories WHERE installation_ref=? ORDER BY repository_id', ref) };
    if (archive[4] === 'events' && method === 'GET') return { contract_version: 1,
      events: store.all(`SELECT id,delivery_id,event,action,signature_verified,received_at,payload_hash,sender,requester,evidence_type,result,revision
        FROM installation_events WHERE installation_ref=? ORDER BY rowid DESC LIMIT 100`, ref).map(r => ({ ...r, sender: JSON.parse(r.sender), requester: JSON.parse(r.requester) })) };
    if (archive[4] === 'sync' && method === 'POST') { fields(input, []); const row = store.get('SELECT account_id FROM github_installations WHERE ref=?', ref)!;
      if (!store.get('SELECT 1 FROM accounts WHERE id=?', row.account_id)) return fail(409, 'installation_credentials_missing');
      return store.transaction(() => ({ contract_version: 1, status: 'pending', generation: queueInstallationSync(store, row.account_id) })); }
    return fail(404, 'not_found');
  }
  if (path === '/api/installations' && method === 'GET') return list(store, url);
  const board = /^\/api\/installations\/([1-9]\d*)\/board$/.exec(path);
  if (board && method === 'PATCH') {
    fields(input, ['enabled']);
    if (typeof input.enabled !== 'boolean') return fail(400, 'invalid_board_enabled');
    return { board: setRepositoryBoardVisibility(store, board[1]!, input.enabled, user.id) };
  }
  if (path === '/api/installations/hidden' && method === 'GET') return hiddenList(store, url);
  if (path === '/api/installations/sync' && method === 'POST') { fields(input, []); if (!sync) return fail(503, 'sync_not_configured'); const results = await sync.syncAll(); return { results, ...list(store) }; }
  // The list asks for this when it opens with stale grants and swaps only the permission badges with the answer.
  if (path === '/api/installations/permissions/check' && method === 'POST') {
    fields(input, []); if (!sync) return fail(503, 'sync_not_configured'); const errors = await sync.refreshPermissions();
    // Whole rows: a swapped badge also needs the name, owner and feature switches it explains.
    return { errors, repositories: list(store).repositories };
  }
  // Hiding only removes a row from the console list; it never touches GitHub, projects or policies. Restore is the only way back.
  const hide = /^\/api\/installations\/([1-9]\d*)$/.exec(path);
  if (hide && method === 'DELETE') return setHidden(store, user, hide[1]!, input, true);
  const restore = /^\/api\/installations\/([1-9]\d*)\/restore$/.exec(path);
  if (restore && method === 'POST') return setHidden(store, user, restore[1]!, input, false);
  const match = /^\/api\/installations\/([1-9]\d*)\/(activate|disable)$/.exec(path);
  if (!match || method !== 'POST') return fail(404, 'not_found');
  return match[2] === 'activate' ? activate(store, user, match[1]!, input) : disable(store, user, match[1]!, input);
}
// A damaged events column (an old migration, a hand edit, a truncated write) must not take the whole list down: that
// row's subscription reads as unknown and `events_unreadable` names it, while every other row keeps its own answer.
function readEvents(value: string | null): { missing: string[] | null; unreadable: boolean } {
  if (!value) return { missing: null, unreadable: false };
  // Parsing alone is not enough: a value that is not the array of subscribed events is as unknown as invalid JSON, so
  // this row and its `access_gaps` (which already treats it as unknown) cannot disagree about the same column.
  try { const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) ? { missing: missingEvents(parsed), unreadable: false } : { missing: null, unreadable: true }; } catch { return { missing: null, unreadable: true }; }
}
// One row per repository: what GitHub shows as installed, merged with registration, policy and environment.
function list(store: Store, url?: URL): Json {
  const registered = new Map(store.all(`SELECT r.id,r.full_name,r.owner_id,r.account_id,p.enabled,p.review_enabled,p.development_enabled,p.capability_ceiling,p.actions_failures_enabled,p.model_id,
    e.state AS environment_state,${projectActivityColumns} FROM repositories r JOIN policies p ON p.repository_id=r.id LEFT JOIN project_environments e ON e.repository_id=r.id ${projectActivityJoin}`).map(r => [r.id, r]));
  const accountsById = new Map(store.all('SELECT id,name,type,app_id,credentials,scope_owner_id FROM accounts').map(a => [String(a.id), a]));
  const installationTargets = new Map<string, Row>(store.hasTable('github_installations')
    ? store.all('SELECT account_id,installation_id,github_host,target_type,target_login FROM github_installations').map(row => [`${row.account_id}/${row.installation_id}`, row])
    : []);
  const registeredAccountByRepo = new Map([...registered.entries()].map(([id, row]) => [String(id), String(row.account_id)]));
  const candidatesByRepo = allRepositoryAccountCandidates(store, registeredAccountByRepo);
  const scope = new Map<string, Row>();
  const ownerScope = new Map<string, Row>();
  for (const row of store.all('SELECT i.*,a.name AS account_name,a.type AS account_type,a.scope_owner_id AS account_scope_owner_id FROM installed_repositories i JOIN accounts a ON a.id=i.account_id WHERE i.hidden=0 AND (a.scope_owner_id IS NULL OR a.scope_owner_id=i.owner_id) ORDER BY i.installed DESC')) {
    const repoId = String(row.repository_id), owner = registered.get(repoId)?.account_id;
    if (owner && String(row.account_id) === String(owner)) ownerScope.set(repoId, row);
    const current = scope.get(repoId);
    const rowReady = Boolean(row.installed) && !installationExecutionDenied(store, String(row.account_id), repoId)
      && accountHasCredentials(store, accountsById.get(String(row.account_id)) ?? { id: row.account_id, type: row.account_type, credentials: '{}' });
    const currentReady = current ? Boolean(current.installed) && !installationExecutionDenied(store, String(current.account_id), repoId)
      && accountHasCredentials(store, accountsById.get(String(current.account_id)) ?? { id: current.account_id, type: current.account_type, credentials: '{}' }) : false;
    if (!current || !current.installed && row.installed || row.account_id === owner && row.installed >= current.installed
      || !owner && row.installed === current.installed && rowReady && !currentReady) scope.set(repoId, row);
  }
  const ids = [...new Set([...scope.keys(), ...registered.keys()])], now = Date.now();
  const repositories = ids.map(id => {
    const reg = registered.get(id), fallbackSeen = scope.get(id);
    // Registered projects reflect their own bound account's installation row when present, while still exposing
    // every covering account in `available_accounts` for lossless switching.
    const seen = reg ? ownerScope.get(id) : fallbackSeen;
    const listed = !!seen?.installed, publication = boardStatus(store, id);
    const accountId = String(reg?.account_id || seen?.account_id || fallbackSeen!.account_id);
    const boundAccount = accountsById.get(accountId);
    const installationTarget = seen?.installation_id ? installationTargets.get(`${accountId}/${seen.installation_id}`) : undefined;
    const appPermissionsUrl = boundAccount ? accountAppPermissionsUrl(store, boundAccount) : '';
    // Only a repository the account still lists can be short of permissions; one that left the installation has its own badge.
    const events = listed && seen!.account_type === 'github_app' ? readEvents(seen!.events) : { missing: [] as string[], unreadable: false };
    const permissions = { permission_missing: listed ? permissionGap(seen!.account_type, seen!.permissions) : null, events_missing: listed ? events.missing : null,
      access_gaps: listed ? accessGaps(seen!.account_type, seen!.permissions, seen!.events) : null,
      permissions_checked_at: listed ? seen!.permissions_at || null : null,
      permissions_stale: listed && (!seen!.permissions_at || events.missing === null || now - Date.parse(seen!.permissions_at) > PERMISSIONS_FRESH_MS) };
    return { id, full_name: reg?.full_name || seen?.full_name || fallbackSeen!.full_name, owner_id: reg?.owner_id || seen?.owner_id || fallbackSeen!.owner_id,
      owner_login: seen?.owner_login || fallbackSeen?.owner_login || '', private: !!(seen ?? fallbackSeen)?.private,
      account_id: accountId, account_name: boundAccount?.name || seen?.account_name || null, installation_id: seen?.installation_id || null,
      app_permissions_url: appPermissionsUrl || null, github_host: String(installationTarget?.github_host || 'github.com'),
      installation_target_type: installationTarget?.target_type ? String(installationTarget.target_type) : null,
      installation_target_login: installationTarget?.target_login ? String(installationTarget.target_login) : null,
      installed: seen ? !!seen.installed : null, synced_at: seen?.synced_at || null, registered: !!reg, enabled: !!reg?.enabled,
      review_enabled: !!reg?.review_enabled, development_enabled: !!reg?.development_enabled, capability_ceiling: reg ? projectCeiling(store, String(reg.id), reg) : null, actions_failures_enabled: !!reg?.actions_failures_enabled, model_id: reg?.model_id || null, environment_state: reg?.environment_state || null,
      running_tasks: reg?.running_tasks || 0, queued_tasks: reg?.queued_tasks || 0, ...permissions,
      events_unreadable: events.unreadable,
      available_accounts: candidatesByRepo.get(id) ?? [],
      board_enabled: publication.enabled, board_state: publication.state, board_url: publication.url,
      board_origin_configured: Boolean(independentBoardOrigin(store)),
      // Whether the owner is trusted (#848): its repository administrators start repositories like this one themselves.
      organization_trusted: !!trustedOrganization(store, String(reg?.owner_id || seen?.owner_id || fallbackSeen!.owner_id)) };
  }).sort((a, b) => Number(b.registered) - Number(a.registered) || a.full_name.localeCompare(b.full_name));
  const query = url?.searchParams.get('q')?.trim().toLowerCase();
  const matching = query ? repositories.filter(row => [row.owner_login, row.full_name].some(name => name.toLowerCase().includes(query))) : repositories;
  return { repositories: url ? projectListPage(matching, url) : matching,
    syncs: store.all('SELECT s.*,a.name AS account_name FROM installation_syncs s JOIN accounts a ON a.id=s.account_id') };
}
// Rows removed from the list. They keep their installation row, so sync neither recreates nor unhides them.
function hiddenList(store: Store, url: URL): Json {
  const registered = new Set(store.all('SELECT id FROM repositories').map(row => row.id));
  const rows = store.all(`SELECT i.*,a.name AS account_name FROM installed_repositories i JOIN accounts a ON a.id=i.account_id
    WHERE i.hidden=1 ORDER BY i.full_name,i.account_id`);
  const seen = new Set<string>(), repositories = rows.filter(row => {
    if (seen.has(String(row.repository_id))) return false; seen.add(String(row.repository_id)); return true;
  }).map(row => ({ id: String(row.repository_id), full_name: String(row.full_name), owner_id: String(row.owner_id), owner_login: String(row.owner_login || ''),
    private: !!row.private, account_id: String(row.account_id), account_name: row.account_name || null, installation_id: row.installation_id || null,
    installed: !!row.installed, synced_at: row.synced_at || null, registered: registered.has(String(row.repository_id)), hidden: true }));
  return { repositories: projectListPage(repositories, url) };
}
// Hiding is a console-only flag on the installation rows; it never asks GitHub and touches no other table.
function setHidden(store: Store, user: Actor, id: string, input: Json, hidden: boolean): Json {
  fields(input, []);
  if (!store.get('SELECT 1 FROM installed_repositories WHERE repository_id=?', id)) return fail(404, 'repository_not_installed');
  return store.transaction(() => {
    store.run('UPDATE installed_repositories SET hidden=? WHERE repository_id=?', Number(hidden), id);
    store.audit(user.id, hidden ? 'repository.hidden' : 'repository.restored', id, id);
    return { hidden };
  });
}
/**
 * A project administrator starts a never-started repository themselves (#848): GitHub makes them its administrator (an
 * active derived grant), and a super administrator trusts its owner. They choose nothing: the organization's defaults pick
 * the model and the capability ceiling (#850), resources follow the global defaults, and machine configuration stays
 * with super administrators. Starting again a project that was disabled stays with super administrators.
 */
function selfStart(store: Store, user: Actor, id: string, input: Json): Json {
  fields(input, ['account_id']);
  if (!user.context || store.get('SELECT 1 FROM repositories WHERE id=?', id)) return fail(403, 'installation_forbidden');
  if (!pendingInstalledRepositories(store, user.context.principal_id, user.context.tenant_id).some(repo => repo.id === id)) {
    return fail(403, 'repository_admin_required');
  }
  const owner = store.get(
    `SELECT i.owner_id FROM installed_repositories i JOIN accounts a ON a.id=i.account_id
     WHERE i.repository_id=? AND i.installed=1 AND (a.scope_owner_id IS NULL OR a.scope_owner_id=i.owner_id) LIMIT 1`,
    id,
  )?.owner_id;
  const trusted = owner && trustedOrganization(store, owner);
  if (!trusted) return fail(403, 'organization_not_trusted');
  const chosenAccountId = input.account_id !== undefined ? text(input.account_id) : undefined;
  if (chosenAccountId) {
    const targetAccount = store.get('SELECT id,scope_owner_id FROM accounts WHERE id=?', chosenAccountId);
    if (!targetAccount) return fail(404, 'account_not_found');
    if (!accountMatchesOwner(targetAccount, String(owner))) return fail(403, 'account_scope_mismatch');
  }
  // A default model deleted or no longer shared since it was chosen is skipped; the project then waits for a model.
  const model = trusted.model_id && store.get('SELECT 1 FROM models WHERE id=? AND repository_id IS NULL', trusted.model_id) ? trusted.model_id : null;
  return activate(
    store,
    user,
    id,
    { ...(chosenAccountId ? { account_id: chosenAccountId } : {}), model_id: model, capability_ceiling: trustCeiling(trusted) },
    () => {
      if (trustedOrganization(store, owner)?.updated_at !== trusted.updated_at) fail(409, 'organization_trust_changed');
    },
  );
}
/**
 * `trust_organization` (super administrators, #848): trust the repository's owner as this start does, with the shared model
 * chosen here (if it is one) and this start's capability ceiling as the organization's defaults. `check` runs inside the
 * start's transaction, for a decision made before it.
 *
 * The ceiling (#850) is chosen at the start: `capability_ceiling`, or the former `development_enabled` (on: develop, off:
 * comment). Without a choice a first start reviews (comment), and starting a project again keeps its level, at least comment.
 */
function activate(store: Store, user: Actor, id: string, input: Json, check: () => void = () => {}): Json {
  fields(input, ['account_id', 'model_id', 'capability_ceiling', 'development_enabled', 'trust_organization']);
  const chosenCeiling = requestedCeiling(input);
  if (input.trust_organization !== undefined && typeof input.trust_organization !== 'boolean') fail(400, 'invalid_field', 'trust_organization');
  const registered = store.get('SELECT * FROM repositories WHERE id=?', id);
  const candidates = store.all(
    `SELECT i.* FROM installed_repositories i JOIN accounts a ON a.id=i.account_id
     WHERE i.repository_id=? AND i.installed=1 AND (a.scope_owner_id IS NULL OR a.scope_owner_id=i.owner_id)`,
    id,
  );
  if (!registered && input.account_id) {
    const requestedAccountId = text(input.account_id);
    const requestedAccount = store.get('SELECT id,type,credentials,scope_owner_id FROM accounts WHERE id=?', requestedAccountId);
    const knownOwnerId = candidates[0]?.owner_id
      ?? store.get('SELECT owner_id FROM installed_repositories WHERE repository_id=? LIMIT 1', id)?.owner_id;
    if (requestedAccount && knownOwnerId && !accountMatchesOwner(requestedAccount, String(knownOwnerId))) {
      return fail(403, 'account_scope_mismatch');
    }
  }
  const chosen = input.account_id
    ? candidates.find(c => c.account_id === text(input.account_id))
    : candidates.find(c => {
        const acct = store.get('SELECT id,type,credentials FROM accounts WHERE id=?', c.account_id);
        return acct && accountHasCredentials(store, acct) && !installationExecutionDenied(store, String(c.account_id), id);
      }) ?? candidates[0];
  const effectiveAccountId = registered ? String(registered.account_id) : chosen ? String(chosen.account_id) : null;
  if (effectiveAccountId && installationExecutionDenied(store, effectiveAccountId, id)) return fail(409, 'installation_not_ready');
  if (!registered && !chosen) return fail(404, 'repository_not_installed');
  if (!registered && input.account_id) {
    const chosenAccount = store.get('SELECT id,type,credentials,scope_owner_id FROM accounts WHERE id=?', chosen!.account_id);
    if (!chosenAccount || !accountHasCredentials(store, chosenAccount)) return fail(409, 'github_credentials_missing');
    if (!accountMatchesOwner(chosenAccount, String(chosen!.owner_id))) return fail(403, 'account_scope_mismatch');
  }
  const model = input.model_id === undefined || input.model_id === null || input.model_id === '' ? null : text(input.model_id);
  const modelRow = model ? store.get('SELECT * FROM models WHERE id=? AND (repository_id IS NULL OR repository_id=?)', model, id) : null;
  if (model && !modelRow) fail(400, 'model_not_available');
  return store.transaction(() => {
    check();
    if (!registered) {
      if (store.get('SELECT id FROM repositories WHERE full_name=?', chosen!.full_name)) fail(409, 'repository_exists');
      store.run('INSERT INTO repositories VALUES(?,?,?,?)', id, chosen!.full_name, chosen!.owner_id, chosen!.account_id);
      store.run('INSERT INTO policies(repository_id) VALUES(?)', id);
      if (store.hasTable('identity_projects')) identityProjection(store);
      markRepositoryMemberCacheDirty(store, id);
    }
    // A deployment-shared model becomes available to this repository when chosen here.
    if (modelRow && modelRow.repository_id === null) store.run('INSERT INTO model_projects VALUES(?,?) ON CONFLICT DO NOTHING', model, id);
    const policy = store.get('SELECT * FROM policies WHERE repository_id=?', id)!;
    store.run('UPDATE policies SET enabled=1,model_id=? WHERE repository_id=?', model ?? policy.model_id, id);
    // Without a choice a project starts at issue (#1540, what comment allowed before), or keeps a level it already had.
    const level = projectCeiling(store, id, policy), ceiling = chosenCeiling ?? (covers(level, 'comment') ? level : 'issue');
    setCeiling(store, id, ceiling, user.id);
    // #851: a new project starts with Actions failure handling on: analyze, rerun a failed run at most once and file an Issue;
    // it never develops by itself. It needs a GitHub App installation, and the issue tier for its rerun and Issue.
    if (!registered && covers(ceiling, 'issue') && store.get('SELECT type FROM accounts WHERE id=?', chosen!.account_id)?.type === 'github_app') {
      store.run('UPDATE policies SET actions_failures_enabled=1 WHERE repository_id=?', id);
      activateActions(store, id);
    }
    store.audit(user.id, registered ? 'repository.enabled' : 'repository.activated', id, id);
    // Onboarding turns that ran before the project existed are billed to it from now on (#930).
    if (!registered) adoptOnboardingUsage(store, id);
    if (input.trust_organization === true) trustOrganization(store, user.id, String((chosen || registered)!.owner_id),
      { model_id: modelRow?.repository_id === null ? model : null, capability_ceiling: ceiling });
    return { repository: (list(store).repositories as Json[]).find(r => r.id === id)! };
  });
}
function disable(store: Store, user: Actor, id: string, input: Json): Json {
  fields(input, []);
  if (!store.get('SELECT id FROM repositories WHERE id=?', id)) return fail(404, 'repository_not_registered');
  return store.transaction(() => {
    store.run('UPDATE policies SET enabled=0 WHERE repository_id=?', id);
    store.audit(user.id, 'repository.disabled', id, id);
    return { repository: (list(store).repositories as Json[]).find(r => r.id === id)! };
  });
}
