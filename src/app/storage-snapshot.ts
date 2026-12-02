import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { Json } from '../core/security.js';
import type { ReadStore } from '../storage/sql-telemetry.js';
import { migrationProgress } from '../storage/migration.js';
import { unfinishedTaskWorkspaces, workspaceClasses } from '../projects/workspace-cleanup.js';
import { projectToolsQuotaBytes } from '../projects/tools.js';

export interface StorageComputerClassifyInput {
  repository_id: string;
  tasks: { name: string; bytes: number }[];
}

export interface StorageUnfinishedInput {
  repository_id: string;
  tasks?: { name: string; bytes: number }[];
}

export interface StorageDbSnapshotInput {
  /** Computers whose volume scan changed since the last refresh and need workspace classification. */
  classify: StorageComputerClassifyInput[];
  /** Repositories whose unfinished-workspace cache expired or whose scan changed (empty array when all cached). */
  unfinished_all?: boolean;
  /** Optional scan tasks per repository for sizing unfinished workspaces. */
  scanned_tasks: Record<string, { name: string; bytes: number }[]>;
  /** Repository IDs that can skip unfinished recomputation because their cache is still fresh. */
  cached_unfinished_repos: string[];
  /** Measured on-disk project-tools footprint per project from storageFootprint. */
  tools_footprint: Record<string, number>;
}

export interface StorageDbSnapshotResult {
  open_files: { repository_id: string; path: string }[];
  repository_ids: string[];
  classified: Record<string, Json | null>;
  unfinished: Record<string, Json | null>;
  project_tools: Record<string, Json>;
  cleanup: Record<string, Json>;
  compaction: Json | null;
  database: Json;
  migration: Json;
}

/** A database's size and free pages; PRAGMAs read the header, not the tables. */
export function databaseSize(db: DatabaseSync): Json {
  const value = (pragma: string) => Number(Object.values(db.prepare('PRAGMA ' + pragma).get() ?? {})[0] ?? 0);
  const pageSize = value('page_size'), pages = value('page_count'), free = value('freelist_count');
  const file = String((db.prepare('PRAGMA database_list').all() as { name: string; file: string }[]).find(row => row.name === 'main')?.file || '');
  let wal = 0;
  if (file) try { wal = statSync(file + '-wal').size; } catch {}
  return { bytes: pageSize * pages, pages, page_size: pageSize, free_pages: free, free_bytes: pageSize * free, wal_bytes: wal, auto_vacuum: value('auto_vacuum') };
}

/**
 * Pure read-only SQLite portion of `StorageReport.refresh()`.
 * Runs off the main event loop in the read-only SQLite worker pool on file-backed WAL databases
 * (zero write locks; single-writer mutations such as `noteTaskUsage` stay on the main thread).
 */
export function computeStorageDbSnapshot(store: ReadStore, input: StorageDbSnapshotInput): StorageDbSnapshotResult {
  return store.readTransaction(() => {
    const open_files = store.all('SELECT repository_id,path FROM trajectory_files WHERE closed_at IS NULL')
      .map(row => ({ repository_id: String(row.repository_id ?? ''), path: String(row.path ?? '') }));

    const classified: Record<string, Json | null> = {};
    for (const item of input.classify) {
      try {
        classified[item.repository_id] = workspaceClasses(store, item.repository_id, item.tasks) as unknown as Json;
      } catch (error) {
        console.error(`[storage] classifying project ${item.repository_id} workspaces failed:`, error);
        classified[item.repository_id] = null;
      }
    }

    const repository_ids = store.all('SELECT id FROM repositories').map(row => String(row.id));
    const skipUnfinished = new Set(input.cached_unfinished_repos);
    const unfinished: Record<string, Json | null> = {};
    for (const repoId of repository_ids) {
      if (skipUnfinished.has(repoId)) continue;
      const held = unfinishedTaskWorkspaces(store, repoId, input.scanned_tasks[repoId]);
      unfinished[repoId] = held.length ? (held as unknown as Json) : null;
    }

    const project_tools: Record<string, Json> = {};
    const toolsQuotaBytes = projectToolsQuotaBytes(store);
    if (store.hasTable('project_tool_state') && store.hasTable('project_tool_revisions')) {
      for (const row of store.all(`
        SELECT s.repository_id, s.active_revision,
          (SELECT count(*) FROM project_tool_revisions r WHERE r.repository_id=s.repository_id AND r.status IN ('active','retained')) AS revisions_count,
          coalesce((SELECT r.total_bytes FROM project_tool_revisions r WHERE r.repository_id=s.repository_id AND r.revision=s.active_revision), 0) AS logical_bytes
        FROM project_tool_state s
      `)) {
        const rid = String(row.repository_id);
        project_tools[rid] = {
          active_revision: Number.isSafeInteger(row.active_revision) ? Number(row.active_revision) : null,
          revisions_count: Number(row.revisions_count) || 0,
          logical_bytes: Number(row.logical_bytes) || 0,
          disk_bytes: typeof input.tools_footprint[rid] === 'number' ? input.tools_footprint[rid]! : null,
          quota_bytes: toolsQuotaBytes,
        };
      }
    }
    for (const [rid, diskBytes] of Object.entries(input.tools_footprint)) {
      if (!Object.hasOwn(project_tools, rid) && typeof diskBytes === 'number') {
        project_tools[rid] = { active_revision: null, revisions_count: 0, logical_bytes: 0, disk_bytes: diskBytes, quota_bytes: toolsQuotaBytes };
      }
    }

    let cleanup: Record<string, Json> = {}, compaction: Json | null = null;
    try { cleanup = JSON.parse(store.get("SELECT value FROM settings WHERE key='workspace_cleanup'")?.value ?? '{}'); } catch {}
    try { compaction = JSON.parse(store.get("SELECT value FROM settings WHERE key='compaction'")?.value ?? 'null'); } catch {}

    return {
      open_files,
      repository_ids,
      classified,
      unfinished,
      project_tools,
      cleanup,
      compaction,
      database: databaseSize(store.db),
      migration: migrationProgress(store) as unknown as Json,
    };
  });
}
