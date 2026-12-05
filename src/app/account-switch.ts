import type { Row, Store } from '../storage/database.js';
import { type Actor, repository, superAdmin } from './auth.js';
import { fail, fields, HttpError, text, type Json } from '../core/security.js';
import { authorize } from '../identity/authorization.js';
import { installationExecutionDenied } from '../installations/archive.js';
import { markRepositoryMemberCacheDirty } from '../identity/storage.js';
import { projectActivityColumns, projectActivityJoin, taskGroupSQL } from './project-activity.js';
import { accountActorSummary, resolveMentionNames } from '../github/mentions.js';
import type { RunningBoards, RunningTasks, RunningWebhooks } from '../projects/removal.js';
import { accountMatchesOwner, requireTrustedOrgAppAccess, resolveScopeOwnerLogin } from './account-scope.js';

export interface AccountSwitchRuntime {
  engine?: RunningTasks;
  webhooks?: RunningWebhooks;
  boards?: RunningBoards;
  onSwitched?: (repositoryIds: string[]) => void;
}

export interface RepositoryAccountCandidate extends Json {
  account_id: string;
  account_name: string;
  account_type: string;
  app_id: string | null;
  actor_login: string | null;
  app_slug: string | null;
  scope_owner_id: string | null;
  scope_owner_login: string | null;
  installation_id: string | null;
  installed: boolean;
  credentials_configured: boolean;
  execution_denied: boolean;
  ready: boolean;
  not_ready_reason: string | null;
  synced_at: string | null;
}

function conflict(code: string, detail?: string): never {
  throw Object.assign(new HttpError(409, code), detail ? { detail } : {});
}

/** Whether an account currently has its sealed primary credential (RSA private key for GitHub App, token for bot account). */
export function accountHasCredentials(store: Store, account: Row): boolean {
  try {
    const secrets = store.secrets.open(account.credentials, `account:${account.id}`);
    return account.type === 'github_app' ? Boolean(secrets.private_key) : Boolean(secrets.token);
  } catch {
    return false;
  }
}

function buildCandidate(store: Store, row: Row, repositoryId: string): RepositoryAccountCandidate {
  const accountId = String(row.account_id);
  const installed = Boolean(row.installed);
  const credentialsConfigured = accountHasCredentials(store, { id: accountId, type: row.account_type, credentials: row.account_credentials });
  const executionDenied = installed ? installationExecutionDenied(store, accountId, repositoryId) : false;
  const ready = installed && credentialsConfigured && !executionDenied;
  const notReadyReason = !installed
    ? 'repository_not_installed'
    : !credentialsConfigured
      ? 'github_credentials_missing'
      : executionDenied
        ? 'installation_not_ready'
        : null;
  const actor = accountActorSummary(store, accountId, String(row.account_type || ''));
  const scopeOwnerId = row.account_scope_owner_id ? String(row.account_scope_owner_id) : null;
  return {
    account_id: accountId,
    account_name: String(row.account_name || ''),
    account_type: String(row.account_type || ''),
    app_id: row.account_app_id ? String(row.account_app_id) : null,
    actor_login: actor.actor_login,
    app_slug: actor.app_slug,
    scope_owner_id: scopeOwnerId,
    scope_owner_login: resolveScopeOwnerLogin(store, scopeOwnerId),
    installation_id: row.installation_id ? String(row.installation_id) : null,
    installed,
    credentials_configured: credentialsConfigured,
    execution_denied: executionDenied,
    ready,
    not_ready_reason: notReadyReason,
    synced_at: row.synced_at ? String(row.synced_at) : null,
  };
}

function sortCandidates(candidates: RepositoryAccountCandidate[], currentAccountId?: string | null): RepositoryAccountCandidate[] {
  return candidates.sort((a, b) =>
    Number(b.ready) - Number(a.ready)
    || Number(b.account_id === currentAccountId) - Number(a.account_id === currentAccountId)
    || Number(b.account_type === 'github_app') - Number(a.account_type === 'github_app')
    || a.account_name.localeCompare(b.account_name)
    || a.account_id.localeCompare(b.account_id),
  );
}

/** Candidate accounts that currently list `repositoryId` as installed (`installed=1`), filtered by scope_owner_id. */
export function repositoryAccountCandidates(
  store: Store,
  repositoryId: string,
  currentAccountId?: string | null,
  expectedOwnerId?: string | null,
): RepositoryAccountCandidate[] {
  const rows = expectedOwnerId
    ? store.all(
      `SELECT i.account_id, i.repository_id, i.installation_id, i.installed, i.synced_at,
              a.name AS account_name, a.type AS account_type, a.app_id AS account_app_id,
              a.credentials AS account_credentials, a.scope_owner_id AS account_scope_owner_id
       FROM installed_repositories i
       JOIN accounts a ON a.id = i.account_id
       WHERE i.repository_id = ? AND i.installed = 1 AND i.owner_id = ?
         AND (a.scope_owner_id IS NULL OR a.scope_owner_id = i.owner_id)`,
      repositoryId,
      String(expectedOwnerId),
    )
    : store.all(
      `SELECT i.account_id, i.repository_id, i.installation_id, i.installed, i.synced_at,
              a.name AS account_name, a.type AS account_type, a.app_id AS account_app_id,
              a.credentials AS account_credentials, a.scope_owner_id AS account_scope_owner_id
       FROM installed_repositories i
       JOIN accounts a ON a.id = i.account_id
       WHERE i.repository_id = ? AND i.installed = 1
         AND (a.scope_owner_id IS NULL OR a.scope_owner_id = i.owner_id)`,
      repositoryId,
    );
  return sortCandidates(rows.map(row => buildCandidate(store, row, repositoryId)), currentAccountId);
}

/** Batch lookup of candidate accounts for every repository with at least one scope-valid `installed=1` row. */
export function allRepositoryAccountCandidates(store: Store, registeredAccountByRepo?: Map<string, string>): Map<string, RepositoryAccountCandidate[]> {
  const byRepo = new Map<string, RepositoryAccountCandidate[]>();
  const rows = store.all(
    `SELECT i.account_id, i.repository_id, i.installation_id, i.installed, i.synced_at,
            a.name AS account_name, a.type AS account_type, a.app_id AS account_app_id,
            a.credentials AS account_credentials, a.scope_owner_id AS account_scope_owner_id
     FROM installed_repositories i
     JOIN accounts a ON a.id = i.account_id
     WHERE i.installed = 1 AND (a.scope_owner_id IS NULL OR a.scope_owner_id = i.owner_id)`,
  );
  for (const row of rows) {
    const repoId = String(row.repository_id);
    const list = byRepo.get(repoId) ?? [];
    list.push(buildCandidate(store, row, repoId));
    byRepo.set(repoId, list);
  }
  for (const [repoId, list] of byRepo) sortCandidates(list, registeredAccountByRepo?.get(repoId) ?? null);
  return byRepo;
}

/** Full list of registered projects currently bound to `accountId`, including per-project candidate accounts and active task counts. */
export function accountRegisteredProjects(store: Store, accountId: string): Json[] {
  const rows = store.all(
    `SELECT r.id, r.full_name, r.owner_id, r.account_id, p.enabled, ${projectActivityColumns}
     FROM repositories r
     JOIN policies p ON p.repository_id = r.id
     ${projectActivityJoin}
     WHERE r.account_id = ?
     ORDER BY r.full_name`,
    accountId,
  );
  if (!rows.length) return [];
  const registeredMap = new Map(rows.map(row => [String(row.id), String(row.account_id)]));
  const candidatesByRepo = allRepositoryAccountCandidates(store, registeredMap);
  return rows.map(row => ({
    id: String(row.id),
    full_name: String(row.full_name),
    owner_id: String(row.owner_id),
    account_id: String(row.account_id),
    enabled: Boolean(row.enabled),
    running_tasks: Number(row.running_tasks || 0),
    queued_tasks: Number(row.queued_tasks || 0),
    available_accounts: candidatesByRepo.get(String(row.id)) ?? [],
  }));
}

/** Other accounts in the system with readiness summary against all registered projects currently on `sourceAccountId`. */
export function accountMigrationTargets(store: Store, sourceAccountId: string, scopeOwnerId?: string | null): Json[] {
  const projects = accountRegisteredProjects(store, sourceAccountId);
  const others = scopeOwnerId
    ? store.all('SELECT * FROM accounts WHERE id<>? AND (scope_owner_id IS NULL OR scope_owner_id=?) ORDER BY created_at, id', sourceAccountId, scopeOwnerId)
    : store.all('SELECT * FROM accounts WHERE id<>? ORDER BY created_at, id', sourceAccountId);
  return others.map(other => {
    const id = String(other.id);
    const credentialsConfigured = accountHasCredentials(store, other);
    const actor = accountActorSummary(store, id, String(other.type || ''));
    const otherScope = other.scope_owner_id ? String(other.scope_owner_id) : null;
    let readyCount = 0;
    for (const project of projects) {
      if (!accountMatchesOwner(other, String(project.owner_id))) continue;
      const candidates = (project.available_accounts as RepositoryAccountCandidate[]) || [];
      if (credentialsConfigured && candidates.some(c => c.account_id === id && c.ready)) readyCount++;
    }
    return {
      id,
      name: String(other.name),
      type: String(other.type),
      app_id: other.app_id ? String(other.app_id) : null,
      actor_login: actor.actor_login,
      app_slug: actor.app_slug,
      scope_owner_id: otherScope,
      scope_owner_login: resolveScopeOwnerLogin(store, otherScope),
      credentials_configured: credentialsConfigured,
      ready_count: readyCount,
      total_projects: projects.length,
    };
  }).sort((a, b) =>
    Number(b.ready_count) - Number(a.ready_count)
    || Number(b.credentials_configured) - Number(a.credentials_configured)
    || a.name.localeCompare(b.name),
  );
}

/** Summarized view of a project's current account for project and super-admin settings (never contains credentials). */
export function projectAccountSummary(store: Store, accountId: string): Json | null {
  const row = store.get('SELECT id,name,type,app_id,credentials,scope_owner_id FROM accounts WHERE id=?', accountId);
  if (!row) return null;
  const actor = accountActorSummary(store, String(row.id), String(row.type || ''));
  const scopeOwnerId = row.scope_owner_id ? String(row.scope_owner_id) : null;
  return {
    id: String(row.id),
    name: String(row.name),
    type: String(row.type),
    app_id: row.app_id ? String(row.app_id) : null,
    scope_owner_id: scopeOwnerId,
    scope_owner_login: resolveScopeOwnerLogin(store, scopeOwnerId),
    credentials_configured: accountHasCredentials(store, row),
    actor_login: actor.actor_login,
    app_slug: actor.app_slug,
  };
}

function hasActiveTasks(store: Store, repositoryId: string, runtime?: AccountSwitchRuntime): boolean {
  if ((runtime?.engine?.working(repositoryId)?.length ?? 0) > 0) return true;
  if (store.hasTable('task_claims') && store.get('SELECT 1 FROM task_claims WHERE repository_id=? LIMIT 1', repositoryId)) return true;
  if (store.hasTable('tasks') && store.get(`SELECT 1 FROM tasks WHERE repository_id=? AND ${taskGroupSQL.active} LIMIT 1`, repositoryId)) return true;
  return false;
}

function hasBusyBackgroundWork(store: Store, repositoryId: string, runtime?: AccountSwitchRuntime): boolean {
  if ((runtime?.webhooks?.workingForProject(repositoryId)?.length ?? 0) > 0) return true;
  if ((runtime?.boards?.workingForProject(repositoryId)?.length ?? 0) > 0) return true;
  if (store.hasTable('webhook_inbox') && store.get("SELECT 1 FROM webhook_inbox WHERE repository_id=? AND state='processing' LIMIT 1", repositoryId)) return true;
  return false;
}

function validateRepoSwitchPreconditions(
  store: Store,
  repo: Row,
  targetAccount: Row,
  runtime?: AccountSwitchRuntime,
): void {
  const repoId = String(repo.id);
  const fullName = String(repo.full_name || repoId);
  const targetId = String(targetAccount.id);

  if (!accountMatchesOwner(targetAccount, String(repo.owner_id))) {
    throw Object.assign(new HttpError(403, 'account_scope_mismatch'), {
      detail: `目标账号仅限所属组织使用，不能绑定到仓库 ${fullName}。`,
    });
  }
  const installedRow = store.get(
    'SELECT * FROM installed_repositories WHERE account_id=? AND repository_id=? AND installed=1',
    targetId,
    repoId,
  );
  if (!installedRow) {
    conflict('target_account_not_installed', `目标账号尚未安装到仓库 ${fullName}。`);
  }
  if (String(installedRow.owner_id) !== String(repo.owner_id) || installationExecutionDenied(store, targetId, repoId)) {
    conflict('target_installation_not_ready', `目标账号在仓库 ${fullName} 上的安装未就绪（已暂停、卸载或范围尚未同步）。`);
  }
  if (hasActiveTasks(store, repoId, runtime)) {
    conflict('project_has_running_tasks', `项目 ${fullName} 仍有运行中的任务，请等待任务结束或停止后再切换账号。`);
  }
  if (hasBusyBackgroundWork(store, repoId, runtime)) {
    conflict('project_busy', `项目 ${fullName} 正在处理 Webhook 或公开看板采集，请稍后重试。`);
  }
}

function migratePublicBoardRows(store: Store, repositoryId: string, fromAccountId: string, toAccountId: string): void {
  if (store.hasTable('public_board_consents')) {
    store.run(
      `INSERT OR IGNORE INTO public_board_consents(account_id,repository_id)
       SELECT ?, repository_id FROM public_board_consents WHERE account_id=? AND repository_id=?`,
      toAccountId,
      fromAccountId,
      repositoryId,
    );
    store.run('DELETE FROM public_board_consents WHERE account_id=? AND repository_id=?', fromAccountId, repositoryId);
  }
  if (store.hasTable('public_board_jobs')) {
    const oldJob = store.get('SELECT * FROM public_board_jobs WHERE account_id=? AND repository_id=?', fromAccountId, repositoryId);
    if (oldJob) {
      const existingTarget = store.get('SELECT * FROM public_board_jobs WHERE account_id=? AND repository_id=?', toAccountId, repositoryId);
      if (!existingTarget) {
        const nextGeneration = Number(oldJob.generation) <= Number(oldJob.collected_generation)
          ? Number(oldJob.collected_generation) + 1
          : Number(oldJob.generation);
        const nextScopes = typeof oldJob.dirty_scopes === 'string' && oldJob.dirty_scopes.trim() ? oldJob.dirty_scopes : 'all';
        store.run(
          `UPDATE public_board_jobs
           SET account_id=?, generation=?, attempts=0, next_attempt=0, last_error=NULL, dirty_scopes=?
           WHERE account_id=? AND repository_id=?`,
          toAccountId,
          nextGeneration,
          nextScopes,
          fromAccountId,
          repositoryId,
        );
      } else {
        const mergedActivePath = existingTarget.active_path || oldJob.active_path || null;
        const mergedCollected = Math.max(Number(existingTarget.collected_generation || 0), Number(oldJob.collected_generation || 0));
        const mergedGeneration = Math.max(Number(existingTarget.generation || 1), Number(oldJob.generation || 1), mergedCollected) + 1;
        const mergedLastCollected = Math.max(Number(existingTarget.last_collected_at || 0), Number(oldJob.last_collected_at || 0));
        const mergedFingerprint = existingTarget.redaction_fingerprint ?? oldJob.redaction_fingerprint ?? null;
        store.run(
          `UPDATE public_board_jobs
           SET active_path=?, collected_generation=?, generation=?, attempts=0, next_attempt=0, last_error=NULL,
               last_collected_at=?, dirty_scopes='all', redaction_fingerprint=?
           WHERE account_id=? AND repository_id=?`,
          mergedActivePath,
          mergedCollected,
          mergedGeneration,
          mergedLastCollected,
          mergedFingerprint,
          toAccountId,
          repositoryId,
        );
        store.run('DELETE FROM public_board_jobs WHERE account_id=? AND repository_id=?', fromAccountId, repositoryId);
      }
    }
  }
}

function applySingleRepoSwitch(store: Store, userId: string, repoId: string, fromAccountId: string, toAccountId: string): void {
  store.run('UPDATE repositories SET account_id=? WHERE id=?', toAccountId, repoId);
  migratePublicBoardRows(store, repoId, fromAccountId, toAccountId);
  if (store.hasTable('github_repository_member_cache')) markRepositoryMemberCacheDirty(store, repoId);
  store.audit(userId, 'repository.account_switched', `${fromAccountId} -> ${toAccountId}`, repoId);
}

/**
 * Losslessly switches a single registered repository from its current GitHub account to `targetAccountId`.
 * All project history, policies, roles, skills, secrets, notes, schedules, bot_pull_requests, and project computer
 * state remain intact.
 */
export function switchRepositoryAccount(
  store: Store,
  user: Actor,
  repositoryId: string,
  targetAccountId: string,
  runtime?: AccountSwitchRuntime,
): Json {
  repository(store, user, repositoryId);
  if (user.context) authorize(user.context, 'config.write', { project_id: repositoryId });
  const toId = text(targetAccountId);
  const result = store.transaction(() => {
    const repo = store.get('SELECT * FROM repositories WHERE id=?', repositoryId);
    if (!repo) return fail(404, 'repository_not_found');
    const targetAccount = store.get('SELECT * FROM accounts WHERE id=?', toId);
    if (!targetAccount) return fail(404, 'account_not_found');
    const fromId = String(repo.account_id);
    if (fromId === toId) conflict('account_unchanged', '项目当前已使用该处理账号。');
    if (!accountMatchesOwner(targetAccount, String(repo.owner_id))) {
      throw Object.assign(new HttpError(403, 'account_scope_mismatch'), {
        detail: `目标账号仅限所属组织使用，不能绑定到仓库 ${String(repo.full_name || repositoryId)}。`,
      });
    }
    if (!accountHasCredentials(store, targetAccount)) conflict('github_credentials_missing', '目标账号未配置有效凭据。');
    validateRepoSwitchPreconditions(store, repo, targetAccount, runtime);
    applySingleRepoSwitch(store, user.id, String(repo.id), fromId, toId);
    const updated = store.get('SELECT * FROM repositories WHERE id=?', repositoryId)!;
    return {
      switched: true,
      repository_id: String(updated.id),
      from_account_id: fromId,
      to_account_id: toId,
      repository: updated,
      account: projectAccountSummary(store, toId),
      available_accounts: repositoryAccountCandidates(store, repositoryId, toId, String(updated.owner_id)),
      mention_names: resolveMentionNames(store, repositoryId),
    };
  });
  runtime?.onSwitched?.([repositoryId]);
  return result;
}

/** Registered projects within `ownerId` that `user` has `config.write` permission to manage. */
export function organizationManagedProjects(store: Store, user: Actor, ownerId: string, filterAccountId?: string): Json[] {
  const rows = filterAccountId
    ? store.all(
      `SELECT r.id, r.full_name, r.owner_id, r.account_id, a.name AS account_name, a.scope_owner_id AS account_scope_owner_id,
              p.enabled, ${projectActivityColumns}
       FROM repositories r
       JOIN accounts a ON a.id = r.account_id
       JOIN policies p ON p.repository_id = r.id
       ${projectActivityJoin}
       WHERE r.owner_id = ? AND r.account_id = ?
       ORDER BY r.full_name`,
      ownerId,
      filterAccountId,
    )
    : store.all(
      `SELECT r.id, r.full_name, r.owner_id, r.account_id, a.name AS account_name, a.scope_owner_id AS account_scope_owner_id,
              p.enabled, ${projectActivityColumns}
       FROM repositories r
       JOIN accounts a ON a.id = r.account_id
       JOIN policies p ON p.repository_id = r.id
       ${projectActivityJoin}
       WHERE r.owner_id = ?
       ORDER BY r.full_name`,
      ownerId,
    );
  const authorized = rows.filter(row => {
    if (user.role === 'super_admin') return true;
    const repoId = String(row.id);
    if (!user.repositories.includes(repoId)) return false;
    if (!user.context) return false;
    try { authorize(user.context, 'config.write', { project_id: repoId }); return true; } catch { return false; }
  });
  if (!authorized.length) return [];
  return authorized.map(row => {
    const repoId = String(row.id);
    const scopeOwner = row.account_scope_owner_id ? String(row.account_scope_owner_id) : null;
    return {
      id: repoId,
      full_name: String(row.full_name),
      owner_id: String(row.owner_id),
      account_id: String(row.account_id),
      account_name: String(row.account_name || row.account_id),
      account_scope_owner_id: scopeOwner,
      enabled: Boolean(row.enabled),
      running_tasks: Number(row.running_tasks || 0),
      queued_tasks: Number(row.queued_tasks || 0),
      available_accounts: repositoryAccountCandidates(store, repoId, String(row.account_id), ownerId),
    };
  });
}

/** Platform-shared and same-organization exclusive accounts usable as migration targets within `ownerId`. */
export function organizationMigrationTargets(store: Store, ownerId: string, projects: Json[], excludeAccountId?: string): Json[] {
  const rows = excludeAccountId
    ? store.all(
      'SELECT * FROM accounts WHERE id<>? AND (scope_owner_id IS NULL OR scope_owner_id=?) ORDER BY (scope_owner_id IS NOT NULL) DESC, created_at, id',
      excludeAccountId,
      ownerId,
    )
    : store.all(
      'SELECT * FROM accounts WHERE scope_owner_id IS NULL OR scope_owner_id=? ORDER BY (scope_owner_id IS NOT NULL) DESC, created_at, id',
      ownerId,
    );
  return rows.map(other => {
    const id = String(other.id);
    const credentialsConfigured = accountHasCredentials(store, other);
    const actor = accountActorSummary(store, id, String(other.type || ''));
    const scopeOwner = other.scope_owner_id ? String(other.scope_owner_id) : null;
    let readyCount = 0;
    let movableCount = 0;
    for (const project of projects) {
      if (String(project.account_id) === id) continue;
      movableCount++;
      const candidates = (project.available_accounts as RepositoryAccountCandidate[]) || [];
      if (credentialsConfigured && candidates.some(c => c.account_id === id && c.ready)) readyCount++;
    }
    return {
      id,
      name: String(other.name),
      type: String(other.type),
      app_id: other.app_id ? String(other.app_id) : null,
      actor_login: actor.actor_login,
      app_slug: actor.app_slug,
      scope_owner_id: scopeOwner,
      scope_owner_login: resolveScopeOwnerLogin(store, scopeOwner),
      credentials_configured: credentialsConfigured,
      ready_count: readyCount,
      movable_projects: movableCount,
      total_projects: projects.length,
    };
  }).sort((a, b) =>
    Number(b.ready_count) - Number(a.ready_count)
    || Number(b.credentials_configured) - Number(a.credentials_configured)
    || a.name.localeCompare(b.name),
  );
}

/**
 * Atomically migrates caller-managed projects within a trusted organization `ownerId` between platform-shared
 * accounts and `ownerId`'s own exclusive GitHub Apps. Enforces per-project `config.write` authorization and
 * strict `scope_owner_id` isolation; any validation failure rolls back the entire batch.
 */
export function migrateOrganizationProjects(
  store: Store,
  user: Actor,
  ownerId: string,
  input: Json,
  runtime?: AccountSwitchRuntime,
  fixedSourceAccountId?: string,
): Json {
  requireTrustedOrgAppAccess(store, user, ownerId, { requireTrusted: true });
  fields(input, ['target_account_id', 'repository_ids']);
  const toId = text(input.target_account_id);
  if (fixedSourceAccountId && toId === fixedSourceAccountId) fail(400, 'same_target_account');

  let requestedIds: string[] | null = null;
  if (input.repository_ids !== undefined) {
    if (!Array.isArray(input.repository_ids) || !input.repository_ids.length || input.repository_ids.length > 1000) {
      return fail(400, 'invalid_repository_ids');
    }
    const rawIds: unknown[] = input.repository_ids;
    requestedIds = [...new Set(rawIds.map(item => text(item)))];
  } else if (!fixedSourceAccountId) {
    return fail(400, 'invalid_repository_ids');
  }

  const result = store.transaction(() => {
    const targetAccount = store.get('SELECT * FROM accounts WHERE id=?', toId);
    if (!targetAccount) return fail(404, 'account_not_found');
    if (!accountMatchesOwner(targetAccount, ownerId)) {
      throw Object.assign(new HttpError(403, 'account_scope_mismatch'), {
        detail: '目标账号仅限其所属组织使用，不能接收其他组织的项目。',
      });
    }
    if (!accountHasCredentials(store, targetAccount)) conflict('github_credentials_missing', '目标账号未配置有效凭据。');

    let selected: Row[];
    if (requestedIds) {
      selected = [];
      for (const repoId of requestedIds) {
        const repo = store.get('SELECT * FROM repositories WHERE id=?', repoId);
        if (!repo) return fail(404, 'repository_not_found');
        if (String(repo.owner_id) !== ownerId) fail(403, 'repository_forbidden');
        repository(store, user, repoId);
        if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
        if (fixedSourceAccountId && String(repo.account_id) !== fixedSourceAccountId) {
          conflict('repository_not_on_source_account', `项目 ${String(repo.full_name || repoId)} 当前未绑定在来源账号下。`);
        }
        if (String(repo.account_id) === toId) {
          conflict('account_unchanged', `项目 ${String(repo.full_name || repoId)} 当前已使用该目标账号。`);
        }
        selected.push(repo);
      }
    } else {
      const candidates = store.all('SELECT * FROM repositories WHERE owner_id=? AND account_id=? ORDER BY full_name, id', ownerId, fixedSourceAccountId!);
      selected = candidates.filter(repo => {
        const repoId = String(repo.id);
        if (user.role === 'super_admin') return true;
        if (!user.repositories.includes(repoId) || !user.context) return false;
        try { authorize(user.context, 'config.write', { project_id: repoId }); return true; } catch { return false; }
      });
    }

    if (!selected.length) conflict('account_has_no_projects', '没有可迁移的已登记项目。');

    for (const repo of selected) validateRepoSwitchPreconditions(store, repo, targetAccount, runtime);

    const migratedIds: string[] = [];
    for (const repo of selected) {
      const repoId = String(repo.id);
      applySingleRepoSwitch(store, user.id, repoId, String(repo.account_id), toId);
      migratedIds.push(repoId);
    }
    store.audit(user.id, 'organization.projects_migrated', `${ownerId} -> ${toId} (${migratedIds.length})`);
    const remaining = fixedSourceAccountId
      ? Number(store.get('SELECT count(*) AS n FROM repositories WHERE account_id=?', fixedSourceAccountId)!.n)
      : undefined;
    return {
      migrated: true,
      owner_id: ownerId,
      ...(fixedSourceAccountId ? { from_account_id: fixedSourceAccountId } : {}),
      to_account_id: toId,
      migrated_count: migratedIds.length,
      repository_ids: migratedIds,
      ...(remaining !== undefined ? { source_remaining_projects: remaining } : {}),
    };
  });
  runtime?.onSwitched?.(result.repository_ids as string[]);
  return result;
}

/**
 * Atomically migrates all or a specified subset of registered projects from `sourceAccountId` to `target_account_id`.
 * If any project fails readiness or concurrency validation, the entire batch rolls back with no partial mutation.
 */
export function migrateAccountProjects(
  store: Store,
  user: Actor,
  sourceAccountId: string,
  input: Json,
  runtime?: AccountSwitchRuntime,
): Json {
  superAdmin(user);
  fields(input, ['target_account_id', 'repository_ids']);
  const toId = text(input.target_account_id);
  if (toId === sourceAccountId) fail(400, 'same_target_account');

  let requestedIds: string[] | null = null;
  if (input.repository_ids !== undefined) {
    if (!Array.isArray(input.repository_ids) || !input.repository_ids.length || input.repository_ids.length > 1000) {
      return fail(400, 'invalid_repository_ids');
    }
    const rawIds: unknown[] = input.repository_ids;
    requestedIds = [...new Set(rawIds.map(item => text(item)))];
  }

  const result = store.transaction(() => {
    const sourceAccount = store.get('SELECT * FROM accounts WHERE id=?', sourceAccountId);
    if (!sourceAccount) return fail(404, 'account_not_found');
    const targetAccount = store.get('SELECT * FROM accounts WHERE id=?', toId);
    if (!targetAccount) return fail(404, 'account_not_found');
    if (!accountHasCredentials(store, targetAccount)) conflict('github_credentials_missing', '目标账号未配置有效凭据。');

    const sourceRepos = store.all('SELECT * FROM repositories WHERE account_id=? ORDER BY full_name, id', sourceAccountId);
    const byId = new Map(sourceRepos.map(row => [String(row.id), row]));
    let selected: Row[];
    if (requestedIds) {
      selected = [];
      for (const id of requestedIds) {
        const row = byId.get(id);
        if (!row) {
          if (!store.get('SELECT 1 FROM repositories WHERE id=?', id)) return fail(404, 'repository_not_found');
          conflict('repository_not_on_source_account', `项目 ${id} 当前未绑定在来源账号下。`);
        }
        selected.push(row);
      }
    } else {
      selected = sourceRepos;
    }

    if (!selected.length) conflict('account_has_no_projects', '来源账号下没有可迁移的已登记项目。');

    // Pre-validate every project in the batch before performing any mutation.
    for (const repo of selected) validateRepoSwitchPreconditions(store, repo, targetAccount, runtime);

    const migratedIds: string[] = [];
    for (const repo of selected) {
      const repoId = String(repo.id);
      applySingleRepoSwitch(store, user.id, repoId, sourceAccountId, toId);
      migratedIds.push(repoId);
    }
    store.audit(user.id, 'account.projects_migrated', `${sourceAccountId} -> ${toId} (${migratedIds.length})`);
    const remaining = Number(store.get('SELECT count(*) AS n FROM repositories WHERE account_id=?', sourceAccountId)!.n);
    return {
      migrated: true,
      from_account_id: sourceAccountId,
      to_account_id: toId,
      migrated_count: migratedIds.length,
      repository_ids: migratedIds,
      source_remaining_projects: remaining,
    };
  });
  runtime?.onSwitched?.(result.repository_ids as string[]);
  return result;
}

/** HTTP API handler for project account switching (project admin / super admin) and super-admin per-account batch migration. */
export function accountSwitchApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  runtime?: AccountSwitchRuntime,
): Json | undefined {
  const repoSwitch = /^\/api\/repositories\/([^/]+)\/account$/.exec(url.pathname);
  if (repoSwitch) {
    if (method !== 'PATCH') return fail(405, 'method_not_allowed');
    fields(input, ['account_id']);
    return switchRepositoryAccount(store, user, repoSwitch[1]!, text(input.account_id), runtime);
  }
  const migrate = /^\/api\/accounts\/([^/]+)\/migrate-projects$/.exec(url.pathname);
  if (migrate) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    superAdmin(user);
    return migrateAccountProjects(store, user, migrate[1]!, input, runtime);
  }
  return undefined;
}
