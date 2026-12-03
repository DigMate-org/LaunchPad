import type { ReadStore, Row } from '../storage/sql-telemetry.js';

/** How many of a project's newest logs the computer page looks through for its recent commands. */
const RECENT_LOGS = 500;

export interface RecentProjectLogsInput { repository_id: string }

/**
 * The rowids of a project's RECENT_LOGS newest task_logs rows, newest first, read at a bounded cost for busy and quiet
 * projects alike. Walking task_logs from its newest row is cheap while the project writes a fair share of the logs, but a
 * quiet project walks the whole table (3.4M rows, 130 s in production, #1527). Reading each task's task_logs_task entries
 * costs one index seek per task of the project, however busy it is. In production a cold seek costs about as much as 25
 * cold rows of the walk, so the walk stops after 25 rows per project task (1,000 to 20,000 rows), and whatever it did not
 * find is read task by task.
 */
function recentProjectLogIds(store: ReadStore, repositoryId: string): number[] {
  const tasks = Number(store.get('SELECT count(*) AS n FROM tasks WHERE repository_id=?', repositoryId)?.n ?? 0);
  const newest = Number(store.get('SELECT max(rowid) AS id FROM task_logs')?.id ?? 0);
  if (!tasks || !newest) return [];
  const floor = newest - Math.min(20_000, Math.max(1_000, tasks * 25));
  // The rowid range, walked newest first, bounds the rows read; the unary + keeps SQLite from reading the project's logs
  // through task_logs_task instead. The project's task ids are read once into a list: a join with tasks would build a
  // Bloom filter from every task row on each call (about 18 ms of the 20 ms in production).
  const rowids = store.all(`SELECT rowid AS id FROM task_logs WHERE rowid>? AND +task_id IN (SELECT id FROM tasks WHERE repository_id=?)
    ORDER BY rowid DESC LIMIT ?`, floor, repositoryId, RECENT_LOGS).map(row => Number(row.id));
  if (rowids.length === RECENT_LOGS) return rowids;
  // Only index entries are read here. A task's entries are in rowid order, so once the LIMIT is filled SQLite leaves each
  // task at its first entry that is too old: about one seek per task, not every log of the project.
  for (const row of store.all(`SELECT l.rowid AS id FROM tasks t CROSS JOIN task_logs l INDEXED BY task_logs_task ON l.task_id=t.id
    WHERE t.repository_id=? AND l.rowid<=? ORDER BY l.rowid DESC LIMIT ?`, repositoryId, floor, RECENT_LOGS - rowids.length)) rowids.push(Number(row.id));
  return rowids;
}

/**
 * A project's newest logs with their task's kind and number, newest first. The environment page reads them on the read
 * pool (job `projects.recent_logs`): a project with thousands of tasks that has just gone quiet still costs one cold
 * index seek per task, seconds that must not block the control plane's thread.
 */
export function recentProjectLogs(store: ReadStore, input: RecentProjectLogsInput): Row[] {
  const logs = recentProjectLogIds(store, input.repository_id);
  return logs.length ? store.all(`SELECT l.task_id,l.content,l.content_ref,l.created_at,t.kind,t.object_number FROM task_logs l
    CROSS JOIN tasks t ON t.id=l.task_id WHERE l.rowid IN (${logs.map(() => '?').join(',')}) ORDER BY l.rowid DESC`, ...logs) : [];
}
