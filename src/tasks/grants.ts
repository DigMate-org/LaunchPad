import type { Store, Row } from '../storage/database.js';
import { fail } from '../core/security.js';
import { covers, projectCeiling, ceilingMessage, ceilingTitles, writeLevel, type Ceiling, type WriteTier } from '../projects/ceiling.js';
import { githubWriteTier, type RolePermissions } from '../roles/permissions.js';
import { sourceTiers } from './management.js';
import { pullRequestRefusal } from './pull-request.js';

/**
 * Granted writes (#814, #1122). Every task created by the Manager, Feishu, or the console is one generic task
 * (`kind = 'task.request'`) whose GitHub deliveries are platform tools gated by `capability_ceiling`, `task_write_grants`,
 * and the GitHub write tiers of the task's sources (#1540): each write needs its tier from the project and from every
 * source, the roles that created or delegated the task and the group that created it.
 */
export interface GrantDefinition { id: string; title: string; tool: string; level: Ceiling; detail: string }
export const grantCatalog: GrantDefinition[] = [
  { id: 'pull_request', title: '开或更新 bot PR', tool: 'open_pull_request', level: 'develop',
    detail: '把当前候选交给控制面安全预检和 PR 门槛（默认要求独立 QA 通过），通过后由控制面推 bot 分支、开或更新 bot PR。也可以按请求或规则改本任务 Issue/PR 及其 bot PR 的负责人。' },
  { id: 'review', title: '发布正式检视', tool: 'post_review', level: 'comment',
    detail: '在本项目的 PR 或 Issue 上发布正式检视（支持 diff 锚点校验、汇总评论原地更新与已修复线程自动 resolve）；从不批准或要求修改。也可以按请求或规则改这个 Issue/PR 的负责人。' },
  { id: 'github', title: '评论、标签和 Issue', tool: 'github_write', level: 'comment',
    detail: '按 GitHub REST 写评论、标签、Issue 等；每次调用按这条写入所需的档位，核对项目上限和来源的 GitHub 写入档位。' },
  { id: 'actions_rerun', title: '重跑失败的 Actions 运行', tool: 'rerun_failed_run', level: 'issue',
    detail: '当所有失败 job 均由外部/瞬时原因引起时，在单次预算内请求控制面重跑该 Actions 运行。' },
];
export const grantIds = grantCatalog.map(grant => grant.id);
/** The write a delivery tool needs, or undefined for tools that grants do not govern. */
export const toolGrant = (tool: string) =>
  tool === 'push_bot_branch' ? 'pull_request' : grantCatalog.find(grant => grant.tool === tool)?.id;

export function grantStorage(store: Store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS task_write_grants(task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    writes TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL)`);
  if (!store.all('PRAGMA table_info(policies)').some(column => column.name === 'delivery_gates'))
    store.db.exec("ALTER TABLE policies ADD COLUMN delivery_gates TEXT NOT NULL DEFAULT '{}'");
}

const policyOf = (store: Store, repositoryId: string) => store.get('SELECT * FROM policies WHERE repository_id=?', repositoryId);

/** The writes granted to a task, or null for a task created before grants (it keeps its old path). */
export function grantedWrites(store: Store, taskId: string): string[] | null {
  const row = taskId ? store.get('SELECT writes FROM task_write_grants WHERE task_id=?', taskId) : undefined;
  if (!row) return null;
  try { const writes = JSON.parse(String(row.writes)); return Array.isArray(writes) ? grantIds.filter(id => writes.includes(id)) : []; } catch { return []; }
}

/** Why the project refuses a write now (null when it allows it): project disabled or below `capability_ceiling`. */
export function projectRefusal(store: Store, repositoryId: string, write: string, policy = policyOf(store, repositoryId)): { code: string; message: string; needed?: Ceiling; ceiling?: Ceiling } | null {
  const grant = grantCatalog.find(entry => entry.id === write);
  if (!grant) return { code: 'invalid_task_writes', message: `未知的写入 ${write}；可用：${grantIds.join('、')}。` };
  if (!policy?.enabled) return { code: 'task_software_disabled', message: '项目已停用。' };
  const ceiling = projectCeiling(store, repositoryId, policy);
  if (!covers(ceiling, grant.level)) return { code: 'capability_ceiling', message: ceilingMessage(grant.level, ceiling), needed: grant.level, ceiling };
  return null;
}

/** The writes the project lets a generic task hold now. */
export const projectGrantLimit = (store: Store, repositoryId: string, policy = policyOf(store, repositoryId)) =>
  grantIds.filter(write => !projectRefusal(store, repositoryId, write, policy));

/**
 * Why the sources' tiers do not cover a write (null when they do): review needs comment, actions_rerun issue, pull_request
 * develop (#1540; it used to need only the project's ceiling, #381), and github comment to be granted at all.
 */
export function sourceRefusal(tiers: WriteTier[], write: string): { code: string; message: string; needed?: Ceiling; tier?: Ceiling } | null {
  const needed = writeLevel(write), short = tiers.find(tier => !covers(tier, needed));
  if (!short) return null;
  const what = write === 'review' ? '在 PR/Issue 上发检视' : write === 'actions_rerun' ? '重跑 Actions' : write === 'pull_request' ? '改代码并开 PR' : '写 GitHub';
  return { code: 'task_external_write_forbidden', needed, tier: short,
    message: `创建或委派这个任务的角色（或群）的 GitHub 写入档位是「${ceilingTitles[short]}」(${short})，${what}需要「${ceilingTitles[needed]}」(${needed})，不能把这项写入交给任务。` };
}

/**
 * Why a task does not hold a write now (null when it does), one rule for every delivery tool of the write: never granted,
 * above the project's ceiling, or above a source's tier (cause). Each is delivery_not_granted to the tool's caller.
 */
export function heldWriteRefusal(store: Store, task: Row, write: string): { code: 'delivery_not_granted'; cause: string; message: string; missing: string } | null {
  if (!(grantedWrites(store, String(task.id)) ?? []).includes(write))
    return { code: 'delivery_not_granted', cause: 'not_granted', missing: 'grant:' + write, message: `This task does not hold the ${write} write now. Ask the Manager to grant it (grant_writes), or report what is missing.` };
  const project = projectRefusal(store, String(task.repository_id), write);
  if (project) return { code: 'delivery_not_granted', cause: project.code, missing: project.needed ? 'capability_ceiling:' + project.needed : 'project', message: project.message };
  const source = sourceRefusal(sourceTiers(store, task), write);
  return source ? { code: 'delivery_not_granted', cause: source.code, missing: 'source:' + write, message: source.message } : null;
}

/** The granted writes that both ceilings allow now; a narrowed project or source takes effect at once. */
export function effectiveWrites(store: Store, task: Row, sources: WriteTier[] = sourceTiers(store, task)): string[] {
  const limit = projectGrantLimit(store, String(task.repository_id));
  return (grantedWrites(store, String(task.id)) ?? []).filter(write => limit.includes(write) && !sourceRefusal(sources, write));
}

/** The writes a create call asks for: its explicit list, plus defaults from `intent` or `endpoint`. */
export function requestedWrites(input: { writes?: unknown; intent?: unknown; endpoint?: unknown }): string[] {
  if (input.writes !== undefined && (!Array.isArray(input.writes) || input.writes.some(write => typeof write !== 'string' || !grantIds.includes(write))))
    fail(400, 'invalid_task_writes', 'writes', { allowed: grantIds });
  const development = input.intent === 'development' || (input.intent === undefined && input.endpoint === 'reviewable_pull_request');
  const review = input.intent === 'review';
  const writes = new Set<string>([
    ...((input.writes as string[] | undefined) ?? []),
    ...(development ? ['pull_request'] : []),
    ...(review ? ['review'] : []),
  ]);
  if ((input.intent === 'report' || input.intent === 'test') && writes.has('pull_request')) fail(400, 'invalid_task_intent', 'intent');
  return grantIds.filter(write => writes.has(write));
}

/** Refuses (403, nothing written) a write either ceiling does not allow. */
export function assertGrantable(store: Store, repositoryId: string, writes: string[], sources: WriteTier[]) {
  for (const write of writes) {
    const refusal = projectRefusal(store, repositoryId, write) ?? sourceRefusal(sources, write);
    if (refusal) fail(refusal.code === 'invalid_task_writes' ? 400 : 403, refusal.code, 'writes', { write, ...refusal });
  }
}

/** Records a task's grant (the first one, or a change) with its history entry and audit. */
export function setGrant(store: Store, task: Row, writes: string[], actor: string, reason: string | null) {
  const before = grantedWrites(store, String(task.id)), now = new Date().toISOString(), ordered = grantIds.filter(id => writes.includes(id));
  if (before && JSON.stringify(before) === JSON.stringify(ordered)) return { writes: ordered, changed: false };
  const revision = Number(store.get('SELECT revision FROM task_write_grants WHERE task_id=?', task.id)?.revision ?? 0) + 1;
  store.run(`INSERT INTO task_write_grants VALUES(?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET writes=excluded.writes,revision=excluded.revision,updated_at=excluded.updated_at`,
    task.id, JSON.stringify(ordered), revision, now);
  const added = ordered.filter(write => !before?.includes(write)), removed = (before ?? []).filter(write => !ordered.includes(write));
  store.run('INSERT INTO task_history(task_id,type,data,created_at,actor) VALUES(?,?,?,?,?)', task.id, before ? 'writes_granted' : 'writes_initial',
    JSON.stringify({ writes: ordered, added, removed, revision, actor, reason }), now, actor);
  if (before) store.audit(actor, 'task.grant_writes', `${task.id}: ${(before).join(',') || '-'} -> ${ordered.join(',') || '-'}${reason ? ' (' + reason.slice(0, 200) + ')' : ''}`, String(task.repository_id));
  return { writes: ordered, changed: true, revision, added, removed };
}

export function grantTaskWrites(store: Store, task: Row, input: { writes?: unknown; reason?: unknown }, actor: string, granter: RolePermissions[]) {
  const granterTiers = granter.map(permissions => githubWriteTier(permissions));
  if (!grantedWrites(store, String(task.id))) fail(409, 'task_writes_not_grantable', 'task_id', { message: '这个任务创建于交付工具之前，按原来的流程完成，不能再授予写入。' });
  if (['succeeded', 'pr_opened', 'completed', 'cancelled', 'superseded'].includes(String(task.status))) fail(409, 'task_already_delivered');
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 2000) fail(400, 'invalid_grant_reason', 'reason');
  const writes = requestedWrites({ writes: input.writes ?? null, intent: null });
  const before = grantedWrites(store, String(task.id))!, added = writes.filter(write => !before.includes(write));
  return store.transaction(() => {
    assertGrantable(store, String(task.repository_id), added, [...sourceTiers(store, task), ...granterTiers]);
    const result = setGrant(store, task, writes, actor, String(input.reason).trim());
    if (added.includes('pull_request')) {
      const refusal = pullRequestRefusal(store, store.get('SELECT * FROM tasks WHERE id=?', task.id)!);
      if (refusal) fail(403, refusal.code, 'writes', { write: 'pull_request', ...refusal });
    }
    return { task_id: String(task.id), ...result, effective: effectiveWrites(store, task) };
  });
}

export function pullRequestQaGate(store: Store, repositoryId: string, policy = policyOf(store, repositoryId)): boolean {
  try { return JSON.parse(String(policy?.delivery_gates ?? '{}'))?.pull_request_qa !== false; } catch { return true; }
}

export function pullRequestQaRequired(store: Store, repositoryId: string, policy = policyOf(store, repositoryId)): boolean {
  return pullRequestQaGate(store, repositoryId, policy);
}

export function setDeliveryGates(store: Store, repositoryId: string, value: unknown, actor: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'pull_request_qa') || typeof (value as any).pull_request_qa !== 'boolean')
    fail(400, 'invalid_delivery_gates', 'delivery_gates');
  const before = pullRequestQaGate(store, repositoryId), after = (value as any).pull_request_qa as boolean;
  store.run('UPDATE policies SET delivery_gates=? WHERE repository_id=?', JSON.stringify({ pull_request_qa: after }), repositoryId);
  if (before !== after) store.audit(actor, 'policy.delivery_gates', `pull_request_qa: ${before} -> ${after}`, repositoryId);
}

/** What a task holds and could be granted; granter: the permissions of the role that would grant more (the Manager). */
export function grantView(store: Store, task: Row, granter: RolePermissions[] = []) {
  const granted = grantedWrites(store, String(task.id));
  if (!granted) return null;
  const sources = sourceTiers(store, task), granterTiers = granter.map(permissions => githubWriteTier(permissions));
  const effective = effectiveWrites(store, task, sources), limit = projectGrantLimit(store, String(task.repository_id)).filter(write => !sourceRefusal([...sources, ...granterTiers], write));
  return {
    granted,
    effective,
    grantable: limit,
    revision: Number(store.get('SELECT revision FROM task_write_grants WHERE task_id=?', task.id)?.revision ?? 0),
    tools: ['submit_report', ...grantCatalog.filter(grant => effective.includes(grant.id)).map(grant => grant.tool)],
    pull_request_qa: pullRequestQaRequired(store, String(task.repository_id)),
  };
}

export function taskWritesDetail(store: Store, task: Row) {
  const view = grantView(store, task);
  if (!view) return null;
  const rows = (type: string) => store.all('SELECT data,created_at FROM task_history WHERE task_id=? AND type=? ORDER BY id DESC LIMIT 20', task.id, type).map(row => ({ ...JSON.parse(String(row.data)), at: row.created_at }));
  return { ...view, changes: [...rows('writes_granted'), ...rows('writes_initial').map(change => ({ ...change, initial: true }))], runs: rows('delivery_tools') };
}
