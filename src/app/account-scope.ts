import type { Row, Store } from '../storage/database.js';
import type { Actor } from './auth.js';
import { fail, HttpError, type Json } from '../core/security.js';
import {
  assertCurrent,
  confinedTenant,
  holdsInTenant,
  listEffectiveScopes,
  type ActorContext,
} from '../identity/authorization.js';
import { tenantId } from '../identity/storage.js';
import { trustedOrganization } from './trusted-organizations.js';
import { dropUninstalledIntegrations } from '../projects/integrations.js';
import { cleanupDisabledGithubLoginAccountRef, isAccountUsedForGithubLogin } from '../identity/github-login.js';

/** Maximum number of organization-scoped GitHub Apps allowed per trusted organization. */
export const MAX_ORG_GITHUB_APPS = 5;

export interface ManageableTrustedOrg extends Json {
  owner_id: string;
  owner_login: string;
  owner_type: 'Organization' | 'User';
  app_count: number;
  app_limit: number;
}

/** Whether an account's scope allows accessing or binding to `ownerId`. NULL scope_owner_id is platform-shared. */
export function accountMatchesOwner(account: { scope_owner_id?: unknown } | null | undefined, ownerId: string): boolean {
  if (!account) return false;
  const scope = account.scope_owner_id;
  if (scope === null || scope === undefined || scope === '') return true;
  return String(scope) === String(ownerId);
}

/** Best-known GitHub login for a numeric owner_id from trusted orgs, installations, installed repos, or tenants. */
export function resolveScopeOwnerLogin(store: Store, ownerId: string | null | undefined): string | null {
  if (ownerId === null || ownerId === undefined || ownerId === '') return null;
  const id = String(ownerId);
  const trusted = store.hasTable('trusted_organizations')
    ? store.get('SELECT owner_login FROM trusted_organizations WHERE owner_id=?', id)?.owner_login
    : null;
  if (typeof trusted === 'string' && trusted.trim()) return trusted.trim();
  const inst = store.hasTable('github_installations')
    ? store.get("SELECT target_login FROM github_installations WHERE target_id=? AND target_login IS NOT NULL AND target_login<>'' ORDER BY updated_at DESC LIMIT 1", id)?.target_login
    : null;
  if (typeof inst === 'string' && inst.trim()) return inst.trim();
  const repo = store.hasTable('installed_repositories')
    ? store.get("SELECT owner_login FROM installed_repositories WHERE owner_id=? AND owner_login<>'' ORDER BY synced_at DESC LIMIT 1", id)?.owner_login
    : null;
  if (typeof repo === 'string' && repo.trim()) return repo.trim();
  const tenant = store.hasTable('tenants')
    ? store.get("SELECT display_name FROM tenants WHERE github_host='github.com' AND github_account_id=? LIMIT 1", id)?.display_name
    : null;
  if (typeof tenant === 'string' && tenant.trim()) return tenant.trim().split('/')[0]!;
  return id;
}

/** Best-known GitHub owner type ('Organization' or 'User') for a numeric owner_id. */
export function resolveScopeOwnerType(store: Store, ownerId: string): 'Organization' | 'User' {
  if (store.hasTable('github_installations')) {
    const row = store.get(
      "SELECT target_type FROM github_installations WHERE target_id=? AND target_type IN ('Organization','User') ORDER BY updated_at DESC LIMIT 1",
      ownerId,
    );
    if (row?.target_type === 'User') return 'User';
    if (row?.target_type === 'Organization') return 'Organization';
  }
  return 'Organization';
}

/** Display name of a user/principal for audit/metadata summaries without leaking opaque placeholders. */
export function resolvePrincipalDisplayName(store: Store, principalId: string | null | undefined): string | null {
  if (!principalId) return null;
  const id = String(principalId);
  if (store.hasTable('external_identities')) {
    const ext = store.get(
      "SELECT display_name FROM external_identities WHERE principal_id=? AND provider='github' AND status<>'revoked' ORDER BY verified_at DESC LIMIT 1",
      id,
    );
    if (typeof ext?.display_name === 'string' && ext.display_name.trim()) return ext.display_name.trim();
  }
  const user = store.get('SELECT username FROM users WHERE id=?', id);
  if (typeof user?.username === 'string' && user.username.trim()) {
    const placeholder = user.username.match(/^github:(\d+):/);
    return placeholder ? `账号 #${placeholder[1]}` : user.username;
  }
  return null;
}

/** Whether `principalId` currently holds an active derived GitHub admin grant covering an installed repo in `ownerId`. */
function holdsDerivedOrgAdmin(store: Store, principalId: string, ownerId: string): boolean {
  const tenant = tenantId(ownerId);
  const active = listEffectiveScopes(store, principalId).filter(
    g => g.source === 'github_derived'
      && g.state === 'active'
      && g.tenant_id === tenant
      && (g.role === 'org_admin' || g.role === 'project_admin')
      && (g.capabilities.includes('*') || g.capabilities.includes('config.write')),
  );
  if (!active.length) return false;
  for (const grant of active) {
    if (grant.scope === 'tenant') return true;
    const row = store.get('SELECT installation_ref,project_id FROM scoped_grants WHERE id=?', grant.grant_id);
    if (!row?.installation_ref) continue;
    const present = store.get(
      `SELECT 1 FROM installation_repositories r
       WHERE r.installation_ref=? AND r.owner_id=? AND r.present=1 AND (? IS NULL OR r.repository_id=?) LIMIT 1`,
      row.installation_ref,
      ownerId,
      row.project_id,
      row.project_id,
    );
    if (present) return true;
  }
  return false;
}

/**
 * Checks whether `principalId` holds effective administrative authority (`config.write` at tenant level,
 * over at least one started project in `ownerId`, or via an active GitHub-derived admin grant on an installed repo in `ownerId`).
 * Used both for interactive HTTP actors (with tenant confinement) and offline manifest callback re-verification.
 */
export function principalHasOrgAdminAuthority(
  store: Store,
  principalId: string,
  ownerId: string,
  context?: ActorContext,
): boolean {
  const tenant = tenantId(ownerId);
  if (context) {
    try { assertCurrent(context); } catch { return false; }
    const confined = confinedTenant(context);
    if (confined && confined !== tenant) return false;
    if (context.tenant_id && context.tenant_id !== tenant) return false;
    try {
      if (holdsInTenant(context, 'config.write', tenant)) return true;
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 403)) throw error;
    }
    return holdsDerivedOrgAdmin(store, principalId, ownerId);
  }
  // Background / callback re-verification without an HTTP session ActorContext.
  const user = store.get('SELECT id,role,active FROM users WHERE id=? AND active=1', principalId);
  if (!user) return false;
  if (user.role === 'super_admin') return true;
  const scopes = listEffectiveScopes(store, principalId).filter(g => g.state === 'active');
  if (scopes.some(g => g.scope === 'platform')) return true;
  if (scopes.some(g => g.tenant_id === tenant && g.scope === 'tenant' && (g.capabilities.includes('*') || g.capabilities.includes('config.write')))) {
    return true;
  }
  const hasProjectAdmin = store.all('SELECT project_id FROM identity_projects WHERE tenant_id=?', tenant).some(p =>
    scopes.some(
      g => g.tenant_id === tenant
        && g.scope === 'project'
        && g.project_id === p.project_id
        && (g.capabilities.includes('*') || g.capabilities.includes('config.write')),
    ),
  );
  if (hasProjectAdmin) return true;
  return holdsDerivedOrgAdmin(store, principalId, ownerId);
}

/**
 * Verifies that `user` may manage organization-scoped GitHub Apps for `ownerId`.
 * Non-super-admins require:
 * 1) `ownerId` is currently in `trusted_organizations` (when `requireTrusted !== false`);
 * 2) `user.context` is active and not confined/pinned to a different tenant;
 * 3) `user` holds effective admin authority (`config.write`) in `ownerId`.
 */
export function requireTrustedOrgAppAccess(
  store: Store,
  user: Actor,
  ownerId: string,
  options: { requireTrusted?: boolean } = {},
): void {
  const requireTrusted = options.requireTrusted !== false;
  if (!/^[1-9]\d*$/.test(ownerId)) fail(400, 'invalid_organization');
  const tenant = tenantId(ownerId);
  if (user.context) {
    assertCurrent(user.context);
    const confined = confinedTenant(user.context);
    if (confined && confined !== tenant) fail(403, 'tenant_forbidden');
    if (user.context.tenant_id && user.context.tenant_id !== tenant) fail(403, 'tenant_forbidden');
  }
  const isTrusted = !!trustedOrganization(store, ownerId);
  if (user.role === 'super_admin') {
    if (requireTrusted && !isTrusted) fail(403, 'organization_not_trusted');
    return;
  }
  if (!isTrusted) fail(403, 'organization_not_trusted');
  if (!user.context || !principalHasOrgAdminAuthority(store, user.context.principal_id, ownerId, user.context)) {
    fail(403, 'org_github_app_forbidden');
  }
}

/** Trusted organizations in which `user` is currently authorized to create and manage org-scoped GitHub Apps. */
export function manageableTrustedOrganizations(store: Store, user: Actor): ManageableTrustedOrg[] {
  if (!store.hasTable('trusted_organizations')) return [];
  const rows = store.all('SELECT owner_id,owner_login FROM trusted_organizations ORDER BY lower(owner_login),owner_id');
  const result: ManageableTrustedOrg[] = [];
  for (const row of rows) {
    const ownerId = String(row.owner_id);
    if (user.role !== 'super_admin') {
      if (!user.context || !principalHasOrgAdminAuthority(store, user.context.principal_id, ownerId, user.context)) continue;
    } else if (user.context?.tenant_id && user.context.tenant_id !== tenantId(ownerId)) {
      continue;
    }
    const appCount = Number(
      store.get('SELECT count(*) AS n FROM accounts WHERE scope_owner_id=?', ownerId)?.n ?? 0,
    );
    result.push({
      owner_id: ownerId,
      owner_login: String(row.owner_login || resolveScopeOwnerLogin(store, ownerId) || ownerId),
      owner_type: resolveScopeOwnerType(store, ownerId),
      app_count: appCount,
      app_limit: MAX_ORG_GITHUB_APPS,
    });
  }
  return result;
}

/** Fast check for whether the signed-in actor may access the Organization GitHub App console. */
export function canManageAnyOrgGithubApp(store: Store, user: Actor): boolean {
  if (user.role === 'super_admin') {
    if (!store.hasTable('trusted_organizations')) return false;
    if (user.context?.tenant_id) return manageableTrustedOrganizations(store, user).length > 0;
    return !!store.get('SELECT 1 FROM trusted_organizations LIMIT 1');
  }
  return manageableTrustedOrganizations(store, user).length > 0;
}

/** Shared transactional account deletion used by both global super-admin settings and org-scoped self-service removal. */
export function deleteAccountRecord(store: Store, userId: string, id: string, auditAction = 'account.deleted'): Json {
  return store.transaction(() => {
    if (!store.get('SELECT 1 FROM accounts WHERE id=?', id)) fail(404, 'account_not_found');
    if (store.get('SELECT 1 FROM repositories WHERE account_id=?', id)) fail(409, 'account_has_projects');
    if (isAccountUsedForGithubLogin(store, id)) fail(409, 'account_used_for_github_login');
    for (const table of ['endpoints', 'installation_syncs', 'installed_repositories', 'processed_deliveries', 'github_actors']) {
      store.run(`DELETE FROM ${table} WHERE account_id=?`, id);
    }
    if (store.hasTable('app_manifest_states')) store.run('DELETE FROM app_manifest_states WHERE account_id=?', id);
    store.run("DELETE FROM settings WHERE key='onboarding.app' AND json_valid(value) AND json_extract(value,'$.account_id')=?", id);
    store.run('DELETE FROM settings WHERE key=?', `github_app.settings:${id}`);
    cleanupDisabledGithubLoginAccountRef(store, id);
    dropUninstalledIntegrations(store);
    store.run('DELETE FROM accounts WHERE id=?', id);
    store.audit(userId, auditAction, id);
    return { deleted: true, id };
  });
}

/** Returns count of org-scoped accounts for `ownerId`. */
export function orgGithubAppCount(store: Store, ownerId: string): number {
  return Number(store.get('SELECT count(*) AS n FROM accounts WHERE scope_owner_id=?', ownerId)?.n ?? 0);
}

/** Formats scope metadata shared across account views and candidate listings. */
export function accountScopeSummary(store: Store, row: Row): {
  scope_owner_id: string | null;
  scope_owner_login: string | null;
  created_by: string | null;
  created_by_name: string | null;
} {
  const scopeOwnerId = row.scope_owner_id ? String(row.scope_owner_id) : null;
  const createdBy = row.created_by ? String(row.created_by) : null;
  return {
    scope_owner_id: scopeOwnerId,
    scope_owner_login: resolveScopeOwnerLogin(store, scopeOwnerId),
    created_by: createdBy,
    created_by_name: resolvePrincipalDisplayName(store, createdBy),
  };
}
