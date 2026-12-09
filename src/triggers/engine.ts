import type { Row, Store } from '../storage/database.js';
import { randomId, type Json } from '../core/security.js';
import { matchesBranchPattern, matchesWorkflowPattern } from '../public-board/extension-triggers.js';
import { matchBotDispatchedWebhook } from '../tasks/workflow-dispatch.js';
import { findScheduleGuardFallbackByRunId, type ScheduleGuardFallbackMatch } from '../actions/schedule-guard-storage.js';
import { captureTaskConfiguration } from '../tasks/configuration.js';
import { projectRefusal, setGrant } from '../tasks/grants.js';
import { TaskRecords } from '../tasks/service.js';
import { summarizeTaskTitle } from '../tasks/summary.js';
import { storedInput } from '../storage/payloads.js';
import { getBoardTaskDataRule } from '../public-board/task-data.js';
import {
  EVENT_TRIGGER_LIMITS,
  type BoardDataUploadedTriggerEvent,
  type EventTriggerRunStatus,
  type EventTriggerSpec,
} from './types.js';
import {
  recordWorkflowRunMetadata,
  resolveWorkflowJobMetadata,
  type ResolvedWorkflowJobMetadata,
} from './storage.js';
import { reasonCodeOf, verifyTriggerExecutionActor } from './service.js';

// Only actively executing, queued, or engine-managed wait states count toward concurrency overlap.
// Parked human-intervention states (waiting_permission, waiting_configuration, waiting_environment,
// waiting_publication, needs_replan, needs_help, paused) must not permanently wedge an event trigger.
const ACTIVE_TRIGGER_TASK_STATUSES =
  "('queued','preparing','running','implementing','validating','publishing','result_ready','retry_wait','waiting_coordination','waiting_event','waiting_pr_head')";

let wakeEngineCallback: (() => void) | null = null;
export function onEventTriggerTaskCreated(cb: (() => void) | null): void {
  wakeEngineCallback = cb;
}
function notifyEngine(): void {
  if (wakeEngineCallback) queueMicrotask(() => wakeEngineCallback?.());
}

function pruneTriggerRuns(store: Store, projectId: string): void {
  store.run(
    `DELETE FROM project_event_trigger_runs
      WHERE project_id=?
        AND id NOT IN (
          SELECT id FROM project_event_trigger_runs
           WHERE project_id=?
           ORDER BY created_at_ms DESC, id DESC
           LIMIT ?
        )`,
    projectId,
    projectId,
    EVENT_TRIGGER_LIMITS.max_runs_retained_per_repo,
  );
}

function recordTriggerRun(
  store: Store,
  input: {
    triggerId: string;
    projectId: string;
    dedupKey: string;
    eventType: string;
    deliveryId: string | null;
    taskId: string | null;
    status: EventTriggerRunStatus;
    reason: string | null;
    facts: Record<string, unknown>;
    nowMs: number;
  },
): boolean {
  const id = `etr_${randomId().slice(0, 16)}`;
  const day = Math.floor(input.nowMs / 86_400_000);
  const res = store.run(
    `INSERT OR IGNORE INTO project_event_trigger_runs
      (id, trigger_id, project_id, dedup_key, event_type, delivery_id, task_id, status, reason, facts_json, day, created_at_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.triggerId,
    input.projectId,
    input.dedupKey,
    input.eventType,
    input.deliveryId,
    input.taskId,
    input.status,
    input.reason,
    JSON.stringify(input.facts),
    day,
    input.nowMs,
    new Date(input.nowMs).toISOString(),
  );
  if (res.changes > 0) {
    pruneTriggerRuns(store, input.projectId);
    return true;
  }
  return false;
}

function renderSummary(
  spec: EventTriggerSpec,
  facts: Record<string, unknown>,
): string {
  if (spec.task.summary_template) {
    const rendered = spec.task.summary_template.replace(/\{([a-z_]+)\}/g, (_m, key) => {
      const val = facts[key];
      return val === undefined || val === null ? '' : String(val);
    }).trim();
    if (rendered) return summarizeTaskTitle(rendered, 160);
  }
  if (facts.event === 'workflow_run') {
    const wf = facts.workflow || facts.workflow_path || 'workflow';
    const branch = facts.branch ? `@${facts.branch}` : '';
    const concl = facts.conclusion ? ` (${facts.conclusion})` : '';
    const run = facts.run_id ? ` #${facts.run_id}` : '';
    return summarizeTaskTitle(`[${spec.name}] ${wf}${branch}${run}${concl}`, 160);
  }
  if (facts.event === 'workflow_job') {
    const job = facts.job_name || 'job';
    const wf = facts.workflow ? `${facts.workflow} / ` : '';
    const concl = facts.conclusion ? ` (${facts.conclusion})` : '';
    return summarizeTaskTitle(`[${spec.name}] ${wf}${job}${concl}`, 160);
  }
  const firstPath = Array.isArray(facts.paths) && facts.paths.length ? String(facts.paths[0]) : '';
  return summarizeTaskTitle(`[${spec.name}] ${firstPath || spec.task.instruction}`, 160);
}

function buildTriggerCriteria(spec: EventTriggerSpec): string[] {
  const criteria: string[] = [
    'Analyze the triggering event facts using verified logs, artifacts, and repository evidence.',
  ];
  if (spec.task.writes.includes('workflow_dispatch')) {
    criteria.push('Use dispatch_workflow (within allowed_workflows and max_dispatches) and subscribe_event (waiting_event) instead of polling when triggering and waiting for rerun verification.');
  }
  if (spec.task.writes.includes('board_data')) {
    criteria.push('Publish structured, secret-free diagnostic results via write_board_data to the authorized path_prefix when ready.');
  }
  criteria.push('Finish with a concise verified report via submit_report.');
  return criteria;
}

function activeTriggerTaskCount(store: Store, triggerId: string): number {
  return Number(
    store.get(
      `SELECT COUNT(*) AS count
         FROM project_event_trigger_runs r
         JOIN tasks t ON t.id = r.task_id
        WHERE r.trigger_id=? AND r.status='created' AND t.status IN ${ACTIVE_TRIGGER_TASK_STATUSES}`,
      triggerId,
    )?.count ?? 0,
  );
}

function resolveTaskTarget(
  spec: EventTriggerSpec,
  facts: Record<string, unknown>,
): { type: 'branch'; ref: string } | undefined {
  const configured = spec.task.target_branch;
  if (!configured) return undefined;
  if (configured === 'trigger') {
    const branch = typeof facts.branch === 'string' && facts.branch.trim()
      ? facts.branch.trim().replace(/^refs\/heads\//, '')
      : typeof facts.git_ref === 'string' && facts.git_ref.startsWith('refs/heads/')
        ? facts.git_ref.slice('refs/heads/'.length)
        : '';
    if (!branch || /[\x00-\x1f\x7f\s\\~^:?[\]*]/.test(branch) || branch.includes('..')) return undefined;
    return { type: 'branch', ref: branch };
  }
  return { type: 'branch', ref: configured };
}

function fireSingleTrigger(
  store: Store,
  row: Row,
  spec: EventTriggerSpec,
  input: {
    dedupKey: string;
    eventType: string;
    deliveryId: string | null;
    facts: Record<string, unknown>;
    botDispatchMatch: { dispatch_id: string; task_id: string | null; trigger_id: string | null; matched_by: string } | null;
    nowMs: number;
  },
): { createdTaskId: string | null; status: EventTriggerRunStatus; reason: string | null } {
  const triggerId = String(row.id);
  const projectId = String(row.project_id);
  const day = Math.floor(input.nowMs / 86_400_000);

  // 1. Idempotency check: same (trigger_id, dedup_key) never fires twice.
  const existingRun = store.get(
    'SELECT status, task_id, reason FROM project_event_trigger_runs WHERE trigger_id=? AND dedup_key=?',
    triggerId,
    input.dedupKey,
  );
  if (existingRun) {
    return {
      createdTaskId: null,
      status: String(existingRun.status) as EventTriggerRunStatus,
      reason: existingRun.reason ? String(existingRun.reason) : 'duplicate',
    };
  }

  // 2. Anti-self-recursion guardrail: always block direct self-triggering, and exclude bot-dispatched runs when enabled.
  if (input.botDispatchMatch && (input.botDispatchMatch.matched_by === 'self_trigger' || spec.guardrails.exclude_bot_dispatched)) {
    const reason = `bot_dispatched:${input.botDispatchMatch.dispatch_id} (${input.botDispatchMatch.matched_by})`;
    recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId: null,
      status: 'skipped_bot_dispatched',
      reason,
      facts: input.facts,
      nowMs: input.nowMs,
    });
    return { createdTaskId: null, status: 'skipped_bot_dispatched', reason };
  }

  // 3. Re-verify project enabled + service principal delegation live.
  try {
    verifyTriggerExecutionActor(store, row, spec);
  } catch (err) {
    const code = reasonCodeOf(err);
    const status: EventTriggerRunStatus = code === 'event_trigger_project_disabled' ? 'skipped_disabled' : 'skipped_auth';
    recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId: null,
      status,
      reason: code,
      facts: input.facts,
      nowMs: input.nowMs,
    });
    return { createdTaskId: null, status, reason: code };
  }

  // 4. Cooldown guardrail.
  const lastAt = row.last_triggered_at != null ? Number(row.last_triggered_at) : 0;
  if (lastAt > 0 && spec.guardrails.cooldown_ms > 0 && input.nowMs - lastAt < spec.guardrails.cooldown_ms) {
    const remainingMs = spec.guardrails.cooldown_ms - (input.nowMs - lastAt);
    const reason = `cooldown_active (${Math.ceil(remainingMs / 1000)}s remaining)`;
    recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId: null,
      status: 'skipped_cooldown',
      reason,
      facts: input.facts,
      nowMs: input.nowMs,
    });
    return { createdTaskId: null, status: 'skipped_cooldown', reason };
  }

  // 5. Daily budget guardrail.
  const usedToday = Number(
    store.get(
      "SELECT COUNT(*) AS count FROM project_event_trigger_runs WHERE trigger_id=? AND day=? AND status='created'",
      triggerId,
      day,
    )?.count ?? 0,
  );
  if (usedToday >= spec.guardrails.max_runs_per_day) {
    const reason = `daily_budget_exhausted (${usedToday}/${spec.guardrails.max_runs_per_day})`;
    recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId: null,
      status: 'skipped_budget',
      reason,
      facts: input.facts,
      nowMs: input.nowMs,
    });
    return { createdTaskId: null, status: 'skipped_budget', reason };
  }

  // 6. Concurrency / overlap guardrail.
  const activeCount = activeTriggerTaskCount(store, triggerId);
  if (activeCount >= spec.guardrails.concurrency && spec.guardrails.overlap_policy === 'skip') {
    const reason = `concurrency_busy (${activeCount}/${spec.guardrails.concurrency})`;
    recordTriggerRun(store, {
      triggerId,
      projectId,
      dedupKey: input.dedupKey,
      eventType: input.eventType,
      deliveryId: input.deliveryId,
      taskId: null,
      status: 'skipped_overlap',
      reason,
      facts: input.facts,
      nowMs: input.nowMs,
    });
    return { createdTaskId: null, status: 'skipped_overlap', reason };
  }

  // 7. Create generic task.request with structured trigger context & narrow write grants.
  const uniqueKey = `${projectId}:event_trigger:${triggerId}:${input.dedupKey}`;
  if (store.get('SELECT 1 FROM tasks WHERE unique_key=?', uniqueKey)) {
    return { createdTaskId: null, status: 'created', reason: 'duplicate_task_key' };
  }

  // Only grant writes currently allowed by project ceiling (narrowing gracefully if ceiling dropped after rule save).
  const initialWrites = spec.task.writes.filter(w => !projectRefusal(store, projectId, w));
  const boardRules = Array.isArray(spec.task.board_data_rule_ids)
    ? spec.task.board_data_rule_ids
        .map(id => getBoardTaskDataRule(store, projectId, id))
        .filter((r): r is NonNullable<typeof r> => Boolean(r && r.enabled))
    : [];

  const target = resolveTaskTarget(spec, input.facts);
  const goal = spec.task.instruction;
  const summary = renderSummary(spec, input.facts);
  const headSha = typeof input.facts.head_sha === 'string' && /^[a-f0-9]{40}$/i.test(input.facts.head_sha)
    ? input.facts.head_sha
    : null;

  const contract = {
    goal,
    scope: [spec.name],
    criteria: buildTriggerCriteria(spec),
    endpoint: 'report',
    source: {
      type: 'event_trigger',
      trigger_id: triggerId,
      trigger_name: spec.name,
      event: input.eventType,
      ...(spec.task.file_issues !== undefined ? { file_issues: spec.task.file_issues } : {}),
    },
    completeness: 'explicit' as const,
  };

  const triggerContext: Record<string, unknown> = {
    kind: 'event_trigger',
    trigger_id: triggerId,
    trigger_name: spec.name,
    ...input.facts,
    ...(spec.task.workflow_dispatch_policy ? { workflow_dispatch_policy: spec.task.workflow_dispatch_policy } : {}),
    ...(boardRules.length
      ? {
          board_data_rules: boardRules.map(r => ({
            id: r.id,
            name: r.name,
            path_prefix: r.path_prefix,
            allowed_extensions: r.allowed_extensions,
            allow_overwrite: r.allow_overwrite,
            max_file_bytes: r.max_file_bytes,
            trigger_extensions: r.trigger_extensions,
          })),
        }
      : {}),
  };

  const taskPayload: Record<string, unknown> = {
    generic: true,
    request: goal,
    contract,
    trigger: triggerContext,
    event_trigger_id: triggerId,
    ...(target ? { target } : {}),
    ...(spec.task.workflow_dispatch_policy ? { workflow_dispatch_policy: spec.task.workflow_dispatch_policy } : {}),
    ...(spec.task.board_data_rule_ids?.length ? { board_data_rule_ids: spec.task.board_data_rule_ids } : {}),
    ...(spec.task.file_issues !== undefined ? { file_issues: spec.task.file_issues } : {}),
    ...(spec.task.executor_role ? { executor_role: spec.task.executor_role } : {}),
  };

  const taskId = randomId();
  const nowIso = new Date(input.nowMs).toISOString();
  store.run(
    `INSERT INTO tasks(id, repository_id, kind, status, summary, unique_key, input, object_number, head_sha, source_delivery_id, next_run_at, created_at, updated_at)
     VALUES(?, ?, 'task.request', 'queued', ?, ?, ?, NULL, ?, ?, 0, ?, ?)`,
    taskId,
    projectId,
    summary,
    uniqueKey,
    storedInput(store, taskPayload, projectId),
    headSha,
    input.deliveryId,
    nowIso,
    nowIso,
  );
  const records = new TaskRecords(store);
  records.contract(taskId, contract as any);
  store.run(
    'UPDATE tasks SET input=? WHERE id=?',
    storedInput(store, { ...taskPayload, contract: records.get(taskId).contract }, projectId),
    taskId,
  );
  setGrant(store, { id: taskId, repository_id: projectId }, initialWrites, `service:${row.actor_id}`, `event_trigger:${triggerId}`);
  store.run(
    'INSERT INTO task_authorizations VALUES(?, ?, ?, ?, ?)',
    taskId,
    row.actor_id,
    row.tenant_id,
    projectId,
    'tasks.write',
  );
  captureTaskConfiguration(store, taskId);
  store.run(
    'INSERT INTO task_logs(id, task_id, content, created_at) VALUES(?, ?, ?, ?)',
    randomId(),
    taskId,
    JSON.stringify({
      type: 'queued',
      repository_id: projectId,
      trigger_id: triggerId,
      trigger_name: spec.name,
      event: input.eventType,
      detail: `事件触发器「${spec.name}」命中 ${input.eventType}，已排队创建 AI 分析任务…`,
    }),
    nowIso,
  );

  recordTriggerRun(store, {
    triggerId,
    projectId,
    dedupKey: input.dedupKey,
    eventType: input.eventType,
    deliveryId: input.deliveryId,
    taskId,
    status: 'created',
    reason: null,
    facts: input.facts,
    nowMs: input.nowMs,
  });
  store.run('UPDATE project_event_triggers SET last_triggered_at=? WHERE id=?', input.nowMs, triggerId);
  store.audit(`service:${row.actor_id}`, 'event_trigger.fired', `${triggerId} -> task:${taskId} (${input.dedupKey})`, projectId);
  notifyEngine();
  return { createdTaskId: taskId, status: 'created', reason: null };
}

function matchWebhookTrigger(
  spec: EventTriggerSpec,
  event: string,
  payload: Json,
  scheduleGuardFallback: ScheduleGuardFallbackMatch | null = null,
  resolvedJobMeta: ResolvedWorkflowJobMetadata | null = null,
): { dedupKey: string; facts: Record<string, unknown> } | null {
  if (spec.event !== event) return null;
  const p = payload as any;
  const action = typeof p?.action === 'string' ? p.action.toLowerCase() : '';
  const wantedAction = spec.filters.action || 'completed';
  if (action !== wantedAction) return null;

  if (event === 'workflow_run') {
    const run = p?.workflow_run;
    if (!run || typeof run !== 'object') return null;
    const wf = p?.workflow && typeof p.workflow === 'object' ? p.workflow : null;
    const wfName = String(wf?.name || run.name || '');
    const wfPath = String(wf?.path || run.path || '');
    const branch = String(run.head_branch || '');
    const conclusion = typeof run.conclusion === 'string' ? run.conclusion.toLowerCase() : '';
    const triggerEvent = typeof run.event === 'string' ? run.event.toLowerCase() : '';

    if (spec.filters.workflow && !matchesWorkflowPattern(wfName, wfPath, spec.filters.workflow)) return null;
    if (spec.filters.branch && !matchesBranchPattern(branch, spec.filters.branch)) return null;
    if (spec.filters.conclusions?.length && (!conclusion || !spec.filters.conclusions.includes(conclusion))) return null;
    if (spec.filters.trigger_events?.length) {
      const eventMatched = Boolean(triggerEvent && spec.filters.trigger_events.includes(triggerEvent));
      const fallbackMatchesSchedule = Boolean(
        scheduleGuardFallback
        && triggerEvent === 'workflow_dispatch'
        && spec.filters.trigger_events.includes('schedule'),
      );
      if (!eventMatched && !fallbackMatchesSchedule) return null;
    }

    const runId = Number(run.id);
    if (!Number.isSafeInteger(runId) || runId < 1) return null;
    const attempt = Number.isSafeInteger(Number(run.run_attempt)) && Number(run.run_attempt) >= 1 ? Number(run.run_attempt) : 1;
    return {
      dedupKey: `workflow_run:${runId}:${attempt}`,
      facts: {
        event: 'workflow_run',
        action,
        workflow: wfName || wfPath || null,
        workflow_path: wfPath || null,
        workflow_id: run.workflow_id ?? wf?.id ?? null,
        run_id: runId,
        run_number: run.run_number ?? null,
        run_attempt: attempt,
        branch: branch || null,
        head_sha: typeof run.head_sha === 'string' ? run.head_sha : null,
        conclusion: conclusion || null,
        trigger_event: triggerEvent || null,
        ...(scheduleGuardFallback
          ? {
              schedule_guard_fallback: true,
              schedule_guard_dispatch_id: scheduleGuardFallback.dispatch_id,
              schedule_guard_cycle_key: scheduleGuardFallback.cycle_key,
            }
          : {}),
        html_url: typeof run.html_url === 'string' ? run.html_url : null,
        created_at: typeof run.created_at === 'string' ? run.created_at : null,
        updated_at: typeof run.updated_at === 'string' ? run.updated_at : null,
        actor: run.triggering_actor?.login ?? run.actor?.login ?? p?.sender?.login ?? null,
      },
    };
  }

  if (event === 'workflow_job') {
    const job = p?.workflow_job;
    if (!job || typeof job !== 'object') return null;
    const wfName = String(job.workflow_name || p?.workflow?.name || resolvedJobMeta?.workflow_name || '');
    const wfPath = String(p?.workflow?.path || resolvedJobMeta?.workflow_path || '');
    const jobName = String(job.name || '');
    const branch = String(job.head_branch || '');
    const conclusion = typeof job.conclusion === 'string' ? job.conclusion.toLowerCase() : '';

    if (spec.filters.workflow && !matchesWorkflowPattern(wfName, wfPath, spec.filters.workflow)) return null;
    if (spec.filters.job_name && !matchesBranchPattern(jobName.toLowerCase(), spec.filters.job_name.toLowerCase())) return null;
    if (spec.filters.branch && !matchesBranchPattern(branch, spec.filters.branch)) return null;
    if (spec.filters.conclusions?.length && (!conclusion || !spec.filters.conclusions.includes(conclusion))) return null;

    const jobId = Number(job.id);
    if (!Number.isSafeInteger(jobId) || jobId < 1) return null;
    const runId = Number.isSafeInteger(Number(job.run_id)) && Number(job.run_id) > 0 ? Number(job.run_id) : null;
    return {
      dedupKey: `workflow_job:${jobId}`,
      facts: {
        event: 'workflow_job',
        action,
        workflow: wfName || wfPath || null,
        workflow_path: wfPath || null,
        job_id: jobId,
        job_name: jobName || null,
        run_id: runId,
        branch: branch || null,
        head_sha: typeof job.head_sha === 'string' ? job.head_sha : null,
        conclusion: conclusion || null,
        ...(resolvedJobMeta?.trigger_event ? { trigger_event: resolvedJobMeta.trigger_event } : {}),
        ...(scheduleGuardFallback
          ? {
              schedule_guard_fallback: true,
              schedule_guard_dispatch_id: scheduleGuardFallback.dispatch_id,
              schedule_guard_cycle_key: scheduleGuardFallback.cycle_key,
            }
          : {}),
        html_url: typeof job.html_url === 'string' ? job.html_url : null,
        started_at: typeof job.started_at === 'string' ? job.started_at : null,
        completed_at: typeof job.completed_at === 'string' ? job.completed_at : null,
        runner_name: typeof job.runner_name === 'string' ? job.runner_name : null,
      },
    };
  }

  return null;
}

export interface EvaluateTriggersResult {
  matched: number;
  createdTaskIds: string[];
  skipped: Array<{ triggerId: string; status: EventTriggerRunStatus; reason: string | null }>;
}

/**
 * Evaluates active project event triggers for an accepted GitHub webhook delivery
 * (`workflow_run` or `workflow_job`). Must run inside the webhook delivery's SQLite transaction.
 */
export function evaluateWebhookEventTriggers(
  store: Store,
  repositoryId: string,
  event: string,
  payload: Json,
  deliveryId: string | null,
  options: { now?: number } = {},
): EvaluateTriggersResult {
  const result: EvaluateTriggersResult = { matched: 0, createdTaskIds: [], skipped: [] };
  if (event !== 'workflow_run' && event !== 'workflow_job') return result;
  const nowMs = options.now ?? Date.now();
  if (event === 'workflow_run') {
    recordWorkflowRunMetadata(store, repositoryId, event, payload, nowMs);
  }
  if (!store.hasTable('project_event_triggers')) return result;

  const rows = store.all(
    "SELECT * FROM project_event_triggers WHERE project_id=? AND state='active' AND event_type=? ORDER BY created_at ASC, id ASC",
    repositoryId,
    event,
  );
  if (!rows.length) return result;

  const payloadObj = payload as any;
  const webhookRunIdRaw = event === 'workflow_run' ? payloadObj?.workflow_run?.id : payloadObj?.workflow_job?.run_id;
  const webhookRunId = Number.isSafeInteger(Number(webhookRunIdRaw)) && Number(webhookRunIdRaw) > 0
    ? Number(webhookRunIdRaw)
    : null;
  const scheduleGuardFallback = findScheduleGuardFallbackByRunId(store, repositoryId, webhookRunId);
  const resolvedJobMeta = event === 'workflow_job'
    ? resolveWorkflowJobMetadata(store, repositoryId, payload)
    : null;

  // Resolve bot-dispatched status once per webhook delivery (and backfill run_id if correlated).
  let botMatchResolved = false;
  let botDispatchMatch: ReturnType<typeof matchBotDispatchedWebhook> = null;
  const getBotMatch = () => {
    if (scheduleGuardFallback) return null;
    if (!botMatchResolved) {
      botMatchResolved = true;
      botDispatchMatch = matchBotDispatchedWebhook(store, repositoryId, event, payload, nowMs);
    }
    return botDispatchMatch;
  };

  for (const row of rows) {
    let spec: EventTriggerSpec;
    try {
      spec = JSON.parse(String(row.spec)) as EventTriggerSpec;
    } catch {
      continue;
    }
    if (!spec.enabled) continue;
    const hit = matchWebhookTrigger(spec, event, payload, scheduleGuardFallback, resolvedJobMeta);
    if (!hit) continue;
    result.matched++;

    const outcome = fireSingleTrigger(store, row, spec, {
      dedupKey: hit.dedupKey,
      eventType: event,
      deliveryId,
      facts: hit.facts,
      botDispatchMatch: spec.guardrails.exclude_bot_dispatched ? getBotMatch() : null,
      nowMs,
    });
    if (outcome.createdTaskId) {
      result.createdTaskIds.push(outcome.createdTaskId);
    } else if (outcome.status !== 'created') {
      result.skipped.push({ triggerId: String(row.id), status: outcome.status, reason: outcome.reason });
    }
  }
  return result;
}

/**
 * Evaluates active `board_data.uploaded` project event triggers when data is written via
 * GitHub Actions OIDC ingest or an authorized task's `write_board_data`.
 */
export function evaluateBoardDataUploadedTriggers(
  store: Store,
  notice: BoardDataUploadedTriggerEvent,
): EvaluateTriggersResult {
  const result: EvaluateTriggersResult = { matched: 0, createdTaskIds: [], skipped: [] };
  if (!store.hasTable('project_event_triggers')) return result;

  const rows = store.all(
    "SELECT * FROM project_event_triggers WHERE project_id=? AND state='active' AND event_type='board_data.uploaded' ORDER BY created_at ASC, id ASC",
    notice.repository_id,
  );
  if (!rows.length) return result;

  const pathMatchesPrefix = (p: string, prefix: string): boolean => p === prefix || p.startsWith(`${prefix}/`);

  for (const row of rows) {
    let spec: EventTriggerSpec;
    try {
      spec = JSON.parse(String(row.spec)) as EventTriggerSpec;
    } catch {
      continue;
    }
    if (!spec.enabled) continue;
    const sources = spec.filters.sources?.length ? spec.filters.sources : ['oidc'];
    if (!sources.includes(notice.source)) continue;
    if (spec.filters.rule_ids?.length && !spec.filters.rule_ids.includes(notice.rule_id)) continue;
    if (spec.filters.path_prefix && !notice.paths.some(p => pathMatchesPrefix(p, spec.filters.path_prefix!))) continue;

    // Hard anti-self-recursion: a task created by trigger X writing board data NEVER re-triggers X.
    const selfTriggered = Boolean(notice.source_trigger_id && notice.source_trigger_id === String(row.id));
    result.matched++;
    const facts: Record<string, unknown> = {
      event: 'board_data.uploaded',
      upload_id: notice.upload_id,
      source: notice.source,
      rule_id: notice.rule_id,
      rule_name: notice.rule_name,
      paths: notice.paths,
      total_bytes: notice.total_bytes,
      sha256: notice.sha256,
      ...(notice.task_id ? { source_task_id: notice.task_id } : {}),
      ...(notice.workflow_ref ? { workflow_ref: notice.workflow_ref } : {}),
      ...(notice.git_ref ? { git_ref: notice.git_ref } : {}),
      ...(notice.commit_sha ? { head_sha: notice.commit_sha } : {}),
      ...(notice.event_name ? { trigger_event: notice.event_name } : {}),
      ...(notice.run_id ? { run_id: Number(notice.run_id) || notice.run_id } : {}),
      ...(notice.run_attempt ? { run_attempt: Number(notice.run_attempt) || notice.run_attempt } : {}),
      ...(notice.actor ? { actor: notice.actor } : {}),
    };

    const outcome = fireSingleTrigger(store, row, spec, {
      dedupKey: `board_data:${notice.upload_id}`,
      eventType: 'board_data.uploaded',
      deliveryId: null,
      facts,
      botDispatchMatch: selfTriggered
        ? { dispatch_id: notice.upload_id, task_id: notice.task_id ?? null, trigger_id: notice.source_trigger_id ?? null, matched_by: 'self_trigger' }
        : null,
      nowMs: notice.created_at_ms,
    });
    if (outcome.createdTaskId) {
      result.createdTaskIds.push(outcome.createdTaskId);
    } else if (outcome.status !== 'created') {
      result.skipped.push({ triggerId: String(row.id), status: outcome.status, reason: outcome.reason });
    }
  }
  return result;
}
