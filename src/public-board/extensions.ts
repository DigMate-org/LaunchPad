import { createHash } from 'node:crypto';
import type { Row, Store } from '../storage/database.js';
import { fail, fields, object, randomId, type Json } from '../core/security.js';
import { configuredRedactor } from '../core/redaction.js';
import { validateSecretEnvironmentName } from '../projects/secrets.js';
import { localParts, nextTime, parseCron } from '../schedules/time.js';
import { BUILTIN_BOARD_TABS } from './config.js';
import { independentBoardOrigin, resolveBoardNow } from './state.js';
import { scanPublicBoardBuffer, scanPublicBoardText, validateBoardRelativePath } from './security-scan.js';

export type BoardExtensionRenderMode = 'declarative' | 'custom_app';
export type BoardExtensionRunMode = 'publish' | 'dry_run';
export type BoardExtensionTriggerKind = 'webhook' | 'schedule' | 'manual' | 'assistant';
export type BoardExtensionRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'rejected';

export interface BoardExtensionWebhookRule {
  event: 'workflow_run' | 'release' | 'push';
  action?: string;
  workflow?: string;
  branch?: string;
  conclusions?: string[];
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
  checkout_default_branch: boolean;
  max_output_bytes: number;
}

export interface BoardExtensionFile {
  path: string;
  content: string;
  encoding: 'utf8' | 'base64';
  executable?: boolean;
}

export interface BoardExtensionDraftOverride {
  entry_command: string;
  files: BoardExtensionFile[];
  runtime?: BoardExtensionRuntime;
  render_mode?: BoardExtensionRenderMode;
}

export interface BoardExtensionVersionView {
  extension_id: string;
  version: number;
  content_hash: string;
  entry_command: string;
  summary: string;
  file_count: number;
  total_bytes: number;
  created_by: string;
  created_at: string;
  files?: BoardExtensionFile[];
}

export interface BoardExtensionRunView {
  id: string;
  extension_id: string;
  repository_id: string;
  version: number;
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
  render_mode: BoardExtensionRenderMode;
  active_version: number;
  latest_version: number;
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
  current_version: BoardExtensionVersionView;
  versions: BoardExtensionVersionView[];
  recent_runs: BoardExtensionRunView[];
}

export interface BoardManifestExtensionEntry {
  slug: string;
  title: string;
  render_mode: BoardExtensionRenderMode;
  sort_order: number;
  active_version: number;
  published: boolean;
  last_collected_at: number | null;
  last_status: string | null;
  last_error: string | null;
  data_path: string;
  app_path: string | null;
}

export const BOARD_EXTENSION_LIMITS = {
  max_extensions_per_repo: 24,
  slug_max_length: 32,
  title_max_length: 64,
  summary_max_length: 300,
  entry_command_max_length: 500,
  max_files_per_version: 128,
  max_file_bytes: 1024 * 1024,
  max_version_total_bytes: 8 * 1024 * 1024,
  default_timeout_seconds: 180,
  min_timeout_seconds: 10,
  max_timeout_seconds: 900,
  default_cooldown_ms: 300_000,
  min_cooldown_ms: 0,
  max_cooldown_ms: 86_400_000,
  default_max_output_bytes: 20 * 1024 * 1024,
  min_max_output_bytes: 64 * 1024,
  max_output_bytes_project_admin: 20 * 1024 * 1024,
  max_output_bytes_super_admin: 100 * 1024 * 1024,
  max_output_files: 500,
  max_state_bytes: 20 * 1024 * 1024,
  max_state_files: 500,
  max_webhooks_per_extension: 10,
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
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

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
    checkout_default_branch: false,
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

export function validateBoardExtensionRenderMode(raw: unknown, field = 'render_mode'): BoardExtensionRenderMode {
  if (raw === 'declarative' || raw === 'custom_app') return raw;
  return fail(400, 'invalid_board_extension_render_mode', field);
}

export function validateBoardExtensionSortOrder(raw: unknown, field = 'sort_order'): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || raw > 10_000) {
    return fail(400, 'invalid_board_extension_sort_order', field);
  }
  return raw;
}

export function validateBoardExtensionSummary(raw: unknown, field = 'summary'): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string' || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw)) {
    return fail(400, 'invalid_board_extension_summary', field);
  }
  const trimmed = raw.trim();
  if (trimmed.length > BOARD_EXTENSION_LIMITS.summary_max_length) {
    return fail(400, 'invalid_board_extension_summary', field);
  }
  return trimmed;
}

function collectRedactorValues(store: Store, repositoryId: string): string[] {
  const values = new Set<string>();
  for (const v of configuredRedactor(store).values) values.add(v);
  for (const v of configuredRedactor(store, repositoryId).values) values.add(v);
  return [...values];
}

export function validateBoardExtensionEntryCommand(
  raw: unknown,
  redactorValues: readonly string[] = [],
  field = 'entry_command',
): string {
  if (typeof raw !== 'string') return fail(400, 'invalid_board_extension_command', field);
  const cmd = raw.trim();
  if (!cmd || cmd.length > BOARD_EXTENSION_LIMITS.entry_command_max_length || /[\x00-\x1f\x7f]/.test(cmd)) {
    return fail(400, 'invalid_board_extension_command', field);
  }
  const violation = scanPublicBoardText(cmd, field, redactorValues);
  if (violation) {
    return fail(400, 'board_extension_secret_in_source', field, { reason: violation.reason });
  }
  return cmd;
}

export function decodeExtensionFileBytes(file: BoardExtensionFile): Buffer {
  return file.encoding === 'base64' ? Buffer.from(file.content, 'base64') : Buffer.from(file.content, 'utf8');
}

export function validateBoardExtensionFiles(
  raw: unknown,
  redactorValues: readonly string[] = [],
  field = 'files',
): { files: BoardExtensionFile[]; totalBytes: number } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > BOARD_EXTENSION_LIMITS.max_files_per_version) {
    return fail(400, 'invalid_board_extension_files', field, {
      max_files: BOARD_EXTENSION_LIMITS.max_files_per_version,
    });
  }
  const files: BoardExtensionFile[] = [];
  const seenLower = new Set<string>();
  let totalBytes = 0;

  for (let i = 0; i < raw.length; i++) {
    const item = object(raw[i]);
    fields(item, ['path', 'content', 'encoding', 'executable']);
    const checkedPath = validateBoardRelativePath(item.path, { forbidHidden: false });
    if (!checkedPath.ok) {
      return fail(400, checkedPath.code, `${field}[${i}].path`, { reason: checkedPath.reason });
    }
    const lower = checkedPath.path.toLowerCase();
    if (seenLower.has(lower)) {
      return fail(400, 'duplicate_board_extension_file', `${field}[${i}].path`);
    }
    seenLower.add(lower);

    const encoding = item.encoding === undefined ? 'utf8' : item.encoding;
    if (encoding !== 'utf8' && encoding !== 'base64') {
      return fail(400, 'invalid_board_extension_file_encoding', `${field}[${i}].encoding`);
    }
    if (typeof item.content !== 'string') {
      return fail(400, 'invalid_board_extension_file_content', `${field}[${i}].content`);
    }
    let bytes: Buffer;
    if (encoding === 'utf8') {
      if (item.content.includes('\0')) {
        return fail(400, 'invalid_board_extension_file_content', `${field}[${i}].content`);
      }
      bytes = Buffer.from(item.content, 'utf8');
    } else {
      const normalizedB64 = item.content.replace(/\s+/g, '');
      if (!BASE64_RE.test(normalizedB64)) {
        return fail(400, 'invalid_board_extension_file_content', `${field}[${i}].content`);
      }
      bytes = Buffer.from(normalizedB64, 'base64');
    }
    if (bytes.length > BOARD_EXTENSION_LIMITS.max_file_bytes) {
      return fail(400, 'board_extension_file_too_large', `${field}[${i}].content`, {
        limit: BOARD_EXTENSION_LIMITS.max_file_bytes,
        length: bytes.length,
      });
    }
    totalBytes += bytes.length;
    if (totalBytes > BOARD_EXTENSION_LIMITS.max_version_total_bytes) {
      return fail(400, 'board_extension_bundle_too_large', field, {
        limit: BOARD_EXTENSION_LIMITS.max_version_total_bytes,
        length: totalBytes,
      });
    }
    if (item.executable !== undefined && typeof item.executable !== 'boolean') {
      return fail(400, 'invalid_field', `${field}[${i}].executable`);
    }
    const violation = scanPublicBoardBuffer(bytes, checkedPath.path, redactorValues);
    if (violation) {
      return fail(400, 'board_extension_secret_in_source', `${field}[${i}].content`, {
        file: violation.file,
        reason: violation.reason,
      });
    }
    files.push({
      path: checkedPath.path,
      content: encoding === 'base64' ? bytes.toString('base64') : item.content,
      encoding,
      ...(item.executable === true ? { executable: true } : {}),
    });
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, totalBytes };
}

export function computeExtensionContentHash(entryCommand: string, files: readonly BoardExtensionFile[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash('sha256');
  hash.update(JSON.stringify({
    entry_command: entryCommand,
    files: sorted.map(f => ({
      path: f.path,
      encoding: f.encoding,
      executable: f.executable === true,
      content: f.content,
    })),
  }));
  return hash.digest('hex');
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
      fields(rule, ['event', 'action', 'workflow', 'branch', 'conclusions']);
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
  options: { isSuperAdmin?: boolean; field?: string } = {},
): BoardExtensionRuntime {
  if (raw === undefined) return current;
  const field = options.field ?? 'runtime';
  const obj = object(raw);
  fields(obj, [
    'timeout_seconds',
    'secret_environment',
    'ssh_target_aliases',
    'github_read',
    'checkout_default_branch',
    'max_output_bytes',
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

  let checkoutDefaultBranch = current.checkout_default_branch;
  if (obj.checkout_default_branch !== undefined) {
    if (typeof obj.checkout_default_branch !== 'boolean') return fail(400, 'invalid_field', `${field}.checkout_default_branch`);
    checkoutDefaultBranch = obj.checkout_default_branch;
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
    checkout_default_branch: checkoutDefaultBranch,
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
    return parseBoardExtensionRuntimeInput(parsed, defaults, { isSuperAdmin: true });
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
    render_mode: row.render_mode === 'custom_app' ? 'custom_app' : 'declarative',
    active_version: Number(row.active_version),
    latest_version: Number(row.latest_version),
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

export function parseStoredExtensionFiles(raw: unknown): BoardExtensionFile[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is BoardExtensionFile =>
        !!item
        && typeof item === 'object'
        && typeof (item as any).path === 'string'
        && typeof (item as any).content === 'string'
        && ((item as any).encoding === 'utf8' || (item as any).encoding === 'base64'))
      .map(item => ({
        path: item.path,
        content: item.content,
        encoding: item.encoding,
        ...(item.executable === true ? { executable: true } : {}),
      }));
  } catch {
    return [];
  }
}

export function projectExtensionVersionRow(row: Row, includeFiles: boolean): BoardExtensionVersionView {
  if (!includeFiles) {
    let fileCount = Number(row.file_count ?? 0);
    let totalBytes = Number(row.total_bytes ?? 0);
    // Fallback only for rows created before file_count/total_bytes columns were populated.
    if (fileCount <= 0 && typeof row.files_json === 'string') {
      const files = parseStoredExtensionFiles(row.files_json);
      fileCount = files.length;
      totalBytes = 0;
      for (const f of files) totalBytes += decodeExtensionFileBytes(f).length;
    }
    return {
      extension_id: String(row.extension_id),
      version: Number(row.version),
      content_hash: String(row.content_hash),
      entry_command: String(row.entry_command),
      summary: String(row.summary ?? ''),
      file_count: fileCount,
      total_bytes: totalBytes,
      created_by: String(row.created_by),
      created_at: String(row.created_at),
    };
  }
  const files = parseStoredExtensionFiles(row.files_json);
  let totalBytes = Number(row.total_bytes ?? 0);
  if (totalBytes <= 0 && files.length > 0) {
    totalBytes = 0;
    for (const f of files) totalBytes += decodeExtensionFileBytes(f).length;
  }
  return {
    extension_id: String(row.extension_id),
    version: Number(row.version),
    content_hash: String(row.content_hash),
    entry_command: String(row.entry_command),
    summary: String(row.summary ?? ''),
    file_count: files.length,
    total_bytes: totalBytes,
    created_by: String(row.created_by),
    created_at: String(row.created_at),
    files,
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
    version: Number(row.version),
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

export function listBoardExtensionVersions(
  store: Store,
  extensionId: string,
  limit = 50,
  offset = 0,
): BoardExtensionVersionView[] {
  const safeLimit = Math.max(1, Math.min(201, Math.floor(limit)));
  const safeOffset = Math.max(0, Math.floor(offset));
  return store.all(
    `SELECT extension_id, version, content_hash, entry_command, file_count, total_bytes, summary, created_by, created_at
       FROM public_board_extension_versions
      WHERE extension_id=?
      ORDER BY version DESC
      LIMIT ? OFFSET ?`,
    extensionId,
    safeLimit,
    safeOffset,
  ).map(row => projectExtensionVersionRow(row, false));
}

export function getBoardExtensionVersion(
  store: Store,
  extensionId: string,
  version: number,
  includeFiles = true,
): BoardExtensionVersionView | null {
  if (!Number.isSafeInteger(version) || version < 1) return null;
  const sql = includeFiles
    ? 'SELECT * FROM public_board_extension_versions WHERE extension_id=? AND version=?'
    : 'SELECT extension_id, version, content_hash, entry_command, file_count, total_bytes, summary, created_by, created_at FROM public_board_extension_versions WHERE extension_id=? AND version=?';
  const row = store.get(sql, extensionId, version);
  return row ? projectExtensionVersionRow(row, includeFiles) : null;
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
  fields(draft, ['entry_command', 'files', 'runtime', 'render_mode']);
  const extRow = getBoardExtensionRow(store, repositoryId, slug);
  if (!extRow) return fail(404, 'board_extension_not_found');
  const ext = projectExtensionRow(extRow);
  const activeVersion = getBoardExtensionVersion(store, ext.id, ext.active_version, true);
  if (!activeVersion) return fail(500, 'board_extension_version_missing');

  const redactorValues = [
    ...new Set([...configuredRedactor(store).values, ...configuredRedactor(store, repositoryId).values]),
  ];
  const entryCommand = draft.entry_command !== undefined
    ? validateBoardExtensionEntryCommand(draft.entry_command, redactorValues, 'draft.entry_command')
    : activeVersion.entry_command;
  const files = draft.files !== undefined
    ? validateBoardExtensionFiles(draft.files, redactorValues, 'draft.files').files
    : (activeVersion.files ?? []);
  const runtime = draft.runtime !== undefined
    ? parseBoardExtensionRuntimeInput(draft.runtime, ext.runtime, { isSuperAdmin, field: 'draft.runtime' })
    : ext.runtime;
  assertBoardExtensionGithubReadSupported(store, repositoryId, runtime.github_read, 'draft.runtime.github_read');
  const renderMode = draft.render_mode !== undefined
    ? validateBoardExtensionRenderMode(draft.render_mode, 'draft.render_mode')
    : ext.render_mode;

  return {
    entry_command: entryCommand,
    files,
    runtime,
    render_mode: renderMode,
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
  const currentVersion = getBoardExtensionVersion(store, base.id, base.active_version, true);
  if (!currentVersion) return null;
  return {
    ...base,
    current_version: currentVersion,
    versions: listBoardExtensionVersions(store, base.id, 50),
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
    'render_mode',
    'triggers',
    'runtime',
    'entry_command',
    'files',
    'summary',
  ]);
  const slug = validateBoardExtensionSlug(input.slug, 'slug');
  const title = validateBoardExtensionTitle(input.title, 'title');
  const sortOrder = input.sort_order === undefined ? 100 : validateBoardExtensionSortOrder(input.sort_order, 'sort_order');
  const enabled = input.enabled === undefined ? true : (typeof input.enabled === 'boolean' ? input.enabled : fail(400, 'invalid_field', 'enabled'));
  const renderMode = input.render_mode === undefined ? 'declarative' : validateBoardExtensionRenderMode(input.render_mode, 'render_mode');
  if (renderMode === 'custom_app' && enabled && !independentBoardOrigin(store)) {
    return fail(409, 'board_origin_required_for_custom_app', 'render_mode');
  }
  const triggers = parseBoardExtensionTriggersInput(input.triggers, defaultBoardExtensionTriggers(), 'triggers');
  const runtime = parseBoardExtensionRuntimeInput(input.runtime, defaultBoardExtensionRuntime(), {
    isSuperAdmin: options.isSuperAdmin,
    field: 'runtime',
  });
  assertBoardExtensionGithubReadSupported(store, repositoryId, runtime.github_read, 'runtime.github_read');
  const redactorValues = collectRedactorValues(store, repositoryId);
  const entryCommand = validateBoardExtensionEntryCommand(input.entry_command, redactorValues, 'entry_command');
  const { files, totalBytes } = validateBoardExtensionFiles(input.files, redactorValues, 'files');
  const summary = validateBoardExtensionSummary(input.summary, 'summary');
  const contentHash = computeExtensionContentHash(entryCommand, files);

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
        (id, repository_id, slug, title, sort_order, enabled, render_mode, active_version, latest_version, revision,
         triggers_json, runtime_json, next_scheduled_at, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, 1, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      repositoryId,
      slug,
      title,
      sortOrder,
      enabled ? 1 : 0,
      renderMode,
      JSON.stringify(triggers),
      JSON.stringify(runtime),
      nextScheduledAt,
      actorId,
      actorId,
      nowIso,
      nowIso,
    );
    store.run(
      `INSERT INTO public_board_extension_versions
        (extension_id, version, content_hash, entry_command, files_json, file_count, total_bytes, summary, created_by, created_at)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      contentHash,
      entryCommand,
      JSON.stringify(files),
      files.length,
      totalBytes,
      summary,
      actorId,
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
): { detail: BoardExtensionDetailView; versionCreated: boolean; metadataChanged: boolean; renderModeChanged: boolean } {
  const input = object(rawInput);
  fields(input, [
    'expected_revision',
    'title',
    'sort_order',
    'enabled',
    'render_mode',
    'triggers',
    'runtime',
    'entry_command',
    'files',
    'summary',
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
    const renderMode = input.render_mode !== undefined ? validateBoardExtensionRenderMode(input.render_mode, 'render_mode') : current.render_mode;
    if (renderMode === 'custom_app' && enabled && !independentBoardOrigin(store)) {
      return fail(409, 'board_origin_required_for_custom_app', 'render_mode');
    }
    const triggers = parseBoardExtensionTriggersInput(input.triggers, current.triggers, 'triggers');
    const runtime = parseBoardExtensionRuntimeInput(input.runtime, current.runtime, {
      isSuperAdmin: options.isSuperAdmin,
      field: 'runtime',
    });
    assertBoardExtensionGithubReadSupported(store, repositoryId, runtime.github_read, 'runtime.github_read');

    const activeVersionRow = store.get(
      'SELECT * FROM public_board_extension_versions WHERE extension_id=? AND version=?',
      current.id,
      current.active_version,
    );
    if (!activeVersionRow) return fail(500, 'board_extension_version_missing');

    let nextActiveVersion = current.active_version;
    let nextLatestVersion = current.latest_version;
    let versionCreated = false;

    const nowMs = resolveBoardNow(store);
    const nowIso = new Date(nowMs).toISOString();
    const validatedSummary = input.summary !== undefined
      ? validateBoardExtensionSummary(input.summary, 'summary')
      : undefined;

    if (input.entry_command !== undefined || input.files !== undefined) {
      const nextCommand = input.entry_command !== undefined
        ? validateBoardExtensionEntryCommand(input.entry_command, redactorValues, 'entry_command')
        : String(activeVersionRow.entry_command);
      const validatedFiles = input.files !== undefined
        ? validateBoardExtensionFiles(input.files, redactorValues, 'files')
        : null;
      const nextFiles = validatedFiles
        ? validatedFiles.files
        : parseStoredExtensionFiles(activeVersionRow.files_json);
      const nextTotalBytes = validatedFiles
        ? validatedFiles.totalBytes
        : (Number(activeVersionRow.total_bytes ?? 0) > 0
            ? Number(activeVersionRow.total_bytes)
            : nextFiles.reduce((sum, f) => sum + decodeExtensionFileBytes(f).length, 0));
      const nextHash = computeExtensionContentHash(nextCommand, nextFiles);
      if (nextHash !== String(activeVersionRow.content_hash)) {
        nextLatestVersion = current.latest_version + 1;
        nextActiveVersion = nextLatestVersion;
        versionCreated = true;
        store.run(
          `INSERT INTO public_board_extension_versions
            (extension_id, version, content_hash, entry_command, files_json, file_count, total_bytes, summary, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          current.id,
          nextLatestVersion,
          nextHash,
          nextCommand,
          JSON.stringify(nextFiles),
          nextFiles.length,
          nextTotalBytes,
          validatedSummary ?? '',
          actorId,
          nowIso,
        );
      }
    }

    if (!versionCreated && validatedSummary !== undefined) {
      store.run(
        `UPDATE public_board_extension_versions
            SET summary=?
          WHERE extension_id=? AND version=?`,
        validatedSummary,
        current.id,
        current.active_version,
      );
    }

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
              render_mode=?,
              active_version=?,
              latest_version=?,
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
      renderMode,
      nextActiveVersion,
      nextLatestVersion,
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
    const renderModeChanged = renderMode !== current.render_mode;
    const metadataChanged =
      title !== current.title
      || sortOrder !== current.sort_order
      || enabled !== current.enabled
      || renderModeChanged
      || nextActiveVersion !== current.active_version;
    return {
      detail: getBoardExtensionDetail(store, repositoryId, current.slug)!,
      versionCreated,
      metadataChanged,
      renderModeChanged,
    };
  });
}

export function rollbackBoardExtension(
  store: Store,
  repositoryId: string,
  slug: string,
  rawInput: unknown,
  actorId: string,
): BoardExtensionDetailView {
  const input = object(rawInput);
  fields(input, ['expected_revision', 'version']);
  if (typeof input.expected_revision !== 'number' || !Number.isSafeInteger(input.expected_revision) || input.expected_revision < 1) {
    return fail(400, 'expected_revision_required', 'expected_revision');
  }
  if (typeof input.version !== 'number' || !Number.isSafeInteger(input.version) || input.version < 1) {
    return fail(400, 'invalid_board_extension_version', 'version');
  }
  const expectedRevision = input.expected_revision;
  const targetVersion = input.version;

  return store.transaction(() => {
    const existingRow = getBoardExtensionRow(store, repositoryId, slug);
    if (!existingRow) return fail(404, 'board_extension_not_found');
    const current = projectExtensionRow(existingRow);
    if (current.revision !== expectedRevision) {
      return fail(409, 'board_extension_revision_conflict', 'expected_revision', {
        current_revision: current.revision,
      });
    }
    const ver = store.get(
      'SELECT version FROM public_board_extension_versions WHERE extension_id=? AND version=?',
      current.id,
      targetVersion,
    );
    if (!ver) return fail(404, 'board_extension_version_not_found', 'version');

    const nowIso = new Date(resolveBoardNow(store)).toISOString();
    const updated = store.run(
      `UPDATE public_board_extensions
          SET active_version=?, revision=revision+1, updated_by=?, updated_at=?
        WHERE id=? AND revision=?`,
      targetVersion,
      actorId,
      nowIso,
      current.id,
      expectedRevision,
    );
    if (!updated.changes) {
      return fail(409, 'board_extension_revision_conflict', 'expected_revision');
    }
    store.audit(actorId, 'repository.board.extension_rolled_back', `${repositoryId}/${current.slug}@v${targetVersion}`, repositoryId);
    return getBoardExtensionDetail(store, repositoryId, current.slug)!;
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
    store.run('DELETE FROM public_board_extension_versions WHERE extension_id=?', id);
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
 * Custom static sub-apps are only advertised when an independent public-board origin is configured.
 */
export function buildManifestExtensions(
  store: Store,
  repositoryId: string,
  publishedSlugs: ReadonlySet<string>,
): BoardManifestExtensionEntry[] {
  const hasIndependentOrigin = Boolean(independentBoardOrigin(store));
  const out: BoardManifestExtensionEntry[] = [];
  for (const ext of listBoardExtensions(store, repositoryId)) {
    if (!ext.enabled) continue;
    if (ext.render_mode === 'custom_app' && !hasIndependentOrigin) continue;
    const isPublished = publishedSlugs.has(ext.slug);
    out.push({
      slug: ext.slug,
      title: ext.title,
      render_mode: ext.render_mode,
      sort_order: ext.sort_order,
      active_version: ext.active_version,
      published: isPublished,
      last_collected_at: ext.last_collected_at,
      last_status: ext.last_status,
      last_error: ext.last_error,
      data_path: ext.render_mode === 'declarative'
        ? `./data/ext/${ext.slug}/tab.json`
        : `./data/ext/${ext.slug}/`,
      app_path: ext.render_mode === 'custom_app'
        ? `./apps/${ext.slug}/index.html`
        : null,
    });
  }
  return out;
}
