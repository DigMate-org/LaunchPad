import type { Store } from '../storage/database.js';
import { type Actor, repository } from '../app/auth.js';
import { authorize } from '../identity/authorization.js';
import { fail, fields, type Json } from '../core/security.js';
import {
  BOARD_CONFIG_LIMITS,
  parseProjectBoardConfigInput,
  readProjectBoardSettings,
  type ProjectBoardConfig,
} from './config.js';
import {
  boardOriginView,
  boardStatus,
  independentBoardOrigin,
  publishedRepositories,
  queueBoard,
  setRepositoryBoardVisibility,
} from './state.js';
import {
  BOARD_EXTENSION_LIMITS,
  createBoardExtension,
  deleteBoardExtensionRecord,
  getBoardExtensionDetail,
  getBoardExtensionRow,
  getBoardExtensionRun,
  listBoardExtensionRuns,
  listBoardExtensions,
  parseBoardExtensionDraftOverride,
  updateBoardExtension,
  type BoardExtensionDraftOverride,
  type BoardExtensionRunMode,
} from './extensions.js';
import {
  BOARD_SCRIPTS_LIMITS,
  deleteBoardScript,
  listBoardScripts,
  readBoardScript,
  saveBoardScript,
} from './scripts.js';
import {
  BOARD_DATA_LIMITS,
  deleteBoardData,
  listBoardData,
  readBoardData,
  saveBoardData,
} from './data.js';
import {
  buildBoardOidcConfigView,
  createBoardOidcRule,
  deleteBoardOidcRule,
  listBoardOidcUploads,
  updateBoardOidcRule,
} from './oidc.js';
import {
  buildBoardTaskDataConfigView,
  createBoardTaskDataRule,
  deleteBoardTaskDataRule,
  listBoardTaskDataWrites,
  updateBoardTaskDataRule,
} from './task-data.js';
import { assertHumanBoardAdminActor } from './management.js';
import type { PublicBoards } from './service.js';

function canConfigureRepository(user: Actor, repositoryId: string): boolean {
  try {
    if (user.context) authorize(user.context, 'config.write', { project_id: repositoryId });
    return true;
  } catch {
    return false;
  }
}

function canToggleRepositoryVisibility(store: Store, user: Actor, repositoryId: string): boolean {
  if (!canConfigureRepository(user, repositoryId)) return false;
  if (!user.context) return true;
  try {
    assertHumanBoardAdminActor(store, user.context);
    return true;
  } catch {
    return false;
  }
}

function assertBoardScriptsAccess(store: Store, user: Actor, repositoryId: string): void {
  if (user.context) {
    assertHumanBoardAdminActor(store, user.context);
    authorize(user.context, 'config.write', { project_id: repositoryId });
  }
}

function projectBoardView(store: Store, user: Actor, repositoryId: string): Json {
  const repo = store.get('SELECT id, full_name FROM repositories WHERE id=?', repositoryId);
  if (!repo) return fail(404, 'repository_not_found');
  const fullName = String(repo.full_name);
  const installedRow = store.get(
    `SELECT installed, private FROM installed_repositories
      WHERE repository_id=? ORDER BY installed DESC, synced_at DESC LIMIT 1`,
    repositoryId,
  );
  const jobRow = store.get(
    `SELECT active_path, last_collected_at, last_error, generation, collected_generation
       FROM public_board_jobs
      WHERE repository_id=?
      ORDER BY last_collected_at DESC, generation DESC LIMIT 1`,
    repositoryId,
  );
  const settings = readProjectBoardSettings(store, repositoryId, fullName);
  const live = boardStatus(store, repositoryId);
  const origin = boardOriginView(store);

  return {
    board: {
      enabled: live.enabled,
      enabled_explicit: settings.enabled_explicit,
      state: live.state,
      url: live.url,
      installed: installedRow ? Boolean(installedRow.installed) : false,
      private: installedRow ? Boolean(installedRow.private) : null,
      last_collected_at: jobRow && Number(jobRow.last_collected_at) > 0 ? Number(jobRow.last_collected_at) : null,
      last_error: typeof jobRow?.last_error === 'string' && jobRow.last_error ? jobRow.last_error : null,
      revision: settings.revision,
      updated_at: settings.updated_at,
      updated_by: settings.updated_by,
      config: settings.config,
    },
    board_origin: origin,
    can_configure: canConfigureRepository(user, repositoryId),
    can_toggle_visibility: canToggleRepositoryVisibility(store, user, repositoryId),
    limits: BOARD_CONFIG_LIMITS,
  };
}

export interface SaveProjectBoardSettingsResult {
  revision: number;
  config: ProjectBoardConfig;
  queued: boolean;
}

export function saveProjectBoardSettings(
  store: Store,
  repositoryId: string,
  input: Json,
  actorId: string,
  options: { expectedRevision?: number } = {},
): SaveProjectBoardSettingsResult {
  const repo = store.get('SELECT id, full_name FROM repositories WHERE id=?', repositoryId);
  if (!repo) return fail(404, 'repository_not_found');
  const fullName = String(repo.full_name);

  return store.transaction(() => {
    const current = readProjectBoardSettings(store, repositoryId, fullName);
    if (options.expectedRevision !== undefined && current.revision !== options.expectedRevision) {
      fail(409, 'board_config_revision_conflict');
    }
    const nextConfig = parseProjectBoardConfigInput(input, current.config, fullName);
    const nextRevision = current.revision + 1;
    const now = new Date().toISOString();
    const internalExplicit = input.internal_contributors === null
      ? false
      : input.internal_contributors !== undefined
        ? true
        : current.internal_contributors_explicit;
    const persisted: Record<string, unknown> = { ...nextConfig };
    if (!internalExplicit) delete persisted.internal_contributors;
    store.run(
      `INSERT INTO public_board_settings(repository_id, enabled, enabled_explicit, config_json, revision, updated_at, updated_by)
       VALUES(?, 0, 0, ?, ?, ?, ?)
       ON CONFLICT(repository_id) DO UPDATE SET
         config_json = excluded.config_json,
         revision = excluded.revision,
         updated_at = excluded.updated_at,
         updated_by = excluded.updated_by`,
      repositoryId,
      JSON.stringify(persisted),
      nextRevision,
      now,
      actorId,
    );
    store.audit(actorId, 'repository.board.config_updated', repositoryId, repositoryId);
    const published = publishedRepositories(store).find(row => String(row.repository_id) === repositoryId);
    const hasBoardOrigin = Boolean(independentBoardOrigin(store));
    if (published && hasBoardOrigin) {
      queueBoard(store, String(published.account_id), repositoryId, { immediate: true, scopes: ['all'] });
    }
    return {
      revision: nextRevision,
      config: nextConfig,
      queued: Boolean(published && hasBoardOrigin),
    };
  });
}

export async function publicBoardApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  boards?: PublicBoards,
  fallbackPublicOrigin?: string,
): Promise<Json | undefined> {
  // 1. Project board settings & built-in collect trigger.
  const baseMatch = /^\/api\/repositories\/([^/]+)\/board(?:\/(collect))?$/.exec(url.pathname);
  if (baseMatch) {
    const repoId = baseMatch[1]!;
    const sub = baseMatch[2];
    repository(store, user, repoId);

    if (!sub && method === 'GET') {
      return projectBoardView(store, user, repoId);
    }

    if (!sub && method === 'PATCH') {
      if (user.context) {
        assertHumanBoardAdminActor(store, user.context);
        authorize(user.context, 'config.write', { project_id: repoId });
      }
      fields(input, ['enabled']);
      if (typeof input.enabled !== 'boolean') return fail(400, 'invalid_board_enabled');
      setRepositoryBoardVisibility(store, repoId, input.enabled, user.id);
      return projectBoardView(store, user, repoId);
    }

    if (!sub && method === 'PUT') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      const expectedRevision = input.expected_revision;
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        return fail(400, 'expected_revision_required', 'expected_revision');
      }
      saveProjectBoardSettings(store, repoId, input, user.id, { expectedRevision });
      return projectBoardView(store, user, repoId);
    }

    if (sub === 'collect' && method === 'POST') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      fields(input, []);
      return store.transaction(() => {
        if (!independentBoardOrigin(store)) return fail(409, 'board_origin_required');
        const published = publishedRepositories(store).find(row => String(row.repository_id) === repoId);
        if (!published) return fail(409, 'board_not_enabled');
        queueBoard(store, String(published.account_id), repoId, { immediate: true, scopes: ['all'] });
        store.audit(user.id, 'repository.board.collect_requested', repoId, repoId);
        return projectBoardView(store, user, repoId);
      });
    }

    return fail(405, 'method_not_allowed');
  }

  // 2. Project independent board scripts directory: /api/repositories/:id/board/scripts
  const scriptsMatch = /^\/api\/repositories\/([^/]+)\/board\/scripts$/.exec(url.pathname);
  if (scriptsMatch) {
    const repoId = scriptsMatch[1]!;
    repository(store, user, repoId);
    assertBoardScriptsAccess(store, user, repoId);
    if (!boards) return fail(503, 'board_service_unavailable');

    if (method === 'GET') {
      const targetPath = url.searchParams.get('path');
      if (targetPath !== null) {
        const script = await readBoardScript(boards.directory, repoId, targetPath);
        return {
          script: script as unknown as Json,
          limits: BOARD_SCRIPTS_LIMITS as unknown as Json,
        };
      }
      const listed = await listBoardScripts(boards.directory, repoId);
      return listed as unknown as Json;
    }
    if (method === 'PUT') {
      const saved = await saveBoardScript(store, boards.directory, repoId, input, user.id);
      return saved as unknown as Json;
    }
    if (method === 'DELETE') {
      fields(input, ['path']);
      const targetPath = input.path !== undefined ? input.path : url.searchParams.get('path');
      const deleted = await deleteBoardScript(store, boards.directory, repoId, targetPath, user.id);
      return deleted as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  // 2b. Project board data storage ($BOARD_DATA_DIR): /api/repositories/:id/board/data
  const dataMatch = /^\/api\/repositories\/([^/]+)\/board\/data$/.exec(url.pathname);
  if (dataMatch) {
    const repoId = dataMatch[1]!;
    repository(store, user, repoId);
    assertBoardScriptsAccess(store, user, repoId);
    if (!boards) return fail(503, 'board_service_unavailable');

    if (method === 'GET') {
      const targetPath = url.searchParams.get('path');
      if (targetPath !== null) {
        const file = await readBoardData(boards.directory, repoId, targetPath);
        return {
          file: file as unknown as Json,
          limits: BOARD_DATA_LIMITS as unknown as Json,
        };
      }
      const prefix = url.searchParams.get('prefix') || undefined;
      const rawOffset = url.searchParams.get('offset');
      const rawLimit = url.searchParams.get('limit');
      const offset = rawOffset !== null && /^\d+$/.test(rawOffset) ? Number(rawOffset) : undefined;
      const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : undefined;
      const listed = await listBoardData(boards.directory, repoId, { prefix, offset, limit });
      return listed as unknown as Json;
    }
    if (method === 'PUT') {
      const saved = await saveBoardData(store, boards.directory, repoId, input, user.id);
      return saved as unknown as Json;
    }
    if (method === 'DELETE') {
      fields(input, ['path']);
      const targetPath = input.path !== undefined ? input.path : url.searchParams.get('path');
      const deleted = await deleteBoardData(store, boards.directory, repoId, targetPath, user.id);
      return deleted as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  // 2c. Project GitHub Actions OIDC upload rules: /api/repositories/:id/board/oidc-rules[/:ruleId]
  const oidcRulesMatch = /^\/api\/repositories\/([^/]+)\/board\/oidc-rules(?:\/([^/]+))?$/.exec(url.pathname);
  if (oidcRulesMatch) {
    const repoId = oidcRulesMatch[1]!;
    const ruleId = oidcRulesMatch[2] ? decodeURIComponent(oidcRulesMatch[2]!).trim() : undefined;
    repository(store, user, repoId);
    assertBoardScriptsAccess(store, user, repoId);

    if (!ruleId) {
      if (method === 'GET') {
        return buildBoardOidcConfigView(store, repoId, fallbackPublicOrigin);
      }
      if (method === 'POST') {
        const rule = createBoardOidcRule(store, repoId, input, user.id);
        return { rule: rule as unknown as Json };
      }
      return fail(405, 'method_not_allowed');
    }

    if (method === 'PUT') {
      const rule = updateBoardOidcRule(store, repoId, ruleId, input, user.id);
      return { rule: rule as unknown as Json };
    }
    if (method === 'DELETE') {
      fields(input, []);
      return deleteBoardOidcRule(store, repoId, ruleId, user.id) as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  // 2d. Project GitHub Actions OIDC upload receipts: /api/repositories/:id/board/oidc-uploads
  const oidcUploadsMatch = /^\/api\/repositories\/([^/]+)\/board\/oidc-uploads$/.exec(url.pathname);
  if (oidcUploadsMatch) {
    const repoId = oidcUploadsMatch[1]!;
    repository(store, user, repoId);
    assertBoardScriptsAccess(store, user, repoId);
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const rawLimit = url.searchParams.get('limit');
    const rawOffset = url.searchParams.get('offset');
    const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 30;
    const offset = rawOffset !== null && /^\d+$/.test(rawOffset) ? Number(rawOffset) : 0;
    return {
      uploads: listBoardOidcUploads(store, repoId, limit, offset) as unknown as Json,
    };
  }

  // 2e. Project AI Task Board Data Rules: /api/repositories/:id/board/task-data-rules[/:ruleId]
  const taskDataRulesMatch = /^\/api\/repositories\/([^/]+)\/board\/task-data-rules(?:\/([^/]+))?$/.exec(url.pathname);
  if (taskDataRulesMatch) {
    const repoId = taskDataRulesMatch[1]!;
    const ruleId = taskDataRulesMatch[2] ? decodeURIComponent(taskDataRulesMatch[2]!).trim() : undefined;
    repository(store, user, repoId);
    assertBoardScriptsAccess(store, user, repoId);

    if (!ruleId) {
      if (method === 'GET') {
        return buildBoardTaskDataConfigView(store, repoId);
      }
      if (method === 'POST') {
        const rule = createBoardTaskDataRule(store, repoId, input, user.id);
        return { rule: rule as unknown as Json };
      }
      return fail(405, 'method_not_allowed');
    }

    if (method === 'PUT') {
      const rule = updateBoardTaskDataRule(store, repoId, ruleId, input, user.id);
      return { rule: rule as unknown as Json };
    }
    if (method === 'DELETE') {
      fields(input, []);
      return deleteBoardTaskDataRule(store, repoId, ruleId, user.id) as unknown as Json;
    }
    return fail(405, 'method_not_allowed');
  }

  // 2f. Project AI Task Board Data Write Receipts: /api/repositories/:id/board/task-data-writes
  const taskDataWritesMatch = /^\/api\/repositories\/([^/]+)\/board\/task-data-writes$/.exec(url.pathname);
  if (taskDataWritesMatch) {
    const repoId = taskDataWritesMatch[1]!;
    repository(store, user, repoId);
    assertBoardScriptsAccess(store, user, repoId);
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const rawLimit = url.searchParams.get('limit');
    const rawOffset = url.searchParams.get('offset');
    const limit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 30;
    const offset = rawOffset !== null && /^\d+$/.test(rawOffset) ? Number(rawOffset) : 0;
    const taskId = url.searchParams.get('task_id') || undefined;
    return listBoardTaskDataWrites(store, repoId, { offset, limit, taskId }) as unknown as Json;
  }

  // 3. Project custom static-site tabs: /api/repositories/:id/board/extensions[/...]
  const extListMatch = /^\/api\/repositories\/([^/]+)\/board\/extensions$/.exec(url.pathname);
  if (extListMatch) {
    const repoId = extListMatch[1]!;
    repository(store, user, repoId);
    if (method === 'GET') {
      return {
        extensions: listBoardExtensions(store, repoId) as unknown as Json,
        board_origin: boardOriginView(store) as unknown as Json,
        can_configure: canConfigureRepository(user, repoId),
        limits: BOARD_EXTENSION_LIMITS as unknown as Json,
      };
    }
    if (method === 'POST') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      const created = createBoardExtension(store, repoId, input, user.id, {
        isSuperAdmin: user.role === 'super_admin',
      });
      if (boards) await boards.syncManifestAndPruneExtension(repoId).catch(() => {});
      return { extension: created as unknown as Json };
    }
    return fail(405, 'method_not_allowed');
  }

  const extMatch = /^\/api\/repositories\/([^/]+)\/board\/extensions\/([^/]+)(?:\/(runs)(?:\/([^/]+))?)?$/.exec(url.pathname);
  if (!extMatch) return undefined;

  const repoId = extMatch[1]!;
  let slug: string;
  try { slug = decodeURIComponent(extMatch[2]!).trim().toLowerCase(); } catch { return fail(404, 'board_extension_not_found'); }
  const sub = extMatch[3];
  const subId = extMatch[4];
  repository(store, user, repoId);

  if (!sub) {
    if (method === 'GET') {
      const detail = getBoardExtensionDetail(store, repoId, slug);
      if (!detail) return fail(404, 'board_extension_not_found');
      return {
        extension: detail as unknown as Json,
        board_origin: boardOriginView(store) as unknown as Json,
        can_configure: canConfigureRepository(user, repoId),
        limits: BOARD_EXTENSION_LIMITS as unknown as Json,
      };
    }
    if (method === 'PUT') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      const updated = updateBoardExtension(store, repoId, slug, input, user.id, {
        isSuperAdmin: user.role === 'super_admin',
      });
      if (boards && updated.metadataChanged) {
        await boards.syncManifestAndPruneExtension(repoId).catch(() => {});
      }
      return {
        extension: updated.detail as unknown as Json,
      };
    }
    if (method === 'DELETE') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      fields(input, []);
      const deleted = deleteBoardExtensionRecord(store, repoId, slug, user.id);
      if (boards) await boards.syncManifestAndPruneExtension(repoId, { removeSlug: deleted.slug }).catch(() => {});
      return deleted;
    }
    return fail(405, 'method_not_allowed');
  }

  if (sub === 'runs') {
    const row = getBoardExtensionRow(store, repoId, slug);
    if (!row) return fail(404, 'board_extension_not_found');
    const extId = String(row.id);
    if (method === 'GET') {
      if (!subId) {
        const limit = Number(url.searchParams.get('limit') || 25);
        return {
          runs: listBoardExtensionRuns(store, extId, Number.isFinite(limit) ? limit : 25) as unknown as Json,
        };
      }
      const run = getBoardExtensionRun(store, extId, subId);
      if (!run) return fail(404, 'board_extension_run_not_found');
      return { run: run as unknown as Json };
    }
    if (method === 'POST' && !subId) {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      fields(input, ['mode', 'draft']);
      const mode: BoardExtensionRunMode = input.mode === undefined
        ? 'dry_run'
        : (input.mode === 'dry_run' || input.mode === 'publish' ? input.mode : fail(400, 'invalid_board_extension_run_mode', 'mode'));
      let draft: BoardExtensionDraftOverride | undefined;
      if (input.draft !== undefined) {
        if (mode !== 'dry_run') return fail(400, 'board_extension_draft_dry_run_only', 'draft');
        draft = parseBoardExtensionDraftOverride(store, repoId, slug, input.draft, user.role === 'super_admin');
      }
      if (!boards) return fail(503, 'board_service_unavailable');
      store.audit(user.id, `repository.board.extension_${mode}_requested`, `${repoId}/${slug}`, repoId);
      const run = await boards.runExtension({
        repositoryId: repoId,
        slug,
        mode,
        triggerKind: 'manual',
        triggerRef: `user:${user.id}`,
        draft,
      });
      const freshDetail = getBoardExtensionDetail(store, repoId, slug);
      return {
        run: run as unknown as Json,
        ...(freshDetail ? { extension: freshDetail as unknown as Json } : {}),
      };
    }
    return fail(405, 'method_not_allowed');
  }

  return fail(404, 'not_found');
}
