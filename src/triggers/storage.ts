import type { Store } from '../storage/database.js';
import type { Json } from '../core/security.js';

const WORKFLOW_RUN_METADATA_MAX_AGE_MS = 14 * 86_400_000;
const WORKFLOW_RUN_METADATA_MAX_ROWS_PER_REPO = 2000;

export type WorkflowJobMetadataSource =
  | 'payload'
  | 'workflow_run_metadata'
  | 'schedule_guard_dispatch'
  | 'bot_workflow_dispatch'
  | 'schedule_guard_workflow_name'
  | 'workflow_run_name'
  | 'none';

export interface ResolvedWorkflowJobMetadata {
  workflow_path: string | null;
  workflow_name: string | null;
  trigger_event: string | null;
  source: WorkflowJobMetadataSource;
}

export function eventTriggerStorage(store: Store): void {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS project_event_triggers(
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK(event_type IN ('workflow_run','workflow_job','board_data.uploaded')),
      creator_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      maintainer_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      approver_id TEXT,
      authorization_revision INTEGER NOT NULL,
      grant_snapshot TEXT NOT NULL,
      spec TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL CHECK(state IN ('active','paused','deleted')),
      reason TEXT,
      last_triggered_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_project_event_triggers_project
      ON project_event_triggers(project_id, state, event_type);

    CREATE TABLE IF NOT EXISTS project_event_trigger_runs(
      id TEXT PRIMARY KEY,
      trigger_id TEXT NOT NULL REFERENCES project_event_triggers(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      dedup_key TEXT NOT NULL,
      event_type TEXT NOT NULL,
      delivery_id TEXT,
      task_id TEXT,
      status TEXT NOT NULL CHECK(status IN (
        'created',
        'skipped_bot_dispatched',
        'skipped_cooldown',
        'skipped_budget',
        'skipped_overlap',
        'skipped_disabled',
        'skipped_auth'
      )),
      reason TEXT,
      facts_json TEXT NOT NULL DEFAULT '{}',
      day INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(trigger_id, dedup_key)
    );
    CREATE INDEX IF NOT EXISTS idx_project_event_trigger_runs_trigger_day
      ON project_event_trigger_runs(trigger_id, day, status);
    CREATE INDEX IF NOT EXISTS idx_project_event_trigger_runs_project
      ON project_event_trigger_runs(project_id, created_at_ms DESC);

    -- Lightweight (repository_id, run_id) -> workflow_path/name/event cache populated from
    -- incoming workflow_run webhooks so real GitHub workflow_job payloads (which omit workflow.path)
    -- can match filters.workflow file paths with zero outbound GitHub API calls.
    CREATE TABLE IF NOT EXISTS workflow_run_metadata(
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      run_id INTEGER NOT NULL,
      workflow_path TEXT,
      workflow_name TEXT,
      trigger_event TEXT,
      head_branch TEXT,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY(repository_id, run_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_run_metadata_repo_updated
      ON workflow_run_metadata(repository_id, updated_at_ms DESC);
  `);
}

function cleanText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

/**
 * Records lightweight workflow_path / workflow_name / trigger_event metadata from any incoming
 * `workflow_run` webhook (`requested`, `in_progress`, `completed`) for later zero-API lookup
 * when `workflow_job` webhooks arrive (GitHub's `workflow_job` payload omits `workflow.path`).
 */
export function recordWorkflowRunMetadata(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  nowMs = Date.now(),
): void {
  if (event !== 'workflow_run') return;
  if (!store.hasTable('workflow_run_metadata')) return;
  const p = payload as any;
  const run = p?.workflow_run;
  if (!run || typeof run !== 'object') return;
  const runId = Number(run.id);
  if (!Number.isSafeInteger(runId) || runId < 1) return;

  const wf = p?.workflow && typeof p.workflow === 'object' ? p.workflow : null;
  const wfPath = cleanText(wf?.path ?? run.path, 260);
  const wfName = cleanText(wf?.name ?? run.name, 200);
  const triggerEvent = cleanText(run.event, 80)?.toLowerCase() ?? null;
  const headBranch = cleanText(run.head_branch, 200);
  if (!wfPath && !wfName && !triggerEvent) return;

  store.run(
    `INSERT INTO workflow_run_metadata
      (repository_id, run_id, workflow_path, workflow_name, trigger_event, head_branch, updated_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(repository_id, run_id) DO UPDATE SET
       workflow_path = COALESCE(excluded.workflow_path, workflow_run_metadata.workflow_path),
       workflow_name = COALESCE(excluded.workflow_name, workflow_run_metadata.workflow_name),
       trigger_event = COALESCE(excluded.trigger_event, workflow_run_metadata.trigger_event),
       head_branch = COALESCE(excluded.head_branch, workflow_run_metadata.head_branch),
       updated_at_ms = excluded.updated_at_ms`,
    repositoryId,
    runId,
    wfPath,
    wfName,
    triggerEvent,
    headBranch,
    nowMs,
  );

  // Bounded retention: cheap indexed cutoff on expiry, plus periodic cap at 2,000 rows per repo.
  store.run(
    'DELETE FROM workflow_run_metadata WHERE repository_id=? AND updated_at_ms<?',
    repositoryId,
    nowMs - WORKFLOW_RUN_METADATA_MAX_AGE_MS,
  );
  if (runId % 50 === 0) {
    store.run(
      `DELETE FROM workflow_run_metadata
        WHERE repository_id=?
          AND run_id NOT IN (
            SELECT run_id FROM workflow_run_metadata
             WHERE repository_id=?
             ORDER BY updated_at_ms DESC, run_id DESC
             LIMIT ?
          )`,
      repositoryId,
      repositoryId,
      WORKFLOW_RUN_METADATA_MAX_ROWS_PER_REPO,
    );
  }
}

/**
 * Resolves `workflow_path`, `workflow_name`, and `trigger_event` for a `workflow_job` webhook
 * payload using local control-plane tables (zero outbound GitHub API calls).
 */
export function resolveWorkflowJobMetadata(
  store: Store,
  repositoryId: string,
  payload: Json,
): ResolvedWorkflowJobMetadata {
  const p = payload as any;
  const job = p?.workflow_job && typeof p.workflow_job === 'object' ? p.workflow_job : null;
  const wf = p?.workflow && typeof p.workflow === 'object' ? p.workflow : null;

  let wfPath = cleanText(wf?.path, 260);
  let wfName = cleanText(job?.workflow_name ?? wf?.name, 200);
  let triggerEvent: string | null = null;
  let source: WorkflowJobMetadataSource = wfPath ? 'payload' : 'none';

  const runIdRaw = job?.run_id;
  const runId = Number.isSafeInteger(Number(runIdRaw)) && Number(runIdRaw) > 0 ? Number(runIdRaw) : null;

  if (runId !== null) {
    if (store.hasTable('workflow_run_metadata')) {
      const row = store.get(
        'SELECT workflow_path, workflow_name, trigger_event FROM workflow_run_metadata WHERE repository_id=? AND run_id=?',
        repositoryId,
        runId,
      );
      if (row) {
        if (!wfPath && typeof row.workflow_path === 'string' && row.workflow_path.trim()) {
          wfPath = row.workflow_path.trim();
          source = 'workflow_run_metadata';
        }
        if (!wfName && typeof row.workflow_name === 'string' && row.workflow_name.trim()) {
          wfName = row.workflow_name.trim();
        }
        if (typeof row.trigger_event === 'string' && row.trigger_event.trim()) {
          triggerEvent = row.trigger_event.trim().toLowerCase();
        }
      }
    }
    if (!wfPath && store.hasTable('actions_schedule_guard_dispatches')) {
      const row = store.get(
        `SELECT workflow_path FROM actions_schedule_guard_dispatches
          WHERE repository_id=? AND dispatch_run_id=?
          ORDER BY dispatched_at_ms DESC LIMIT 1`,
        repositoryId,
        runId,
      );
      if (row && typeof row.workflow_path === 'string' && row.workflow_path.trim()) {
        wfPath = row.workflow_path.trim();
        source = 'schedule_guard_dispatch';
        if (!triggerEvent) triggerEvent = 'workflow_dispatch';
      }
    }
    if (!wfPath && store.hasTable('bot_workflow_dispatches')) {
      const row = store.get(
        `SELECT workflow FROM bot_workflow_dispatches
          WHERE repository_id=? AND run_id=?
          ORDER BY dispatched_at_ms DESC LIMIT 1`,
        repositoryId,
        runId,
      );
      const rawWf = row && typeof row.workflow === 'string' ? row.workflow.trim() : '';
      if (rawWf && /\.ya?ml$/i.test(rawWf)) {
        wfPath = rawWf.includes('/') ? rawWf : `.github/workflows/${rawWf}`;
        source = 'bot_workflow_dispatch';
        if (!triggerEvent) triggerEvent = 'workflow_dispatch';
      }
    }
  }

  // Fallback for out-of-order workflow_job webhooks arriving before workflow_run.requested:
  // resolve by workflow_name ONLY when the union of known workflow paths in this repo is unambiguous.
  if (!wfPath && wfName) {
    const candidatePaths = new Set<string>();
    let matchedGuard = false;
    if (store.hasTable('actions_schedule_guard_workflows')) {
      const matches = store.all(
        `SELECT DISTINCT workflow_path FROM actions_schedule_guard_workflows
          WHERE repository_id=? AND lower(workflow_name)=lower(?)
          LIMIT 2`,
        repositoryId,
        wfName,
      );
      for (const m of matches) {
        if (typeof m?.workflow_path === 'string' && m.workflow_path.trim()) {
          candidatePaths.add(m.workflow_path.trim());
          matchedGuard = true;
        }
      }
    }
    if (candidatePaths.size < 2 && store.hasTable('workflow_run_metadata')) {
      const matches = store.all(
        `SELECT DISTINCT workflow_path FROM workflow_run_metadata
          WHERE repository_id=? AND lower(workflow_name)=lower(?) AND workflow_path IS NOT NULL
          LIMIT 2`,
        repositoryId,
        wfName,
      );
      for (const m of matches) {
        if (typeof m?.workflow_path === 'string' && m.workflow_path.trim()) {
          candidatePaths.add(m.workflow_path.trim());
        }
      }
    }
    if (candidatePaths.size === 1) {
      wfPath = [...candidatePaths][0]!;
      source = matchedGuard ? 'schedule_guard_workflow_name' : 'workflow_run_name';
    }
  }

  return { workflow_path: wfPath, workflow_name: wfName, trigger_event: triggerEvent, source };
}
