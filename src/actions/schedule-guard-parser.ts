import { parse } from 'yaml';

export type CancelInProgressMode = 'false' | 'true' | 'expression' | 'unset';

export interface ParsedActionsCron {
  raw: string;
  minutes: number[];
  hours: number[];
  minuteSet: Set<number>;
  hourSet: Set<number>;
  domSet: Set<number>;
  monthSet: Set<number>;
  dowSet: Set<number>;
  domWild: boolean;
  dowWild: boolean;
}

export interface ParsedScheduledWorkflow {
  workflow_path: string;
  workflow_basename: string;
  workflow_name: string;
  crons: string[];
  invalid_crons: string[];
  has_workflow_dispatch: boolean;
  required_inputs_missing_default: string[];
  has_concurrency: boolean;
  concurrency_group: string | null;
  cancel_in_progress: CancelInProgressMode;
  has_schedule_guard: boolean;
  parse_error: string | null;
}

export interface WorkflowRecommendation {
  code:
    | 'missing_workflow_dispatch'
    | 'required_inputs_missing_default'
    | 'invalid_cron'
    | 'invalid_yaml'
    | 'concurrency_cancel_in_progress_true'
    | 'concurrency_missing'
    | 'schedule_guard_recommended';
  severity: 'warn' | 'info';
  message: string;
}

export interface WorkflowCycleWindow {
  cycleAtMs: number;
  nextCycleAtMs: number;
  cycleKey: string;
}

export interface DueWorkflowCycle extends WorkflowCycleWindow {
  subGrace: boolean;
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const MAX_SCAN_DAYS = 366 * 5;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Whether a repository-relative path is a top-level workflow file under `.github/workflows/`. */
export function isWorkflowFilePath(path: string): boolean {
  if (!path || path.length > 220 || /[\x00-\x1f\x7f\\]/.test(path) || path.includes('..')) return false;
  return /^\.github\/workflows\/[^/]+\.(?:ya?ml)$/i.test(path);
}

/** Normalizes a workflow filename or `.github/workflows/<name>.yml` path; returns null if invalid. */
export function normalizeGuardWorkflowPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim().replace(/^\/+/, '');
  if (!value) return null;
  if (!value.includes('/')) value = `.github/workflows/${value}`;
  if (!isWorkflowFilePath(value)) return null;
  return value;
}

export function workflowBasename(workflowPath: string): string {
  const clean = workflowPath.trim();
  const slash = clean.lastIndexOf('/');
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function parseTokenValue(raw: string, names?: Record<string, number>): number | null {
  const upper = raw.toUpperCase();
  if (names && Object.prototype.hasOwnProperty.call(names, upper)) return names[upper]!;
  if (!/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  return Number.isSafeInteger(num) ? num : null;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  options: { names?: Record<string, number>; mapSevenToZero?: boolean } = {},
): Set<number> | null {
  const values = new Set<number>();
  if (!raw) return null;
  for (const part of raw.split(',')) {
    if (!part) return null;
    const slashParts = part.split('/');
    if (slashParts.length > 2) return null;
    const rangeExpr = slashParts[0]!;
    const stepRaw = slashParts[1];
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) return null;
      step = Number(stepRaw);
      if (!Number.isSafeInteger(step) || step < 1 || step > max + 1) return null;
    }

    let start: number;
    let end: number;
    if (rangeExpr === '*') {
      start = min;
      end = options.mapSevenToZero ? 6 : max;
    } else if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-');
      if (bounds.length !== 2) return null;
      const a = parseTokenValue(bounds[0]!, options.names);
      let b = parseTokenValue(bounds[1]!, options.names);
      if (a === null || b === null) return null;
      // Allow named weekday ranges ending at SUN (e.g. FRI-SUN => 5-7 -> 5, 6, 0).
      if (options.mapSevenToZero && b === 0 && a > 0 && /^[A-Z]+$/i.test(bounds[1]!)) b = 7;
      start = a;
      end = b;
    } else {
      const single = parseTokenValue(rangeExpr, options.names);
      if (single === null) return null;
      start = single;
      end = stepRaw !== undefined ? (options.mapSevenToZero ? 6 : max) : single;
    }

    if (start < min || end > max || start > end) return null;
    for (let v = start; v <= end; v += step) {
      values.add(options.mapSevenToZero && v === 7 ? 0 : v);
    }
  }
  return values.size > 0 ? values : null;
}

/**
 * Parses a GitHub Actions 5-field UTC POSIX cron expression (`min hour dom month dow`).
 * Supports numeric fields, `*`, steps, ranges, lists, `7` as Sunday, and `JAN-DEC` / `SUN-SAT` names.
 * Returns null for invalid expressions instead of throwing.
 */
export function parseActionsCron(raw: string): ParsedActionsCron | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return null;
  const minuteSet = parseCronField(parts[0]!, 0, 59);
  const hourSet = parseCronField(parts[1]!, 0, 23);
  const domSet = parseCronField(parts[2]!, 1, 31);
  const monthSet = parseCronField(parts[3]!, 1, 12, { names: MONTH_NAMES });
  const dowSet = parseCronField(parts[4]!, 0, 7, { names: DOW_NAMES, mapSevenToZero: true });
  if (!minuteSet || !hourSet || !domSet || !monthSet || !dowSet) return null;
  return {
    raw: trimmed,
    minutes: [...minuteSet].sort((a, b) => a - b),
    hours: [...hourSet].sort((a, b) => a - b),
    minuteSet,
    hourSet,
    domSet,
    monthSet,
    dowSet,
    domWild: parts[2] === '*',
    dowWild: parts[4] === '*',
  };
}

function dayMatches(cron: ParsedActionsCron, date: Date): boolean {
  const month = date.getUTCMonth() + 1;
  if (!cron.monthSet.has(month)) return false;
  const dom = cron.domSet.has(date.getUTCDate());
  const dow = cron.dowSet.has(date.getUTCDay());
  return cron.domWild ? dow : cron.dowWild ? dom : dom || dow;
}

/** Earliest UTC cron fire timestamp strictly greater than `afterMs`. */
export function nextActionsCronTick(cron: ParsedActionsCron, afterMs: number): number | null {
  if (!Number.isFinite(afterMs)) return null;
  const earliestMs = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const startDate = new Date(earliestMs);
  const firstDayMs = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate());
  for (let offset = 0; offset < MAX_SCAN_DAYS; offset++) {
    const dayMs = firstDayMs + offset * DAY_MS;
    const date = new Date(dayMs);
    if (!dayMatches(cron, date)) continue;
    for (const hour of cron.hours) {
      for (const minute of cron.minutes) {
        const at = dayMs + (hour * 60 + minute) * MINUTE_MS;
        if (at >= earliestMs) return at;
      }
    }
  }
  return null;
}

/** Most recent UTC cron fire timestamp less than or equal to `atOrBeforeMs`. */
export function previousActionsCronTick(cron: ParsedActionsCron, atOrBeforeMs: number): number | null {
  if (!Number.isFinite(atOrBeforeMs)) return null;
  const latestMs = Math.floor(atOrBeforeMs / MINUTE_MS) * MINUTE_MS;
  const startDate = new Date(latestMs);
  const firstDayMs = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate());
  for (let offset = 0; offset < MAX_SCAN_DAYS; offset++) {
    const dayMs = firstDayMs - offset * DAY_MS;
    const date = new Date(dayMs);
    if (!dayMatches(cron, date)) continue;
    for (let hi = cron.hours.length - 1; hi >= 0; hi--) {
      const hour = cron.hours[hi]!;
      for (let mi = cron.minutes.length - 1; mi >= 0; mi--) {
        const minute = cron.minutes[mi]!;
        const at = dayMs + (hour * 60 + minute) * MINUTE_MS;
        if (at <= latestMs) return at;
      }
    }
  }
  return null;
}

/** Computes the next upcoming UTC cron tick across all valid crons of a workflow. */
export function nextWorkflowCycleAt(crons: readonly string[], afterMs: number): number | null {
  let best: number | null = null;
  for (const expr of crons) {
    const parsed = parseActionsCron(expr);
    if (!parsed) continue;
    const next = nextActionsCronTick(parsed, afterMs);
    if (next !== null && (best === null || next < best)) best = next;
  }
  return best;
}

/**
 * Resolves the active logical cron cycle `[cycleAtMs, nextCycleAtMs)` containing `atMs`
 * across all `on.schedule` cron entries of a workflow.
 */
export function resolveWorkflowCycle(crons: readonly string[], atMs: number): WorkflowCycleWindow | null {
  const parsed = crons.map(parseActionsCron).filter((c): c is ParsedActionsCron => c !== null);
  if (!parsed.length) return null;
  let cycleAtMs: number | null = null;
  for (const cron of parsed) {
    const prev = previousActionsCronTick(cron, atMs);
    if (prev !== null && (cycleAtMs === null || prev > cycleAtMs)) cycleAtMs = prev;
  }
  if (cycleAtMs === null) return null;
  let nextCycleAtMs: number | null = null;
  for (const cron of parsed) {
    const next = nextActionsCronTick(cron, cycleAtMs);
    if (next !== null && (nextCycleAtMs === null || next < nextCycleAtMs)) nextCycleAtMs = next;
  }
  if (nextCycleAtMs === null) return null;
  return {
    cycleAtMs,
    nextCycleAtMs,
    cycleKey: new Date(cycleAtMs).toISOString(),
  };
}

/**
 * Resolves the due missed-schedule cycle (if any) at `nowMs` given `graceMs`, `baselineMs`,
 * and an optional `maxStaleLagMs` backfill guard.
 *
 * - Normal crons (`period >= graceMs`): only evaluates the active cycle `[latestCycle, nextCycle)`
 *   once `nowMs >= latestCycle + graceMs`.
 * - High-frequency crons (`period < graceMs`, e.g. every 5m with 15m grace): evaluates the most
 *   recent cycle whose grace deadline has passed (`cutoff = nowMs - graceMs`) so a continuous
 *   GitHub outage longer than `graceMs` still triggers a single catch-up dispatch.
 */
export function resolveDueWorkflowCycle(
  crons: readonly string[],
  nowMs: number,
  graceMs: number,
  baselineMs: number,
  maxStaleLagMs?: number,
): DueWorkflowCycle | null {
  const latest = resolveWorkflowCycle(crons, nowMs);
  if (!latest) return null;
  const periodMs = latest.nextCycleAtMs - latest.cycleAtMs;
  if (periodMs >= graceMs) {
    if (nowMs < latest.cycleAtMs + graceMs) return null;
    if (latest.cycleAtMs < baselineMs) return null;
    if (maxStaleLagMs !== undefined && nowMs - latest.cycleAtMs > maxStaleLagMs) return null;
    return { ...latest, subGrace: false };
  }
  const due = resolveWorkflowCycle(crons, nowMs - graceMs);
  if (!due) return null;
  if (due.cycleAtMs < baselineMs) return null;
  if (maxStaleLagMs !== undefined && nowMs - due.cycleAtMs > maxStaleLagMs) return null;
  return { ...due, subGrace: true };
}

function hasValidInputDefault(inputDef: unknown): boolean {
  if (!inputDef || typeof inputDef !== 'object' || Array.isArray(inputDef)) return false;
  const obj = inputDef as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(obj, 'default')) return false;
  const val = obj.default;
  if (val === undefined || val === null) return false;
  if (typeof val === 'boolean' || typeof val === 'number') return true;
  return String(val).trim() !== '';
}

function isInputRequired(inputDef: unknown): boolean {
  if (!inputDef || typeof inputDef !== 'object' || Array.isArray(inputDef)) return false;
  const req = (inputDef as Record<string, unknown>).required;
  return req === true || (typeof req === 'string' && req.trim().toLowerCase() === 'true');
}

function parseConcurrency(doc: Record<string, unknown>): {
  has_concurrency: boolean;
  concurrency_group: string | null;
  cancel_in_progress: CancelInProgressMode;
} {
  if (!Object.prototype.hasOwnProperty.call(doc, 'concurrency') || doc.concurrency == null) {
    return { has_concurrency: false, concurrency_group: null, cancel_in_progress: 'unset' };
  }
  if (typeof doc.concurrency === 'string') {
    const group = doc.concurrency.trim();
    return {
      has_concurrency: group.length > 0,
      concurrency_group: group || null,
      cancel_in_progress: group.length > 0 ? 'false' : 'unset',
    };
  }
  if (typeof doc.concurrency === 'object' && !Array.isArray(doc.concurrency)) {
    const obj = doc.concurrency as Record<string, unknown>;
    const group = typeof obj.group === 'string' ? obj.group.trim() : '';
    const hasCip = Object.prototype.hasOwnProperty.call(obj, 'cancel-in-progress');
    const rawCip = obj['cancel-in-progress'];
    let mode: CancelInProgressMode = 'unset';
    if (hasCip) {
      if (rawCip === false || (typeof rawCip === 'string' && rawCip.trim().toLowerCase() === 'false')) {
        mode = 'false';
      } else if (rawCip === true || (typeof rawCip === 'string' && rawCip.trim().toLowerCase() === 'true')) {
        mode = 'true';
      } else if (typeof rawCip === 'string' && rawCip.includes('${{')) {
        mode = 'expression';
      } else if (rawCip !== undefined && rawCip !== null) {
        mode = 'expression';
      }
    } else if (group) {
      // GitHub Actions defaults cancel-in-progress to false when concurrency.group is configured without it.
      mode = 'false';
    }
    return {
      has_concurrency: group.length > 0,
      concurrency_group: group || null,
      cancel_in_progress: mode,
    };
  }
  return { has_concurrency: false, concurrency_group: null, cancel_in_progress: 'unset' };
}

function detectScheduleGuard(rawYaml: string): boolean {
  return /github\.event_name\b[^\n]{0,120}\bschedule\b|\bschedule\b[^\n]{0,120}github\.event_name\b/i.test(rawYaml);
}

/**
 * Parses a `.github/workflows/*.yml` file from the trusted default branch.
 * Returns null if the workflow does not declare `on.schedule`.
 */
export function parseScheduledWorkflowYaml(workflowPath: string, rawYaml: string): ParsedScheduledWorkflow | null {
  const normalizedPath = normalizeGuardWorkflowPath(workflowPath);
  if (!normalizedPath) return null;
  const basename = workflowBasename(normalizedPath);

  let doc: unknown;
  try {
    doc = parse(rawYaml);
  } catch (error) {
    // Only surface YAML parse errors for files that appear to declare a schedule trigger.
    if (/^\s*schedule\s*:/m.test(rawYaml)) {
      return {
        workflow_path: normalizedPath,
        workflow_basename: basename,
        workflow_name: basename,
        crons: [],
        invalid_crons: [],
        has_workflow_dispatch: false,
        required_inputs_missing_default: [],
        has_concurrency: false,
        concurrency_group: null,
        cancel_in_progress: 'unset',
        has_schedule_guard: false,
        parse_error: String((error as Error)?.message || 'YAML parse failed').slice(0, 240),
      };
    }
    return null;
  }

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const root = doc as Record<string, unknown>;
  const onNode = Object.prototype.hasOwnProperty.call(root, 'on')
    ? root.on
    : Object.prototype.hasOwnProperty.call(root, 'true')
      ? root.true
      : undefined;
  if (!onNode || typeof onNode !== 'object' || Array.isArray(onNode)) return null;
  const onObj = onNode as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(onObj, 'schedule')) return null;

  const scheduleRaw = onObj.schedule;
  const crons: string[] = [];
  const seenCrons = new Set<string>();
  const invalidCrons: string[] = [];
  if (Array.isArray(scheduleRaw)) {
    for (const item of scheduleRaw) {
      const expr = typeof item === 'string'
        ? item.trim()
        : item && typeof item === 'object' && !Array.isArray(item) && typeof (item as Record<string, unknown>).cron === 'string'
          ? String((item as Record<string, unknown>).cron).trim()
          : '';
      if (!expr) {
        invalidCrons.push('(empty)');
        continue;
      }
      if (parseActionsCron(expr)) {
        if (!seenCrons.has(expr)) {
          seenCrons.add(expr);
          crons.push(expr);
        }
      } else {
        invalidCrons.push(expr);
      }
    }
  } else if (scheduleRaw != null) {
    invalidCrons.push(String(scheduleRaw).slice(0, 120));
  }

  // Only workflows with at least one schedule entry (valid or invalid) are returned.
  if (!crons.length && !invalidCrons.length) return null;

  const hasWorkflowDispatch = Object.prototype.hasOwnProperty.call(onObj, 'workflow_dispatch');
  const requiredMissingDefault: string[] = [];
  if (hasWorkflowDispatch) {
    const wdNode = onObj.workflow_dispatch;
    if (wdNode && typeof wdNode === 'object' && !Array.isArray(wdNode)) {
      const inputsNode = (wdNode as Record<string, unknown>).inputs;
      if (inputsNode && typeof inputsNode === 'object' && !Array.isArray(inputsNode)) {
        for (const [inputName, inputDef] of Object.entries(inputsNode as Record<string, unknown>)) {
          if (isInputRequired(inputDef) && !hasValidInputDefault(inputDef)) {
            requiredMissingDefault.push(inputName);
          }
        }
      }
    }
  }
  requiredMissingDefault.sort((a, b) => a.localeCompare(b, 'en'));

  const concurrency = parseConcurrency(root);
  const name = typeof root.name === 'string' && root.name.trim() ? root.name.trim().slice(0, 160) : basename;

  return {
    workflow_path: normalizedPath,
    workflow_basename: basename,
    workflow_name: name,
    crons,
    invalid_crons: invalidCrons,
    has_workflow_dispatch: hasWorkflowDispatch,
    required_inputs_missing_default: requiredMissingDefault,
    has_concurrency: concurrency.has_concurrency,
    concurrency_group: concurrency.concurrency_group,
    cancel_in_progress: concurrency.cancel_in_progress,
    has_schedule_guard: detectScheduleGuard(rawYaml),
    parse_error: null,
  };
}

/** Builds repository-side configuration recommendations for a discovered scheduled workflow. */
export function buildWorkflowRecommendations(wf: Pick<
  ParsedScheduledWorkflow,
  'parse_error' | 'crons' | 'invalid_crons' | 'has_workflow_dispatch' | 'required_inputs_missing_default' | 'has_concurrency' | 'cancel_in_progress' | 'has_schedule_guard'
>): WorkflowRecommendation[] {
  const out: WorkflowRecommendation[] = [];
  if (wf.parse_error) {
    out.push({
      code: 'invalid_yaml',
      severity: 'warn',
      message: `工作流 YAML 解析失败：${wf.parse_error}。修复语法后将在下次扫描自动纳管。`,
    });
    return out;
  }
  if (!wf.crons.length && wf.invalid_crons.length) {
    out.push({
      code: 'invalid_cron',
      severity: 'warn',
      message: `未能解析有效的 5 段 UTC Cron（无效项：${wf.invalid_crons.join(', ')}）。`,
    });
  }
  if (!wf.has_workflow_dispatch) {
    out.push({
      code: 'missing_workflow_dispatch',
      severity: 'warn',
      message: '未声明 on.workflow_dispatch，控制面无法在延迟时自动补触发；建议在 workflow 的 on: 下补充 workflow_dispatch:。',
    });
  } else if (wf.required_inputs_missing_default.length) {
    out.push({
      code: 'required_inputs_missing_default',
      severity: 'warn',
      message: `workflow_dispatch.inputs 存在无默认值的必填项（${wf.required_inputs_missing_default.join('、')}），已自动跳过以避免 HTTP 422；补充默认值或改为非必填后将自动纳管。`,
    });
  }
  if (wf.cancel_in_progress === 'true' || wf.cancel_in_progress === 'expression') {
    out.push({
      code: 'concurrency_cancel_in_progress_true',
      severity: 'warn',
      message: '检测到 concurrency.cancel-in-progress 为 true 或表达式：迟到的 schedule 运行入队时可能抢占取消 LaunchPad 补触发的运行。控制面安全取消机制会放行迟到 run 防双杀，但仍建议改为 cancel-in-progress: false 避免前一次运行白跑。',
    });
  } else if (!wf.has_concurrency) {
    out.push({
      code: 'concurrency_missing',
      severity: 'info',
      message: '建议补充顶层 concurrency（并设 cancel-in-progress: false），避免迟到 schedule 与补触发运行并发冲突或抢占。',
    });
  }
  if (!wf.has_schedule_guard && wf.has_workflow_dispatch && !wf.required_inputs_missing_default.length) {
    out.push({
      code: 'schedule_guard_recommended',
      severity: 'info',
      message: '可选增强：在首步增加轻量 guard job（当 event_name == schedule 且本周期已有成功的 workflow_dispatch 时跳过后续 job），与控制面安全取消形成仓库侧 + 控制面双层防重复。',
    });
  }
  return out;
}
