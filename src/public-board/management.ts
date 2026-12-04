import { createHash } from 'node:crypto';
import type { Store } from '../storage/database.js';
import type { Actor } from '../app/auth.js';
import { authorize, type ActorContext } from '../identity/authorization.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, type Json } from '../core/security.js';
import {
  BOARD_CONFIG_LIMITS,
  readProjectBoardSettings,
} from './config.js';
import {
  boardOriginView,
  boardStatus,
} from './state.js';
import { saveProjectBoardSettings } from './api.js';
import {
  BOARD_EXTENSION_LIMITS,
  createBoardExtension,
  decodeExtensionFileBytes,
  deleteBoardExtensionRecord,
  getBoardExtensionDetail,
  getBoardExtensionRow,
  getBoardExtensionVersion,
  listBoardExtensionRuns,
  listBoardExtensionVersions,
  listBoardExtensions,
  parseBoardExtensionDraftOverride,
  projectExtensionRow,
  rollbackBoardExtension,
  updateBoardExtension,
  type BoardExtensionDetailView,
  type BoardExtensionDraftOverride,
  type BoardExtensionRunMode,
} from './extensions.js';
import type { PublicBoards } from './service.js';

export const BOARD_MANAGEMENT_QUERIES = [
  'get_board_config',
  'list_board_extensions',
  'get_board_extension',
  'list_board_extension_versions',
  'list_board_extension_runs',
] as const;

export const BOARD_MANAGEMENT_COMMANDS = [
  'board.settings.update',
  'board.extension.save',
  'board.extension.run',
  'board.extension.rollback',
  'board.extension.delete',
] as const;

export const BOARD_MANAGEMENT_QUERY_SET = new Set<string>(BOARD_MANAGEMENT_QUERIES);
export const BOARD_MANAGEMENT_COMMAND_SET = new Set<string>(BOARD_MANAGEMENT_COMMANDS);

export function boardConsolePath(projectId: string): string {
  return `#/projects/${projectId}/board`;
}

/**
 * Enforces that only a human administrator's personal management assistant (or direct human session),
 * never a service principal or Feishu group-assistant binding, may mutate public-board config or extensions.
 */
export function assertHumanBoardAdminActor(store: Store, actor: ActorContext): void {
  const principal = store.get('SELECT kind FROM principals WHERE id=?', actor.principal_id);
  if (!principal || principal.kind !== 'human') fail(403, 'capability_forbidden');
  if (
    store.hasTable('channel_service_bindings')
    && store.get('SELECT 1 FROM channel_service_bindings WHERE principal_id=?', actor.principal_id)
  ) {
    fail(403, 'capability_forbidden');
  }
}

function canConfigureBoard(actor: ActorContext, repositoryId: string): boolean {
  try {
    authorize(actor, 'config.write', { project_id: repositoryId });
    return true;
  } catch {
    return false;
  }
}

function summarizeFileEntries(rawFiles: unknown): unknown {
  if (!Array.isArray(rawFiles)) return rawFiles;
  return rawFiles.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const f = item as Record<string, unknown>;
    const encoding = f.encoding === 'base64' ? 'base64' : 'utf8';
    const content = typeof f.content === 'string' ? f.content : '';
    const bytes = encoding === 'base64'
      ? Buffer.from(content.replace(/\s+/g, ''), 'base64')
      : Buffer.from(content, 'utf8');
    return {
      path: typeof f.path === 'string' ? f.path : '',
      encoding,
      ...(f.executable === true ? { executable: true } : {}),
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
}

/**
 * Strips raw file bodies before persisting `board.extension.save` / `board.extension.run` draft arguments
 * into `management_commands`, using redacted `cleanedArgs` for all scalar/metadata fields while computing
 * deterministic byte/SHA-256 summaries from `rawArgs` for idempotency hashing without storing secrets or
 * megabytes of source code in command history.
 */
export function sanitizeBoardExtensionCommandArgs(
  store: Store,
  projectId: string,
  operation: string,
  cleanedArgs: Json,
  rawArgs: Json = cleanedArgs,
): Json {
  let compact: Json = cleanedArgs;
  if (operation === 'board.extension.save' && rawArgs.files !== undefined) {
    compact = { ...cleanedArgs, files: summarizeFileEntries(rawArgs.files) as Json };
  } else if (operation === 'board.extension.run' && rawArgs.draft && typeof rawArgs.draft === 'object' && !Array.isArray(rawArgs.draft)) {
    const rawDraft = rawArgs.draft as Json;
    if (rawDraft.files !== undefined) {
      const baseDraft = (cleanedArgs.draft && typeof cleanedArgs.draft === 'object' && !Array.isArray(cleanedArgs.draft)
        ? cleanedArgs.draft
        : rawDraft) as Json;
      compact = {
        ...cleanedArgs,
        draft: {
          ...baseDraft,
          files: summarizeFileEntries(rawDraft.files) as Json,
        },
      };
    }
  }
  return configuredRedactor(store, projectId).clean(compact) as Json;
}

function stripExtensionDetailFiles(detail: BoardExtensionDetailView): Json {
  const { files, ...verWithoutFiles } = detail.current_version;
  return {
    ...detail,
    current_version: {
      ...verWithoutFiles,
      files: (files ?? []).map(f => ({
        path: f.path,
        encoding: f.encoding,
        ...(f.executable ? { executable: true } : {}),
        bytes: decodeExtensionFileBytes(f).length,
      })),
    },
  } as unknown as Json;
}

export function runBoardManagementQuery(
  store: Store,
  actor: ActorContext,
  user: Actor,
  operation: string,
  projectId: string,
  args: Record<string, any>,
  projectRevision: string,
): Json {
  assertHumanBoardAdminActor(store, actor);
  authorize(actor, 'config.write', { project_id: projectId });
  const repo = store.get('SELECT id, full_name FROM repositories WHERE id=?', projectId);
  if (!repo) return fail(404, 'repository_not_found');
  const fullName = String(repo.full_name);
  const origin = boardOriginView(store);
  const consolePath = boardConsolePath(projectId);

  if (operation === 'get_board_config') {
    const installedRow = store.get(
      `SELECT installed, private FROM installed_repositories
        WHERE repository_id=? ORDER BY installed DESC, synced_at DESC LIMIT 1`,
      projectId,
    );
    const jobRow = store.get(
      `SELECT active_path, last_collected_at, last_error, generation, collected_generation
         FROM public_board_jobs
        WHERE repository_id=?
        ORDER BY last_collected_at DESC, generation DESC LIMIT 1`,
      projectId,
    );
    const settings = readProjectBoardSettings(store, projectId, fullName);
    const live = boardStatus(store, projectId);
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      board_revision: settings.revision,
      board: {
        enabled: live.enabled,
        enabled_explicit: settings.enabled_explicit,
        state: live.state,
        url: live.url,
        installed: installedRow ? Boolean(installedRow.installed) : false,
        private: installedRow ? Boolean(installedRow.private) : null,
        last_collected_at: jobRow && Number(jobRow.last_collected_at) > 0 ? Number(jobRow.last_collected_at) : null,
        last_error: typeof jobRow?.last_error === 'string' && jobRow.last_error ? jobRow.last_error : null,
        updated_at: settings.updated_at,
        updated_by: settings.updated_by,
        config: settings.config,
      },
      board_origin: origin,
      can_configure: canConfigureBoard(actor, projectId),
      can_toggle_visibility: user.role === 'super_admin',
      limits: BOARD_CONFIG_LIMITS,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_board_extensions') {
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      board_origin: origin,
      extensions: listBoardExtensions(store, projectId),
      limits: BOARD_EXTENSION_LIMITS,
      console_path: consolePath,
    } as unknown as Json;
  }

  const slug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
  if (!slug) return fail(400, 'invalid_management_arguments', 'slug');

  if (operation === 'get_board_extension') {
    const detail = getBoardExtensionDetail(store, projectId, slug);
    if (!detail) return fail(404, 'board_extension_not_found');
    const includeFiles = args.include_files !== false;
    let selectedVersion = detail.current_version;
    if (args.version !== undefined) {
      const found = getBoardExtensionVersion(store, detail.id, Number(args.version), includeFiles);
      if (!found) return fail(404, 'board_extension_version_not_found');
      selectedVersion = found;
    } else if (!includeFiles) {
      selectedVersion = getBoardExtensionVersion(store, detail.id, detail.active_version, false) ?? detail.current_version;
    }
    return {
      project_id: projectId,
      project_name: fullName,
      revision: projectRevision,
      board_origin: origin,
      extension: {
        ...detail,
        current_version: selectedVersion,
      },
      console_path: consolePath,
    } as unknown as Json;
  }

  const extRow = getBoardExtensionRow(store, projectId, slug);
  if (!extRow) return fail(404, 'board_extension_not_found');
  const extId = String(extRow.id);
  const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0;
  const limit = Number.isSafeInteger(args.limit) && args.limit >= 1 ? Math.min(100, args.limit) : 25;

  if (operation === 'list_board_extension_versions') {
    const rows = listBoardExtensionVersions(store, extId, limit + 1, offset);
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return {
      project_id: projectId,
      slug: String(extRow.slug),
      revision: projectRevision,
      versions: slice,
      next_offset: hasMore ? offset + limit : null,
      console_path: consolePath,
    } as unknown as Json;
  }

  if (operation === 'list_board_extension_runs') {
    const rows = listBoardExtensionRuns(store, extId, limit + 1, offset);
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return {
      project_id: projectId,
      slug: String(extRow.slug),
      revision: projectRevision,
      runs: slice,
      next_offset: hasMore ? offset + limit : null,
      console_path: consolePath,
    } as unknown as Json;
  }

  return fail(400, 'unknown_management_query');
}

export async function executeBoardManagementCommand(
  store: Store,
  actor: ActorContext,
  user: Actor,
  operation: string,
  projectId: string,
  args: Json,
  boards?: PublicBoards,
): Promise<Json> {
  assertHumanBoardAdminActor(store, actor);
  const isSuperAdmin = user.role === 'super_admin';
  const configUrl = boardConsolePath(projectId);

  if (operation === 'board.settings.update') {
    const saved = saveProjectBoardSettings(store, projectId, args, user.id);
    const live = boardStatus(store, projectId);
    return {
      saved: true,
      project_id: projectId,
      board_revision: saved.revision,
      config: saved.config,
      board_url: live.url,
      queued: saved.queued,
      configuration_url: configUrl,
    } as unknown as Json;
  }

  if (operation === 'board.extension.save') {
    const slug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
    if (!slug) return fail(400, 'invalid_board_extension_slug', 'slug');
    const existing = getBoardExtensionRow(store, projectId, slug);
    if (!existing) {
      const created = createBoardExtension(store, projectId, args, user.id, { isSuperAdmin });
      if (boards) await boards.syncManifestAndPruneExtension(projectId).catch(() => {});
      return {
        created: true,
        version_created: true,
        extension: stripExtensionDetailFiles(created),
        configuration_url: configUrl,
      };
    }
    const { slug: _ignoredSlug, ...rest } = args;
    const current = projectExtensionRow(existing);
    const updated = updateBoardExtension(
      store,
      projectId,
      slug,
      { ...rest, expected_revision: current.revision },
      user.id,
      { isSuperAdmin },
    );
    if (boards && updated.metadataChanged) {
      await boards.syncManifestAndPruneExtension(
        projectId,
        updated.renderModeChanged && updated.detail.render_mode !== 'custom_app'
          ? { pruneAppSlug: slug }
          : {},
      ).catch(() => {});
    }
    return {
      created: false,
      version_created: updated.versionCreated,
      extension: stripExtensionDetailFiles(updated.detail),
      configuration_url: configUrl,
    };
  }

  if (operation === 'board.extension.run') {
    if (!boards) return fail(503, 'board_service_unavailable');
    const slug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
    if (!slug) return fail(400, 'invalid_board_extension_slug', 'slug');
    const mode: BoardExtensionRunMode = args.mode === undefined
      ? 'dry_run'
      : (args.mode === 'dry_run' || args.mode === 'publish' ? args.mode : fail(400, 'invalid_board_extension_run_mode', 'mode'));
    let version: number | undefined;
    if (args.version !== undefined) {
      if (typeof args.version !== 'number' || !Number.isSafeInteger(args.version) || args.version < 1) {
        return fail(400, 'invalid_board_extension_version', 'version');
      }
      if (mode !== 'dry_run') return fail(400, 'board_extension_version_dry_run_only', 'version');
      version = args.version;
    }
    let draft: BoardExtensionDraftOverride | undefined;
    if (args.draft !== undefined) {
      if (mode !== 'dry_run') return fail(400, 'board_extension_draft_dry_run_only', 'draft');
      draft = parseBoardExtensionDraftOverride(store, projectId, slug, args.draft, isSuperAdmin);
    }
    store.audit(user.id, `repository.board.extension_${mode}_requested`, `${projectId}/${slug}`, projectId);
    const run = await boards.runExtension({
      repositoryId: projectId,
      slug,
      mode,
      triggerKind: 'assistant',
      triggerRef: `principal:${actor.principal_id}`,
      version,
      draft,
    });
    const fresh = getBoardExtensionDetail(store, projectId, slug);
    const live = boardStatus(store, projectId);
    return {
      run: run as unknown as Json,
      ...(fresh ? { extension: stripExtensionDetailFiles(fresh) } : {}),
      board_url: live.url ? `${live.url}#${encodeURIComponent(slug)}` : null,
      configuration_url: configUrl,
    };
  }

  if (operation === 'board.extension.rollback') {
    const slug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
    if (!slug) return fail(400, 'invalid_board_extension_slug', 'slug');
    const existing = getBoardExtensionRow(store, projectId, slug);
    if (!existing) return fail(404, 'board_extension_not_found');
    const current = projectExtensionRow(existing);
    const rolled = rollbackBoardExtension(
      store,
      projectId,
      slug,
      { expected_revision: current.revision, version: args.version },
      user.id,
    );
    if (boards) await boards.syncManifestAndPruneExtension(projectId).catch(() => {});
    return {
      rolled_back: true,
      extension: stripExtensionDetailFiles(rolled),
      configuration_url: configUrl,
    };
  }

  if (operation === 'board.extension.delete') {
    const slug = typeof args.slug === 'string' ? args.slug.trim().toLowerCase() : '';
    if (!slug) return fail(400, 'invalid_board_extension_slug', 'slug');
    const deleted = deleteBoardExtensionRecord(store, projectId, slug, user.id);
    if (boards) await boards.syncManifestAndPruneExtension(projectId, { removeSlug: deleted.slug }).catch(() => {});
    return {
      ...deleted,
      configuration_url: configUrl,
    };
  }

  return fail(409, operation.replaceAll('.', '_') + '_not_registered');
}
