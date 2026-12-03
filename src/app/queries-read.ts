import type { ReadStore } from '../storage/sql-telemetry.js';
import type { Json } from '../core/security.js';
import { taskOriginsForDisplay } from '../tasks/origin-display.js';
import { withTaskMetrics } from '../metrics/accounting.js';
import { explainFailure } from '../agent/failures.js';
import { taskGroupSQL } from './project-activity.js';
import { attachExternalLinks, parseTaskTargetMeta, taskTargetSelectSQL } from '../tasks/external-links.js';
import { attachTaskRoleFlows } from '../roles/flow.js';

export const completedGroupSQL = "status IN ('succeeded','pr_opened','completed')";
export const taskListGroups: Record<string, string> = { ...taskGroupSQL, completed: completedGroupSQL };

const safeResult = (raw: unknown) => {
  if (!raw || typeof raw !== 'string') return null;
  try { return JSON.parse(raw); } catch { return null; }
};

export const publicTask = (row: Record<string, any>) => ({
  id: row.id,
  repository_id: row.repository_id,
  full_name: row.full_name,
  kind: row.kind,
  status: row.status,
  summary: row.summary,
  priority: row.priority,
  queue_seq: row.queue_seq,
  object_number: row.object_number,
  target: parseTaskTargetMeta(row.target_meta),
  head_sha: row.head_sha,
  source_task_id: row.source_task_id,
  generation: row.generation,
  phase: row.phase,
  error_code: row.error_code,
  error_cause: explainFailure(row.error_code, row.status, row.error_detail, row.retry_cycle_started_at),
  retry_count: row.retry_count,
  retry_cycle_started_at: row.retry_cycle_started_at,
  next_run_at: row.next_run_at,
  pushed_sha: row.pushed_sha || null,
  attempt: row.attempt,
  result: safeResult(row.result),
  created_at: row.created_at,
  updated_at: row.updated_at,
});

export const publicTaskColumns = 'id,repository_id,kind,status,summary,priority,queue_seq,object_number,head_sha,source_task_id,generation,phase,error_code,retry_count,retry_cycle_started_at,next_run_at,attempt,result,created_at,updated_at';
export const pushedSha = "(SELECT json_extract(data,'$.remote_sha') FROM development_candidates WHERE task_id=tasks.id) AS pushed_sha";
export const repositoryName = '(SELECT full_name FROM repositories WHERE id=tasks.repository_id) AS full_name';
export const taskTargetMeta = `${taskTargetSelectSQL()} AS target_meta`;
export const faultDetail = "(SELECT json_extract(content,'$.detail') FROM task_logs WHERE task_id=tasks.id AND json_valid(content) AND json_extract(content,'$.type')='fault' AND json_extract(content,'$.code')=tasks.error_code ORDER BY rowid DESC LIMIT 1)";

export interface TasksListQueryInput {
  clauses: string[];
  filterArgs: (string | number)[];
  repositoryScope: string;
  repositoryArgs: (string | number)[];
  repo: string | null;
  trigger: string | null;
  rawSearch: string;
  selected: string | null;
  summaryRequested: boolean;
  scheduledCountRequested: boolean;
  flowRequested: boolean;
  limit: number;
  offset: number;
  nowMs: number;
}

/** Pure read-only SQLite execution for `GET /api/tasks` inside a read snapshot (`BEGIN DEFERRED`). */
export function readTasksList(store: ReadStore, input: TasksListQueryInput): Json {
  // Both timers and run-now emit schedule.due. Seek by task ID from timer events in scope.
  const scheduledTaskRows = `(SELECT DISTINCT link.task_id, event.repository_id AS trigger_repository_id FROM dispatch_events event
    JOIN schedule_occurrences occurrence ON occurrence.id=CASE WHEN json_valid(event.facts) THEN json_extract(event.facts,'$.occurrence_id') END
      AND occurrence.project_id=event.repository_id AND occurrence.source='timer'
    JOIN task_events link ON link.event_id=event.id AND link.relation='created'
    WHERE event.type='schedule.due' AND event.source='schedule' AND ${input.repositoryScope}) scheduled
    CROSS JOIN tasks ON tasks.id=scheduled.task_id AND tasks.repository_id=scheduled.trigger_repository_id`;
  const scheduledArgs = [...input.repositoryArgs, ...input.filterArgs];
  const scheduledOnly = input.trigger === 'scheduled';
  const taskRows = scheduledOnly ? scheduledTaskRows : 'tasks';
  const listArgs = scheduledOnly ? scheduledArgs : input.filterArgs;
  const filters = input.clauses.join(' AND ');
  const selected = input.selected && input.selected !== 'all' ? `${filters} AND ${taskListGroups[input.selected]}` : filters;
  const execute = () => {
    const summary = input.summaryRequested
      ? {
          ...store.get(
            `SELECT COUNT(*) AS "all",${Object.entries(taskGroupSQL).map(([key, sql]) => `COALESCE(SUM(CASE WHEN ${sql} THEN 1 ELSE 0 END),0) AS ${key}`).join(',')}
             FROM ${taskRows} WHERE ${filters}`,
            ...listArgs,
          ),
          sampled_at: new Date().toISOString(),
        }
      : undefined;
    const projectTotal = input.summaryRequested && input.repo && (input.trigger || input.rawSearch)
      ? Number(store.get(`SELECT COUNT(*) AS n FROM tasks WHERE ${input.repositoryScope}`, ...input.repositoryArgs)?.n ?? 0)
      : undefined;
    const completedCount = input.flowRequested
      ? Number(store.get(`SELECT COUNT(*) AS n FROM ${taskRows} WHERE ${filters} AND ${completedGroupSQL}`, ...listArgs)?.n ?? 0)
      : undefined;
    const scheduledCount = input.scheduledCountRequested
      ? Number(store.get(`SELECT COUNT(*) AS n FROM ${scheduledTaskRows} WHERE ${selected}`, ...scheduledArgs)?.n ?? 0)
      : undefined;
    const rows = store.all(
      `SELECT ${publicTaskColumns},${repositoryName},${pushedSha},${taskTargetMeta},CASE WHEN error_code='model_unavailable' THEN ${faultDetail} END AS error_detail
       FROM ${taskRows} WHERE ${selected}
       ORDER BY ${input.selected === 'attention' ? 'updated_at ASC,id ASC' : 'created_at DESC,id DESC'} LIMIT ? OFFSET ?`,
      ...listArgs,
      input.limit,
      input.offset,
    );
    const origins = taskOriginsForDisplay(store, rows.map(row => row.id), true);
    const baseTasks = withTaskMetrics(store, rows.map(row => ({ ...publicTask(row), origin: origins.get(row.id) ?? null })), input.nowMs);
    const tasks = input.flowRequested ? attachTaskRoleFlows(store, attachExternalLinks(store, baseTasks)) : baseTasks;
    return {
      tasks,
      execution_available: true,
      ...(summary ? { summary } : {}),
      ...(completedCount !== undefined ? { completed_count: completedCount } : {}),
      ...(scheduledCount !== undefined ? { scheduled_count: scheduledCount } : {}),
      ...(projectTotal !== undefined ? { project_total: projectTotal } : {}),
    };
  };
  return (input.summaryRequested || input.flowRequested) ? store.readTransaction(execute) : execute();
}

export interface AuditListQueryInput {
  filterSql: string;
  filterArgs: (string | number)[];
  repo: string | null;
}

/** Pure read-only SQLite execution for `GET /api/audit`. */
export function readAuditList(store: ReadStore, input: AuditListQueryInput): Json {
  return {
    audit: store.all(
      `SELECT * FROM audit WHERE ${input.filterSql}${input.repo ? ' AND repository_id=?' : ''} ORDER BY created_at DESC LIMIT 100`,
      ...input.filterArgs,
      ...(input.repo ? [input.repo] : []),
    ),
  };
}
