import type { ReadStore, Row } from '../storage/sql-telemetry.js';
import { fail, type Json } from '../core/security.js';
import { legacyKindName, legacyTaskCategories } from '../projects/legacy-kinds.js';

export interface CostsQueryInput {
  start: string;
  end: string;
  since: string;
  until: string;
  currency: string;
  timezone: string;
  repo: string | null;
  accessSql: string;
  accessArgs: (string | number)[];
  taskAccessSql: string;
  taskAccessArgs: (string | number)[];
  nowMs: number;
}

/**
 * Pure read-only SQLite aggregation for `/api/costs`.
 * Runs inside a single read snapshot (`BEGIN DEFERRED`) either in the read-only SQLite worker pool
 * or on the main thread when using an in-memory database.
 */
export function queryCosts(store: ReadStore, input: CostsQueryInput): Json {
  let calendar: Intl.DateTimeFormat;
  try {
    calendar = new Intl.DateTimeFormat('en-CA', { timeZone: input.timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    fail(400, 'invalid_statistics_timezone');
  }
  const localDate = (value: string | null): string | null => {
    if (!value) return null;
    const time = new Date(value);
    if (!Number.isFinite(time.getTime())) return null;
    const parts = calendar.formatToParts(time);
    const part = (type: string) => parts.find(p => p.type === type)!.value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
  // Each query uses the browser's calendar, including historical DST offsets.
  store.db.function('statistics_date', { deterministic: true }, value => localDate(value as string | null));

  return store.readTransaction(() => {
    const scoped = [
      input.accessSql,
      'q.requested_at>=?',
      'q.requested_at<?',
      'statistics_date(q.requested_at)>=?',
      'statistics_date(q.requested_at)<=?',
    ];
    const scopedArgs: (string | number)[] = [...input.accessArgs, input.since, input.until, input.start, input.end];
    if (input.repo) {
      scoped.push('q.repository_id=?');
      scopedArgs.push(input.repo);
    }
    const clauses = [...scoped, '(q.currency=? OR q.currency IS NULL)'];
    const args = [...scopedArgs, input.currency];

    const rows = store.all(
      `SELECT statistics_date(q.requested_at) date,q.repository_id,r.full_name,sum(q.cost) cost,count(*) requests,
        sum(CASE WHEN q.cost IS NULL THEN 1 ELSE 0 END) unpriced_requests,
        sum(CASE WHEN q.input_tokens IS NULL OR q.output_tokens IS NULL THEN 1 ELSE 0 END) usage_missing_requests,
        sum(q.input_tokens) input_tokens,sum(q.output_tokens) output_tokens,sum(q.cached_input_tokens) cached_input_tokens
        FROM model_requests q JOIN repositories r ON r.id=q.repository_id WHERE ${clauses.join(' AND ')}
        GROUP BY date,q.repository_id ORDER BY date,q.repository_id LIMIT 5001`,
      ...args,
    );
    if (rows.length > 5000) fail(400, 'cost_range_too_large');

    const prices = store.all(
      `SELECT DISTINCT q.model_name,q.currency,q.input_per_million,q.output_per_million,q.cache_per_million
        FROM model_requests q WHERE ${clauses.join(' AND ')} AND q.currency IS NOT NULL
        AND q.input_per_million IS NOT NULL AND q.output_per_million IS NOT NULL AND q.cache_per_million IS NOT NULL
        ORDER BY q.model_name,q.currency,q.input_per_million,q.output_per_million,q.cache_per_million`,
      ...args,
    );

    const others = store.all(
      `SELECT q.currency currency,count(*) requests FROM model_requests q JOIN repositories r ON r.id=q.repository_id
        WHERE ${scoped.join(' AND ')} AND q.currency IS NOT NULL AND q.currency<>? GROUP BY q.currency ORDER BY q.currency`,
      ...scopedArgs,
      input.currency,
    );
    const otherCurrencies = others.map(row => ({ currency: String(row.currency), requests: Number(row.requests) }));

    const taskClauses = [
      input.taskAccessSql,
      '(statistics_date(t.created_at) BETWEEN ? AND ? OR statistics_date(t.created_at) IS NULL)',
    ];
    const taskArgs: (string | number)[] = [...input.taskAccessArgs, input.start, input.end];
    if (input.repo) {
      taskClauses.push('t.repository_id=?');
      taskArgs.push(input.repo);
    }
    const taskRows = store.all(
      `SELECT statistics_date(t.created_at) date,t.repository_id,r.full_name,t.kind,
        CASE WHEN t.kind IN ('workflow.issue','workflow.pr') THEN 'reply' ELSE t.kind END workflow,count(*) count,
        sum(CASE WHEN m.task_id IS NULL OR (m.complete=0 AND m.runtime_ms=0 AND m.active_since IS NULL) THEN NULL
          ELSE m.runtime_ms+CASE WHEN m.active_since IS NOT NULL THEN max(0,?-m.active_since) ELSE 0 END END) runtime_ms,
        sum(CASE WHEN m.task_id IS NULL OR m.complete=0 THEN 1 ELSE 0 END) incomplete_tasks,
        sum(CASE WHEN m.active_since IS NOT NULL THEN 1 ELSE 0 END) running_tasks
        FROM tasks t JOIN repositories r ON r.id=t.repository_id LEFT JOIN task_metrics m ON m.task_id=t.id
        WHERE ${taskClauses.join(' AND ')} GROUP BY date,t.repository_id,t.kind,workflow ORDER BY date,t.repository_id,t.kind,workflow`,
      input.nowMs,
      ...taskArgs,
    );

    const workflowName = (row: Row) => legacyKindName(String(row.workflow)) ?? String(row.kind);
    for (const row of taskRows) row.name = workflowName(row);
    const taskDays = taskRows.filter(r => r.date !== null);
    const undated = taskRows.filter(r => r.date === null);
    const taskSummary = new Map<string, Row>();
    for (const row of taskDays) {
      const total = taskSummary.get(row.workflow) || {
        kind: row.kind,
        workflow: row.workflow,
        name: row.name,
        count: 0,
        runtime_ms: null,
        incomplete_tasks: 0,
        running_tasks: 0,
      };
      for (const key of ['count', 'incomplete_tasks', 'running_tasks']) total[key] += row[key];
      if (row.runtime_ms !== null) total.runtime_ms = (total.runtime_ms ?? 0) + row.runtime_ms;
      taskSummary.set(row.workflow, total);
    }
    const order = (row: Row) => {
      const at = legacyTaskCategories.findIndex(w => w.id === row.workflow);
      return at < 0 ? legacyTaskCategories.length : at;
    };
    const summaryRows = [...taskSummary.values()].sort((a, b) => order(a) - order(b) || String(a.name).localeCompare(String(b.name)));
    const collectionStartedAt = store.get("SELECT value FROM settings WHERE key='task_metrics_v1'")?.value || null;

    return {
      from: input.start,
      to: input.end,
      currency: input.currency,
      timezone: input.timezone,
      days: rows,
      tasks: { days: taskDays, summary: summaryRows, undated },
      prices,
      other_currencies: otherCurrencies,
      collection_started_at: collectionStartedAt,
      summary: {
        cost: rows.reduce((n, r) => n + Number(r.cost || 0), 0),
        requests: rows.reduce((n, r) => n + r.requests, 0),
        unpriced_requests: rows.reduce((n, r) => n + r.unpriced_requests, 0),
        usage_missing_requests: rows.reduce((n, r) => n + r.usage_missing_requests, 0),
        ...Object.fromEntries(
          ['input_tokens', 'output_tokens', 'cached_input_tokens'].map(key => [
            key,
            rows.some(r => r[key] !== null) ? rows.reduce((n, r) => n + Number(r[key] || 0), 0) : null,
          ]),
        ),
      },
    };
  });
}
