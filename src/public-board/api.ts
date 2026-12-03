import type { Store } from '../storage/database.js';
import { type Actor, repository } from '../app/auth.js';
import { authorize } from '../identity/authorization.js';
import { fail, fields, type Json } from '../core/security.js';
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
  const canConfigure = (() => {
    try {
      if (user.context) authorize(user.context, 'config.write', { project_id: repositoryId });
      return true;
    } catch {
      return false;
    }
  })();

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
    can_configure: canConfigure,
    can_toggle_visibility: user.role === 'super_admin',
    limits: BOARD_CONFIG_LIMITS,
  };
}

export async function publicBoardApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  input: Json,
): Promise<Json | undefined> {
  const match = /^\/api\/repositories\/([^/]+)\/board(?:\/(collect))?$/.exec(url.pathname);
  if (!match) return undefined;
  const repoId = match[1]!;
  const sub = match[2];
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
