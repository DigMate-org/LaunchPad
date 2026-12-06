import type { Row, Store } from '../storage/database.js';
import { fail, fields, object, randomId, type Json } from '../core/security.js';
import { configuredRedactor } from '../core/redaction.js';
import { validateSecretEnvironmentName } from '../projects/secrets.js';
import { localParts, nextTime, parseCron } from '../schedules/time.js';
import { BUILTIN_BOARD_TABS } from './config.js';
import { independentBoardOrigin, resolveBoardNow } from './state.js';
import { scanPublicBoardText, validateBoardRelativePath } from './security-scan.js';

export type BoardExtensionRoutingMode = 'static' | 'spa';
export type BoardExtensionRunMode = 'publish' | 'dry_run';
export type BoardExtensionTriggerKind = 'webhook' | 'schedule' | 'manual' | 'assistant' | 'oidc_ingest';
export type BoardExtensionRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'rejected';

export interface BoardExtensionWebhookRule {
  event: 'workflow_run' | 'release' | 'push';
  action?: string;
  workflow?: string;
  branch?: string;
  conclusions?: string[];
  paths?: string[];
}

export interface BoardExtensionScheduleConfig {
  cron: string;
  timezone: string;
}

export interface BoardExtensionTriggers {
  webhooks: BoardExtensionWebhookRule[];
  schedule: BoardExtensionScheduleConfig | null;
  cooldown_ms: number;
}

export interface BoardExtensionRuntime {
  timeout_seconds: number;
  secret_environment: string | null;
  ssh_target_aliases: string[];
  github_read: boolean;
  max_output_bytes: number;
}

export interface BoardExtensionDraftOverride {
  command: string;
  output_dir: string | null;
  routing_mode: BoardExtensionRoutingMode;
  runtime: BoardExtensionRuntime;
}

export interface BoardExtensionRunView {
  id: string;
  extension_id: string;
  repository_id: string;
  mode: BoardExtensionRunMode;
  trigger_kind: BoardExtensionTriggerKind;
  trigger_ref: string | null;
  status: BoardExtensionRunStatus;
  started_at: number | null;
  finished_at: number | null;
  duration_ms: number | null;
  output_bytes: number;
  output_files: number;
  log_excerpt: string | null;
  preview: Json | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
}

export interface BoardExtensionView {
  id: string;
  repository_id: string;
  slug: string;
  title: string;
  sort_order: number;
  enabled: boolean;
  command: string;
  output_dir: string | null;
  routing_mode: BoardExtensionRoutingMode;
  revision: number;
  triggers: BoardExtensionTriggers;
  runtime: BoardExtensionRuntime;
  next_scheduled_at: number | null;
  last_collected_at: number | null;
  last_status: string | null;
  last_error: string | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface BoardExtensionDetailView extends BoardExtensionView {
  recent_runs: BoardExtensionRunView[];
}

export interface BoardManifestExtensionEntry {
  slug: string;
  title: string;
  sort_order: number;
  routing_mode: BoardExtensionRoutingMode;
  revision: number;
  published: boolean;
  last_collected_at: number | null;
  last_status: string | null;
  last_error: string | null;
  app_path: string;
}

export const BOARD_EXTENSION_LIMITS = {
  max_extensions_per_repo: 24,
  slug_max_length: 32,
  title_max_length: 64,
  command_max_length: 500,
  output_dir_max_length: 240,
  default_timeout_seconds: 180,
  min_timeout_seconds: 10,
  max_timeout_seconds: 900,
  default_cooldown_ms: 300_000,
  min_cooldown_ms: 0,
  max_cooldown_ms: 86_400_000,
  default_max_output_bytes: 50 * 1024 * 1024,
  min_max_output_bytes: 64 * 1024,
  max_output_bytes_project_admin: 50 * 1024 * 1024,
  max_output_bytes_super_admin: 200 * 1024 * 1024,
  max_output_files: 5000,
  max_single_output_file_bytes: 24 * 1024 * 1024,
  max_state_bytes: 20 * 1024 * 1024,
  max_state_files: 500,
  max_webhooks_per_extension: 10,
  max_paths_per_webhook: 32,
  max_ssh_targets_per_extension: 16,
  max_runs_retained_per_extension: 100,
} as const;

export const BOARD_EXTENSION_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RESERVED_SLUGS = new Set<string>(BUILTIN_BOARD_TABS);
const VALID_WEBHOOK_EVENTS = new Set(['workflow_run', 'release', 'push']);
const SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const VALID_CONCLUSIONS = new Set([
  'success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure',
]);

export function defaultBoardExtensionTriggers(): BoardExtensionTriggers {
  return {
    webhooks: [],
    schedule: null,
    cooldown_ms: BOARD_EXTENSION_LIMITS.default_cooldown_ms,
  };
}

export function defaultBoardExtensionRuntime(): BoardExtensionRuntime {
  return {
    timeout_seconds: BOARD_EXTENSION_LIMITS.default_timeout_seconds,
    secret_environment: null,
    ssh_target_aliases: [],
    github_read: false,
    max_output_bytes: BOARD_EXTENSION_LIMITS.default_max_output_bytes,
  };
}

export function validateBoardExtensionSlug(raw: unknown, field = 'slug'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_extension_slug', field);
  const slug = raw.trim().toLowerCase();
  if (!BOARD_EXTENSION_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) {
    return fail(400, 'invalid_board_extension_slug', field);
  }
  return slug;
}

export function validateBoardExtensionTitle(raw: unknown, field = 'title'): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_extension_title', field);
  const title = raw.trim();
  if (!title || title.length > BOARD_EXTENSION_LIMITS.title_max_length || /[\x00-\x1f\x7f]/.test(title)) {
    return fail(400, 'invalid_board_extension_title', field);
  }
  return title;
}

export function validateBoardExtensionRoutingMode(raw: unknown, field = 'routing_mode'): BoardExtensionRoutingMode {
  if (raw === 'static' || raw === 'spa') return raw;
  return fail(400, 'invalid_board_extension_routing_mode', field);
}

export function validateBoardExtensionSortOrder(raw: unknown, field = 'sort_order'): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > 10_000) {
    return fail(400, 'invalid_board_extension_sort_order', field);
  }
  return raw;
}

export function validateBoardExtensionOutputDir(raw: unknown, field = 'output_dir'): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return fail(400, 'invalid_board_extension_output_dir', field);
  let trimmed = raw.trim();
  if (!trimmed) return null;
  while (trimmed.startsWith('./')) trimmed = trimmed.slice(2);
  while (trimmed.endsWith('/')) trimmed = trimmed.slice(0, -1);
  if (!trimmed) return fail(400, 'invalid_board_extension_output_dir', field);
  const checked = validateBoardRelativePath(trimmed, {
    forbidHidden: false,
    maxLength: BOARD_EXTENSION_LIMITS.output_dir_max_length,
  });
  if (!checked.ok) {
    return fail(400, 'invalid_board_extension_output_dir', field, { reason: checked.reason });
  }
  return checked.path;
}

function collectRedactorValues(store: Store, repositoryId: string): string[] {
  const values = new Set<string>();
  for (const v of configuredRedactor(store).values) values.add(v);
  for (const v of configuredRedactor(store, repositoryId).values) values.add(v);
  return [...values];
}

export function validateBoardExtensionCommand(
  raw: unknown,
  redactorValues: readonly string[] = [],
  field = 'command',
): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_extension_command', field);
  const cmd = raw.trim();
  if (!cmd || cmd.length > BOARD_EXTENSION_LIMITS.command_max_length || /[\x00-\x1f\x7f]/.test(cmd)) {
    return fail(400, 'invalid_board_extension_command', field);
  }
  const violation = scanPublicBoardText(cmd, field, redactorValues);
  if (violation) {
    return fail(400, 'board_extension_secret_in_source', field, { reason: violation.reason });
  }
  return cmd;
}

export function parseBoardExtensionTriggersInput(
  raw: unknown,
  current: BoardExtensionTriggers = defaultBoardExtensionTriggers(),
  field = 'triggers',
): BoardExtensionTriggers {
  if (raw === undefined) return current;
  const obj = object(raw);
  fields(obj, ['webhooks', 'schedule', 'cooldown_ms']);

  let webhooks = current.webhooks;
  if (obj.webhooks !== undefined) {
    if (!Array.isArray(obj.webhooks) || obj.webhooks.length > BOARD_EXTENSION_LIMITS.max_webhooks_per_extension) {
      return fail(400, 'invalid_board_extension_webhooks', `${field}.webhooks`, {
        limit: BOARD_EXTENSION_LIMITS.max_webhooks_per_extension,
      });
    }
    webhooks = obj.webhooks.map((entry, idx) => {
      const rule = object(entry);
      fields(rule, ['event', 'action', 'workflow', 'branch', 'conclusions', 'paths']);
      if (typeof rule.event !== 'string' || !VALID_WEBHOOK_EVENTS.has(rule.event)) {
        return fail(400, 'invalid_board_extension_webhook_event', `${field}.webhooks[${idx}].event`);
      }
      const parsed: BoardExtensionWebhookRule = { event: rule.event as BoardExtensionWebhookRule['event'] };
      if (rule.action !== undefined && rule.action !== null && rule.action !== '') {
        if (typeof rule.action !== 'string' || rule.action.trim().length > 64 || /[\x00-\x1f\x7f]/.test(rule.action)) {
          return fail(400, 'invalid_field', `${field}.webhooks[${idx}].action`);
        }
        parsed.action = rule.action.trim();
      } else if (parsed.event === 'workflow_run') {
        parsed.action = 'completed';
      }
      if (rule.workflow !== undefined && rule.workflow !== null && rule.workflow !== '') {
        if (typeof rule.workflow !== 'string' || rule.workflow.trim().length > 200 || /[\x00-\x1f\x7f]/.test(rule.workflow)) {
          return fail(400, 'invalid_field', `${field}.webhooks[${idx}].workflow`);
        }
        parsed.workflow = rule.workflow.trim();
      }
      if (rule.branch !== undefined && rule.branch !== null && rule.branch !== '') {
        if (typeof rule.branch !== 'string' || rule.branch.trim().length > 160 || /[\x00-\x1f\x7f]/.test(rule.branch)) {
          return fail(400, 'invalid_field', `${field}.webhooks[${idx}].branch`);
        }
        parsed.branch = rule.branch.trim();
      }
      if (rule.conclusions !== undefined && rule.conclusions !== null) {
        if (!Array.isArray(rule.conclusions) || rule.conclusions.length > 12) {
          return fail(400, 'invalid_field', `${field}.webhooks[${idx}].conclusions`);
        }
        const cleaned: string[] = [];
        for (const c of rule.conclusions) {
          if (typeof c !== 'string' || !VALID_CONCLUSIONS.has(c.trim().toLowerCase())) {
            return fail(400, 'invalid_field', `${field}.webhooks[${idx}].conclusions`);
          }
          const lower = c.trim().toLowerCase();
          if (!cleaned.includes(lower)) cleaned.push(lower);
        }
        if (cleaned.length) parsed.conclusions = cleaned;
      }
      if (rule.paths !== undefined && rule.paths !== null) {
        if (!Array.isArray(rule.paths) || rule.paths.length > BOARD_EXTENSION_LIMITS.max_paths_per_webhook) {
          return fail(400, 'invalid_field', `${field}.webhooks[${idx}].paths`);
        }
        const cleaned: string[] = [];
        for (const p of rule.paths) {
          if (typeof p !== 'string') return fail(400, 'invalid_field', `${field}.webhooks[${idx}].paths`);
          const pattern = p.trim();
          if (!pattern || pattern.length > 200 || /[\x00-\x1f\x7f\\]/.test(pattern)) {
            return fail(400, 'invalid_field', `${field}.webhooks[${idx}].paths`);
          }
          if (!cleaned.includes(pattern)) cleaned.push(pattern);
        }
        if (cleaned.length) parsed.paths = cleaned;
      }
      return parsed;
    });
  }

  let schedule = current.schedule;
  if (obj.schedule !== undefined) {
    if (obj.schedule === null) {
      schedule = null;
    } else {
      const s = object(obj.schedule);
      fields(s, ['cron', 'timezone']);
      if (typeof s.cron !== 'string' || !s.cron.trim() || s.cron.trim().length > 120) {
        return fail(400, 'invalid_schedule_cron', `${field}.schedule.cron`);
      }
      const cron = s.cron.trim();
      parseCron(cron);
      const timezone = s.timezone === undefined || s.timezone === null || s.timezone === ''
        ? 'UTC'
        : (typeof s.timezone === 'string' ? s.timezone.trim() : '');
      if (!timezone || timezone.length > 80) {
        return fail(400, 'invalid_schedule_timezone', `${field}.schedule.timezone`);
      }
      localParts(Date.now(), timezone);
      schedule = { cron, timezone };
    }
  }

  let cooldownMs = current.cooldown_ms;
  if (obj.cooldown_ms !== undefined) {
    if (
      typeof obj.cooldown_ms !== 'number'
      || !Number.isSafeInteger(obj.cooldown_ms)
      || obj.cooldown_ms < BOARD_EXTENSION_LIMITS.min_cooldown_ms
      || obj.cooldown_ms > BOARD_EXTENSION_LIMITS.max_cooldown_ms
    ) {
      return fail(400, 'invalid_board_extension_cooldown', `${field}.cooldown_ms`);
    }
    cooldownMs = obj.cooldown_ms;
  }

  return { webhooks, schedule, cooldown_ms: cooldownMs };
}

export function parseBoardExtensionRuntimeInput(
  raw: unknown,
  current: BoardExtensionRuntime = defaultBoardExtensionRuntime(),
  options: { isSuperAdmin?: boolean; field?: string; allowLegacyFields?: boolean } = {},
): BoardExtensionRuntime {
  if (raw === undefined) return current;
  const field = options.field ?? 'runtime';
  const obj = object(raw);
  fields(obj, [
    'timeout_seconds',
    'secret_environment',
    'ssh_target_aliases',
    'github_read',
    'max_output_bytes',
    ...(options.allowLegacyFields ? ['checkout_default_branch'] : []),
  ]);

  let timeoutSeconds = current.timeout_seconds;
  if (obj.timeout_seconds !== undefined) {
    if (
      typeof obj.timeout_seconds !== 'number'
      || !Number.isSafeInteger(obj.timeout_seconds)
      || obj.timeout_seconds < BOARD_EXTENSION_LIMITS.min_timeout_seconds
      || obj.timeout_seconds > BOARD_EXTENSION_LIMITS.max_timeout_seconds
    ) {
      return fail(400, 'invalid_board_extension_timeout', `${field}.timeout_seconds`);
    }
    timeoutSeconds = obj.timeout_seconds;
  }

  let secretEnvironment = current.secret_environment;
  if (obj.secret_environment !== undefined) {
    if (obj.secret_environment === null || obj.secret_environment === '') {
      secretEnvironment = null;
    } else {
      secretEnvironment = validateSecretEnvironmentName(obj.secret_environment, `${field}.secret_environment`);
    }
  }

  let sshTargetAliases = current.ssh_target_aliases;
  if (obj.ssh_target_aliases !== undefined) {
    if (!Array.isArray(obj.ssh_target_aliases) || obj.ssh_target_aliases.length > BOARD_EXTENSION_LIMITS.max_ssh_targets_per_extension) {
      return fail(400, 'invalid_board_extension_ssh_targets', `${field}.ssh_target_aliases`);
    }
    const dedup: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < obj.ssh_target_aliases.length; i++) {
      const val = obj.ssh_target_aliases[i];
      if (typeof val !== 'string' || !SSH_ALIAS_RE.test(val.trim())) {
        return fail(400, 'invalid_board_extension_ssh_targets', `${field}.ssh_target_aliases[${i}]`);
      }
      const trimmed = val.trim();
      const lower = trimmed.toLowerCase();
      if (!seen.has(lower)) {
        seen.add(lower);
        dedup.push(trimmed);
      }
    }
    sshTargetAliases = dedup;
  }

  let githubRead = current.github_read;
  if (obj.github_read !== undefined) {
    if (typeof obj.github_read !== 'boolean') return fail(400, 'invalid_field', `${field}.github_read`);
    githubRead = obj.github_read;
  }

  let maxOutputBytes = current.max_output_bytes;
  if (obj.max_output_bytes !== undefined) {
    if (
      typeof obj.max_output_bytes !== 'number'
      || !Number.isSafeInteger(obj.max_output_bytes)
      || obj.max_output_bytes < BOARD_EXTENSION_LIMITS.min_max_output_bytes
      || obj.max_output_bytes > BOARD_EXTENSION_LIMITS.max_output_bytes_super_admin
    ) {
      return fail(400, 'invalid_board_extension_output_limit', `${field}.max_output_bytes`);
    }
    if (
      !options.isSuperAdmin
      && obj.max_output_bytes > BOARD_EXTENSION_LIMITS.max_output_bytes_project_admin
      && obj.max_output_bytes !== current.max_output_bytes
    ) {
      return fail(403, 'board_extension_output_limit_super_admin_only', `${field}.max_output_bytes`, {
        project_admin_limit: BOARD_EXTENSION_LIMITS.max_output_bytes_project_admin,
        super_admin_limit: BOARD_EXTENSION_LIMITS.max_output_bytes_super_admin,
      });
    }
    maxOutputBytes = obj.max_output_bytes;
  }

  return {
    timeout_seconds: timeoutSeconds,
    secret_environment: secretEnvironment,
    ssh_target_aliases: sshTargetAliases,
    github_read: githubRead,
    max_output_bytes: maxOutputBytes,
  };
}

export function normalizeStoredTriggers(raw: unknown): BoardExtensionTriggers {
  const defaults = defaultBoardExtensionTriggers();
  if (typeof raw !== 'string' || !raw.trim()) return defaults;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    return parseBoardExtensionTriggersInput(parsed, defaults);
  } catch {
    return defaults;
  }
}

export function normalizeStoredRuntime(raw: unknown): BoardExtensionRuntime {
  const defaults = defaultBoardExtensionRuntime();
  if (typeof raw !== 'string' || !raw.trim()) return defaults;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return defaults;
    return parseBoardExtensionRuntimeInput(parsed, defaults, { isSuperAdmin: true, allowLegacyFields: true });
  } catch {
    return defaults;
  }
}

export function computeNextScheduledAt(
  enabled: boolean,
  triggers: BoardExtensionTriggers,
  nowMs: number,
): number | null {
  if (!enabled || !triggers.schedule) return null;
  return nextTime(
    {
      cron: triggers.schedule.cron,
      timezone: triggers.schedule.timezone,
      start_at: nowMs,
    },
    nowMs,
  );
}

export function projectExtensionRow(row: Row): BoardExtensionView {
  return {
    id: String(row.id),
    repository_id: String(row.repository_id),
    slug: String(row.slug),
    title: String(row.title),
    sort_order: Number(row.sort_order),
    enabled: Boolean(row.enabled),
    command: String(row.command ?? ''),
    output_dir: typeof row.output_dir === 'string' && row.output_dir ? row.output_dir : null,
    routing_mode: row.routing_mode === 'spa' ? 'spa' : 'static',
    revision: Number(row.revision),
    triggers: normalizeStoredTriggers(row.triggers_json),
    runtime: normalizeStoredRuntime(row.runtime_json),
    next_scheduled_at: row.next_scheduled_at != null ? Number(row.next_scheduled_at) : null,
    last_collected_at: row.last_collected_at != null ? Number(row.last_collected_at) : null,
    last_status: typeof row.last_status === 'string' && row.last_status ? row.last_status : null,
    last_error: typeof row.last_error === 'string' && row.last_error ? row.last_error : null,
    created_by: String(row.created_by),
    updated_by: String(row.updated_by),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function projectExtensionRunRow(row: Row): BoardExtensionRunView {
  let preview: Json | null = null;
  if (typeof row.preview_json === 'string' && row.preview_json.trim()) {
    try {
      const parsed = JSON.parse(row.preview_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) preview = parsed as Json;
    } catch {
      preview = null;
    }
  }
  return {
    id: String(row.id),
    extension_id: String(row.extension_id),
    repository_id: String(row.repository_id),
    mode: row.mode === 'dry_run' ? 'dry_run' : 'publish',
    trigger_kind: (row.trigger_kind as BoardExtensionTriggerKind) || 'manual',
    trigger_ref: typeof row.trigger_ref === 'string' && row.trigger_ref ? row.trigger_ref : null,
    status: (row.status as BoardExtensionRunStatus) || 'failed',
    started_at: row.started_at != null ? Number(row.started_at) : null,
    finished_at: row.finished_at != null ? Number(row.finished_at) : null,
    duration_ms: row.duration_ms != null ? Number(row.duration_ms) : null,
    output_bytes: Number(row.output_bytes ?? 0),
    output_files: Number(row.output_files ?? 0),
    log_excerpt: typeof row.log_excerpt === 'string' ? row.log_excerpt : null,
    preview,
    error_code: typeof row.error_code === 'string' && row.error_code ? row.error_code : null,
    error_message: typeof row.error_message === 'string' && row.error_message ? row.error_message : null,
    created_at: String(row.created_at),
  };
}

export function listBoardExtensions(store: Store, repositoryId: string): BoardExtensionView[] {
  return store.all(
    `SELECT * FROM public_board_extensions
      WHERE repository_id=?
      ORDER BY sort_order ASC, slug ASC`,
    repositoryId,
  ).map(projectExtensionRow);
}

export function getBoardExtensionRow(store: Store, repositoryId: string, slug: string): Row | undefined {
  const normalized = slug.trim().toLowerCase();
  if (!BOARD_EXTENSION_SLUG_RE.test(normalized)) return undefined;
  return store.get(
    'SELECT * FROM public_board_extensions WHERE repository_id=? AND slug=?',
    repositoryId,
    normalized,
  );
}

export function listBoardExtensionRuns(
  store: Store,
  extensionId: string,
  limit = 25,
  offset = 0,
): BoardExtensionRunView[] {
  const safeLimit = Math.max(1, Math.min(101, Math.floor(limit)));
  const safeOffset = Math.max(0, Math.floor(offset));
  return store.all(
    `SELECT * FROM public_board_extension_runs
      WHERE extension_id=?
      ORDER BY COALESCE(started_at, 0) DESC, created_at DESC, id DESC
      LIMIT ? OFFSET ?`,
    extensionId,
    safeLimit,
    safeOffset,
  ).map(projectExtensionRunRow);
}

export function parseBoardExtensionDraftOverride(
  store: Store,
  repositoryId: string,
  slug: string,
  rawDraft: unknown,
  isSuperAdmin: boolean,
): BoardExtensionDraftOverride {
  const draft = object(rawDraft);
  fields(draft, ['command', 'output_dir', 'routing_mode', 'runtime']);
  const extRow = getBoardExtensionRow(store, repositoryId, slug);
  if (!extRow) return fail(404, 'board_extension_not_found');
  const ext = projectExtensionRow(extRow);

  const redactorValues = collectRedactorValues(store, repositoryId);
  const command = draft.command !== undefined
    ? validateBoardExtensionCommand(draft.command, redactorValues, 'draft.command')
    : ext.command;
  const outputDir = draft.output_dir !== undefined
    ? validateBoardExtensionOutputDir(draft.output_dir, 'draft.output_dir')
    : ext.output_dir;
  const routingMode = draft.routing_mode !== undefined
    ? validateBoardExtensionRoutingMode(draft.routing_mode, 'draft.routing_mode')
    : ext.routing_mode;
  const runtime = draft.runtime !== undefined
    ? parseBoardExtensionRuntimeInput(draft.runtime, ext.runtime, { isSuperAdmin, field: 'draft.runtime' })
    : ext.runtime;
  assertBoardExtensionGithubReadSupported(store, repositoryId, runtime.github_read, 'draft.runtime.github_read');

  return {
    command,
    output_dir: outputDir,
    routing_mode: routingMode,
    runtime,
  };
}

export function getBoardExtensionRun(store: Store, extensionId: string, runId: string): BoardExtensionRunView | null {
  const row = store.get(
    'SELECT * FROM public_board_extension_runs WHERE extension_id=? AND id=?',
    extensionId,
    runId,
  );
  return row ? projectExtensionRunRow(row) : null;
}

export function getBoardExtensionDetail(
  store: Store,
  repositoryId: string,
  slug: string,
): BoardExtensionDetailView | null {
  const row = getBoardExtensionRow(store, repositoryId, slug);
  if (!row) return null;
  const base = projectExtensionRow(row);
  return {
    ...base,
    recent_runs: listBoardExtensionRuns(store, base.id, 20),
  };
}

function repositoryAccountType(store: Store, repositoryId: string): string | null {
  const repo = store.get(
    `SELECT a.type
       FROM repositories r
       JOIN accounts a ON a.id=r.account_id
      WHERE r.id=?`,
    repositoryId,
  );
  if (repo?.type) return String(repo.type);
  const installed = store.get(
    `SELECT a.type
       FROM installed_repositories i
       JOIN accounts a ON a.id=i.account_id
      WHERE i.repository_id=?
      ORDER BY i.installed DESC, i.synced_at DESC
      LIMIT 1`,
    repositoryId,
  );
  return installed?.type ? String(installed.type) : null;
}

/**
 * Ensures `runtime.github_read` is only enabled on GitHub App repositories where short-lived,
 * read-only installation tokens can be minted safely (never injecting a long-lived `bot_account` PAT).
 */
export function assertBoardExtensionGithubReadSupported(
  store: Store,
  repositoryId: string,
  githubRead: boolean,
  field = 'runtime.github_read',
): void {
  if (!githubRead) return;
  if (repositoryAccountType(store, repositoryId) !== 'github_app') {
    fail(400, 'board_github_read_requires_github_app', field);
  }
}

export function createBoardExtension(
  store: Store,
  repositoryId: string,
  rawInput: unknown,
  actorId: string,
  options: { isSuperAdmin?: boolean } = {},
): BoardExtensionDetailView {
  const input = object(rawInput);
  fields(input, [
    'slug',
    'title',
    'sort_order',
    'enabled',
    'command',
    'output_dir',
    'routing_mode',
    'triggers',
    'runtime',
  ]);
  const slug = validateBoardExtensionSlug(input.slug, 'slug');
  const title = validateBoardExtensionTitle(input.title, 'title');
  const sortOrder = input.sort_order === undefined ? 100 : validateBoardExtensionSortOrder(input.sort_order, 'sort_order');
  const enabled = input.enabled === undefined ? true : (typeof input.enabled === 'boolean' ? input.enabled : fail(400, 'invalid_field', 'enabled'));
  if (enabled && !independentBoardOrigin(store)) {
    return fail(409, 'board_origin_required', 'enabled');
  }
  const redactorValues = collectRedactorValues(store, repositoryId);
  const command = validateBoardExtensionCommand(input.command, redactorValues, 'command');
  const outputDir = validateBoardExtensionOutputDir(input.output_dir, 'output_dir');
  const routingMode = input.routing_mode === undefined ? 'static' : validateBoardExtensionRoutingMode(input.routing_mode, 'routing_mode');
  const triggers = parseBoardExtensionTriggersInput(input.triggers, defaultBoardExtensionTriggers(), 'triggers');
  const runtime = parseBoardExtensionRuntimeInput(input.runtime, defaultBoardExtensionRuntime(), {
    isSuperAdmin: options.isSuperAdmin,
    field: 'runtime',
  });
  assertBoardExtensionGithubReadSupported(store, repositoryId, runtime.github_read, 'runtime.github_read');

  const nowMs = resolveBoardNow(store);
  const nowIso = new Date(nowMs).toISOString();
  const nextScheduledAt = computeNextScheduledAt(enabled, triggers, nowMs);

  return store.transaction(() => {
    const count = Number(
      store.get('SELECT COUNT(*) AS count FROM public_board_extensions WHERE repository_id=?', repositoryId)?.count ?? 0,
    );
    if (count >= BOARD_EXTENSION_LIMITS.max_extensions_per_repo) {
      return fail(400, 'board_extension_limit_reached', 'slug', {
        limit: BOARD_EXTENSION_LIMITS.max_extensions_per_repo,
      });
    }
    const existing = store.get(
      'SELECT id FROM public_board_extensions WHERE repository_id=? AND slug=?',
      repositoryId,
      slug,
    );
    if (existing) return fail(409, 'board_extension_exists', 'slug');

    const id = randomId();
    store.run(
      `INSERT INTO public_board_extensions
        (id, repository_id, slug, title, sort_order, enabled, command, output_dir, routing_mode, revision,
         triggers_json, runtime_json, next_scheduled_at, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      repositoryId,
      slug,
      title,
      sortOrder,
      enabled ? 1 : 0,
      command,
      outputDir,
      routingMode,
      JSON.stringify(triggers),
      JSON.stringify(runtime),
      nextScheduledAt,
      actorId,
      actorId,
      nowIso,
      nowIso,
    );
    store.audit(actorId, 'repository.board.extension_created', `${repositoryId}/${slug}`, repositoryId);
    return getBoardExtensionDetail(store, repositoryId, slug)!;
  });
}

export function updateBoardExtension(
  store: Store,
  repositoryId: string,
  slug: string,
  rawInput: unknown,
  actorId: string,
  options: { isSuperAdmin?: boolean } = {},
): { detail: BoardExtensionDetailView; metadataChanged: boolean } {
  const input = object(rawInput);
  fields(input, [
    'expected_revision',
    'title',
    'sort_order',
    'enabled',
    'command',
    'output_dir',
    'routing_mode',
    'triggers',
    'runtime',
  ]);
  if (typeof input.expected_revision !== 'number' || !Number.isSafeInteger(input.expected_revision) || input.expected_revision < 1) {
    return fail(400, 'expected_revision_required', 'expected_revision');
  }
  const expectedRevision = input.expected_revision;
  const redactorValues = collectRedactorValues(store, repositoryId);

  return store.transaction(() => {
    const existingRow = getBoardExtensionRow(store, repositoryId, slug);
    if (!existingRow) return fail(404, 'board_extension_not_found');
    const current = projectExtensionRow(existingRow);
    if (current.revision !== expectedRevision) {
      return fail(409, 'board_extension_revision_conflict', 'expected_revision', {
        current_revision: current.revision,
      });
    }

    const title = input.title !== undefined ? validateBoardExtensionTitle(input.title, 'title') : current.title;
    const sortOrder = input.sort_order !== undefined ? validateBoardExtensionSortOrder(input.sort_order, 'sort_order') : current.sort_order;
    const enabled = input.enabled !== undefined
      ? (typeof input.enabled === 'boolean' ? input.enabled : fail(400, 'invalid_field', 'enabled'))
      : current.enabled;
    if (enabled && !independentBoardOrigin(store)) {
      return fail(409, 'board_origin_required', 'enabled');
    }
    const command = input.command !== undefined
      ? validateBoardExtensionCommand(input.command, redactorValues, 'command')
      : current.command;
    const outputDir = input.output_dir !== undefined
      ? validateBoardExtensionOutputDir(input.output_dir, 'output_dir')
      : current.output_dir;
    const routingMode = input.routing_mode !== undefined
      ? validateBoardExtensionRoutingMode(input.routing_mode, 'routing_mode')
      : current.routing_mode;
    const triggers = parseBoardExtensionTriggersInput(input.triggers, current.triggers, 'triggers');
    const runtime = parseBoardExtensionRuntimeInput(input.runtime, current.runtime, {
      isSuperAdmin: options.isSuperAdmin,
      field: 'runtime',
    });
    assertBoardExtensionGithubReadSupported(store, repositoryId, runtime.github_read, 'runtime.github_read');

    const nowMs = resolveBoardNow(store);
    const nowIso = new Date(nowMs).toISOString();
    const scheduleChanged =
      enabled !== current.enabled
      || JSON.stringify(triggers.schedule) !== JSON.stringify(current.triggers.schedule);
    const nextScheduledAt = scheduleChanged
      ? computeNextScheduledAt(enabled, triggers, nowMs)
      : current.next_scheduled_at;

    const updated = store.run(
      `UPDATE public_board_extensions
          SET title=?,
              sort_order=?,
              enabled=?,
              command=?,
              output_dir=?,
              routing_mode=?,
              revision=revision+1,
              triggers_json=?,
              runtime_json=?,
              next_scheduled_at=?,
              pending_trigger_json=CASE WHEN ?=0 THEN NULL ELSE pending_trigger_json END,
              pending_trigger_at=CASE WHEN ?=0 THEN NULL ELSE pending_trigger_at END,
              updated_by=?,
              updated_at=?
        WHERE id=? AND revision=?`,
      title,
      sortOrder,
      enabled ? 1 : 0,
      command,
      outputDir,
      routingMode,
      JSON.stringify(triggers),
      JSON.stringify(runtime),
      nextScheduledAt,
      enabled ? 1 : 0,
      enabled ? 1 : 0,
      actorId,
      nowIso,
      current.id,
      expectedRevision,
    );
    if (!updated.changes) {
      return fail(409, 'board_extension_revision_conflict', 'expected_revision');
    }
    store.audit(actorId, 'repository.board.extension_updated', `${repositoryId}/${current.slug}`, repositoryId);
    const metadataChanged =
      title !== current.title
      || sortOrder !== current.sort_order
      || enabled !== current.enabled
      || routingMode !== current.routing_mode;
    return {
      detail: getBoardExtensionDetail(store, repositoryId, current.slug)!,
      metadataChanged,
    };
  });
}

export function deleteBoardExtensionRecord(
  store: Store,
  repositoryId: string,
  slug: string,
  actorId: string,
): { deleted: true; id: string; slug: string } {
  return store.transaction(() => {
    const existingRow = getBoardExtensionRow(store, repositoryId, slug);
    if (!existingRow) return fail(404, 'board_extension_not_found');
    const id = String(existingRow.id);
    const normalizedSlug = String(existingRow.slug);
    store.run('DELETE FROM public_board_extension_runs WHERE extension_id=?', id);
    store.run('DELETE FROM public_board_extensions WHERE id=?', id);
    store.audit(actorId, 'repository.board.extension_deleted', `${repositoryId}/${normalizedSlug}`, repositoryId);
    return { deleted: true, id, slug: normalizedSlug };
  });
}

export function pruneBoardExtensionRuns(
  store: Store,
  extensionId: string,
  keep = BOARD_EXTENSION_LIMITS.max_runs_retained_per_extension,
): void {
  const safeKeep = Math.max(1, Math.floor(keep));
  store.run(
    `DELETE FROM public_board_extension_runs
      WHERE extension_id=?
        AND status NOT IN ('queued','running')
        AND id NOT IN (
          SELECT id FROM public_board_extension_runs
           WHERE extension_id=?
           ORDER BY COALESCE(started_at, 0) DESC, created_at DESC, id DESC
           LIMIT ?
        )`,
    extensionId,
    extensionId,
    safeKeep,
  );
}

/**
 * Builds the `extensions` array for `board/data/manifest.json`.
 * Custom static-site tabs are only advertised when an independent public-board origin is configured.
 */
export function buildManifestExtensions(
  store: Store,
  repositoryId: string,
  publishedSlugs: ReadonlySet<string>,
): BoardManifestExtensionEntry[] {
  const hasIndependentOrigin = Boolean(independentBoardOrigin(store));
  if (!hasIndependentOrigin) return [];
  const out: BoardManifestExtensionEntry[] = [];
  for (const ext of listBoardExtensions(store, repositoryId)) {
    if (!ext.enabled) continue;
    out.push({
      slug: ext.slug,
      title: ext.title,
      sort_order: ext.sort_order,
      routing_mode: ext.routing_mode,
      revision: ext.revision,
      published: publishedSlugs.has(ext.slug),
      last_collected_at: ext.last_collected_at,
      last_status: ext.last_status,
      last_error: ext.last_error,
      app_path: `./apps/${ext.slug}/`,
    });
  }
  return out;
}
