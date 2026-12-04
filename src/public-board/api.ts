import type { Store } from '../storage/database.js';
import { type Actor, repository } from '../app/auth.js';
import { authorize } from '../identity/authorization.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, fields, object, type Json } from '../core/security.js';
import {
  BOARD_CONFIG_LIMITS,
  parseProjectBoardConfigInput,
  readProjectBoardSettings,
} from './config.js';
import {
  boardOriginView,
  boardStatus,
  publishedRepositories,
  queueBoard,
} from './state.js';
import {
  assertBoardExtensionGithubReadSupported,
  BOARD_EXTENSION_LIMITS,
  createBoardExtension,
  deleteBoardExtensionRecord,
  getBoardExtensionDetail,
  getBoardExtensionRow,
  getBoardExtensionRun,
  getBoardExtensionVersion,
  listBoardExtensionRuns,
  listBoardExtensionVersions,
  listBoardExtensions,
  parseBoardExtensionRuntimeInput,
  projectExtensionRow,
  rollbackBoardExtension,
  updateBoardExtension,
  validateBoardExtensionEntryCommand,
  validateBoardExtensionFiles,
  validateBoardExtensionRenderMode,
  type BoardExtensionRunMode,
} from './extensions.js';
import type { BoardExtensionDraftOverride } from './extension-runner.js';
import type { PublicBoards } from './service.js';

function canConfigureRepository(user: Actor, repositoryId: string): boolean {
  try {
    if (user.context) authorize(user.context, 'config.write', { project_id: repositoryId });
    return true;
  } catch {
    return false;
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
    can_toggle_visibility: user.role === 'super_admin',
    limits: BOARD_CONFIG_LIMITS,
  };
}

function parseDraftOverride(
  store: Store,
  repositoryId: string,
  extSlug: string,
  rawDraft: unknown,
  isSuperAdmin: boolean,
): BoardExtensionDraftOverride {
  const draft = object(rawDraft);
  fields(draft, ['entry_command', 'files', 'runtime', 'render_mode']);
  const extRow = getBoardExtensionRow(store, repositoryId, extSlug);
  if (!extRow) return fail(404, 'board_extension_not_found');
  const ext = projectExtensionRow(extRow);
  const activeVersion = getBoardExtensionVersion(store, ext.id, ext.active_version, true);
  if (!activeVersion) return fail(500, 'board_extension_version_missing');

  const redactorValues = [
    ...new Set([...configuredRedactor(store).values, ...configuredRedactor(store, repositoryId).values]),
  ];
  const entryCommand = draft.entry_command !== undefined
    ? validateBoardExtensionEntryCommand(draft.entry_command, redactorValues, 'draft.entry_command')
    : activeVersion.entry_command;
  const files = draft.files !== undefined
    ? validateBoardExtensionFiles(draft.files, redactorValues, 'draft.files').files
    : (activeVersion.files ?? []);
  const runtime = draft.runtime !== undefined
    ? parseBoardExtensionRuntimeInput(draft.runtime, ext.runtime, { isSuperAdmin, field: 'draft.runtime' })
    : ext.runtime;
  assertBoardExtensionGithubReadSupported(store, repositoryId, runtime.github_read, 'draft.runtime.github_read');
  const renderMode = draft.render_mode !== undefined
    ? validateBoardExtensionRenderMode(draft.render_mode, 'draft.render_mode')
    : ext.render_mode;

  return {
    entry_command: entryCommand,
    files,
    runtime,
    render_mode: renderMode,
  };
}

export async function publicBoardApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
  boards?: PublicBoards,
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

    if (!sub && method === 'PUT') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      const expectedRevision = input.expected_revision;
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        fail(400, 'expected_revision_required', 'expected_revision');
      }
      const repo = store.get('SELECT id, full_name FROM repositories WHERE id=?', repoId);
      if (!repo) return fail(404, 'repository_not_found');
      const fullName = String(repo.full_name);

      return store.transaction(() => {
        const current = readProjectBoardSettings(store, repoId, fullName);
        if (current.revision !== expectedRevision) {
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
        const serialized = JSON.stringify(persisted);
        store.run(
          `INSERT INTO public_board_settings(repository_id, enabled, enabled_explicit, config_json, revision, updated_at, updated_by)
           VALUES(?, 0, 0, ?, ?, ?, ?)
           ON CONFLICT(repository_id) DO UPDATE SET
             config_json = excluded.config_json,
             revision = excluded.revision,
             updated_at = excluded.updated_at,
             updated_by = excluded.updated_by`,
          repoId,
          serialized,
          nextRevision,
          now,
          user.id,
        );
        store.audit(user.id, 'repository.board.config_updated', repoId, repoId);
        const published = publishedRepositories(store).find(row => String(row.repository_id) === repoId);
        if (published) {
          queueBoard(store, String(published.account_id), repoId, { immediate: true, scopes: ['all'] });
        }
        return projectBoardView(store, user, repoId);
      });
    }

    if (sub === 'collect' && method === 'POST') {
      if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
      fields(input, []);
      return store.transaction(() => {
        const published = publishedRepositories(store).find(row => String(row.repository_id) === repoId);
        if (!published) return fail(409, 'board_not_enabled');
        queueBoard(store, String(published.account_id), repoId, { immediate: true, scopes: ['all'] });
        store.audit(user.id, 'repository.board.collect_requested', repoId, repoId);
        return projectBoardView(store, user, repoId);
      });
    }

    return fail(405, 'method_not_allowed');
  }

  // 2. Project board extension collection: /api/repositories/:id/board/extensions[/...]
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

  const extMatch = /^\/api\/repositories\/([^/]+)\/board\/extensions\/([^/]+)(?:\/(versions|rollback|runs)(?:\/([^/]+))?)?$/.exec(url.pathname);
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
        await boards.syncManifestAndPruneExtension(
          repoId,
          updated.renderModeChanged && updated.detail.render_mode !== 'custom_app'
            ? { pruneAppSlug: slug }
            : {},
        ).catch(() => {});
      }
      return {
        extension: updated.detail as unknown as Json,
        version_created: updated.versionCreated,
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

  if (sub === 'versions') {
    if (method !== 'GET') return fail(405, 'method_not_allowed');
    const row = getBoardExtensionRow(store, repoId, slug);
    if (!row) return fail(404, 'board_extension_not_found');
    const extId = String(row.id);
    if (!subId) {
      const limit = Number(url.searchParams.get('limit') || 50);
      return {
        versions: listBoardExtensionVersions(store, extId, Number.isFinite(limit) ? limit : 50) as unknown as Json,
      };
    }
    if (!/^[1-9]\d*$/.test(subId)) return fail(404, 'board_extension_version_not_found');
    const version = getBoardExtensionVersion(store, extId, Number(subId), true);
    if (!version) return fail(404, 'board_extension_version_not_found');
    return { version: version as unknown as Json };
  }

  if (sub === 'rollback' && !subId) {
    if (method !== 'POST') return fail(405, 'method_not_allowed');
    if (user.context) authorize(user.context, 'config.write', { project_id: repoId });
    const detail = rollbackBoardExtension(store, repoId, slug, input, user.id);
    if (boards) await boards.syncManifestAndPruneExtension(repoId).catch(() => {});
    return { extension: detail as unknown as Json };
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
      fields(input, ['mode', 'version', 'draft']);
      const mode: BoardExtensionRunMode = input.mode === undefined
        ? 'dry_run'
        : (input.mode === 'dry_run' || input.mode === 'publish' ? input.mode : fail(400, 'invalid_board_extension_run_mode', 'mode'));
      let version: number | undefined;
      if (input.version !== undefined) {
        if (typeof input.version !== 'number' || !Number.isSafeInteger(input.version) || input.version < 1) {
          return fail(400, 'invalid_board_extension_version', 'version');
        }
        if (mode !== 'dry_run') {
          return fail(400, 'board_extension_version_dry_run_only', 'version');
        }
        version = input.version;
      }
      let draft: BoardExtensionDraftOverride | undefined;
      if (input.draft !== undefined) {
        if (mode !== 'dry_run') return fail(400, 'board_extension_draft_dry_run_only', 'draft');
        draft = parseDraftOverride(store, repoId, slug, input.draft, user.role === 'super_admin');
      }
      if (!boards) return fail(503, 'board_service_unavailable');
      store.audit(user.id, `repository.board.extension_${mode}_requested`, `${repoId}/${slug}`, repoId);
      const run = await boards.runExtension({
        repositoryId: repoId,
        slug,
        mode,
        triggerKind: 'manual',
        triggerRef: `user:${user.id}`,
        version,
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
