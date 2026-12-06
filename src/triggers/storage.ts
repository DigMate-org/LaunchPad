import type { Store } from '../storage/database.js';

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
  `);
}
