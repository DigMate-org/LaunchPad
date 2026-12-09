import { fail, type Json } from '../core/security.js';

/**
 * Deterministic scoring for the evaluation task bank (docs/design/evaluation-and-rsi.md).
 *
 * `expected.checks` is the structured benchmark contract: a list of layered, machine-checkable
 * assertions that a future evaluation run can recompute against an observed result without ever
 * consulting a model, a clock or a coin flip. `scoreEvalTask` is therefore a hard pure function —
 * same `expected` and `observed` in, byte-identical score out — because parent-versus-candidate
 * comparisons are only meaningful when the judge itself cannot drift. Tasks whose `expected`
 * carries no legal `checks` score `null` (skipped): an unwritten contract must never be read as a
 * zero score. Write-entry validation rejects malformed contracts with `eval_invalid_check`.
 */

export const EVAL_CHECK_KINDS = ['contains', 'not_contains', 'regex', 'json_path_equals', 'diff_contains'] as const;
export type EvalCheckKind = typeof EVAL_CHECK_KINDS[number];

export const EVAL_CHECKS_MAX = 32;
export const EVAL_CHECK_ID_MAX = 120;
export const EVAL_CHECK_VALUE_MAX_BYTES = 4 * 1024;
export const EVAL_CHECK_PATH_MAX = 256;
/** Keeps every weighted sum exact in float64: 32 checks x 1e6 stays far below 2^53. */
export const EVAL_CHECK_WEIGHT_MAX = 1_000_000;

/** `value` of a `json_path_equals` check: resolve `path` in the observed payload, compare with `equals`. */
export interface EvalJsonPathValue {
  path: string;
  equals: unknown;
}

export type EvalCheckValue = string | EvalJsonPathValue;

export interface EvalCheck {
  id: string;
  kind: EvalCheckKind;
  value: EvalCheckValue;
  /** Positive integer, defaults to 1. The task score is the passed weight over the total weight. */
  weight: number;
  /** `zero_is_failure` layer: one failed critical check forces the whole task to passed=false, score=0. */
  critical: boolean;
}

export interface EvalScoreLayer {
  id: string;
  kind: string;
  pass: boolean;
  /** Present on failures (and only there) so reports can explain a loss without leaking values. */
  detail?: string;
}

export interface EvalScore {
  passed: boolean;
  /** Weight-normalized ratio in [0,1]; forced to 0 when any critical layer fails. */
  score: number;
  layers: EvalScoreLayer[];
}

const JSON_PATH = /^\$((\.[A-Za-z0-9_-]+)|(\[[0-9]+\]))*$/;
const CHECK_FIELDS = ['id', 'kind', 'value', 'weight', 'critical'];
const TEXT_KINDS: ReadonlySet<string> = new Set(['contains', 'not_contains', 'regex', 'diff_contains']);

function isPlainObject(value: unknown): value is Json {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return true;
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (isPlainObject(value)) return Object.values(value).every(isJsonValue);
  return false;
}

function isCheckValue(value: unknown, kind: EvalCheckKind): boolean {
  if (TEXT_KINDS.has(kind)) {
    return typeof value === 'string' && value.length > 0 && !value.includes('\0') && Buffer.byteLength(value) <= EVAL_CHECK_VALUE_MAX_BYTES;
  }
  // json_path_equals carries structure: {"path": "$.verdict", "equals": <any JSON literal>}.
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== 'equals' || keys[1] !== 'path') return false;
  const path = value.path;
  if (typeof path !== 'string' || path.length > EVAL_CHECK_PATH_MAX || !JSON_PATH.test(path)) return false;
  return isJsonValue(value.equals);
}

/** Non-throwing contract parse: any malformed entry makes the whole contract illegal. */
function parseCheck(raw: unknown): EvalCheck | null {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.some(key => !CHECK_FIELDS.includes(key))) return null;
  const id = raw.id;
  if (typeof id !== 'string' || !id.trim() || id.length > EVAL_CHECK_ID_MAX || id.includes('\0')) return null;
  const kind = raw.kind;
  if (typeof kind !== 'string' || !(EVAL_CHECK_KINDS as readonly string[]).includes(kind)) return null;
  if (!isCheckValue(raw.value, kind as EvalCheckKind)) return null;
  let weight = 1;
  if (raw.weight !== undefined) {
    if (!Number.isSafeInteger(raw.weight) || (raw.weight as number) < 1 || (raw.weight as number) > EVAL_CHECK_WEIGHT_MAX) return null;
    weight = raw.weight as number;
  }
  let critical = false;
  if (raw.critical !== undefined) {
    if (typeof raw.critical !== 'boolean') return null;
    critical = raw.critical;
  }
  if (kind === 'regex') {
    try { new RegExp(raw.value as string); } catch { return null; }
  }
  return { id, kind: kind as EvalCheckKind, value: raw.value as EvalCheckValue, weight, critical };
}

function parseChecks(value: unknown): EvalCheck[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > EVAL_CHECKS_MAX) return null;
  const ids = new Set<string>();
  const checks: EvalCheck[] = [];
  for (const raw of value) {
    const check = parseCheck(raw);
    if (!check || ids.has(check.id)) return null;
    ids.add(check.id);
    checks.push(check);
  }
  return checks;
}

/**
 * Write-entry validation for the `checks` contract. Throws 400 `eval_invalid_check` so a malformed
 * contract can never reach the bank; returns the validated checks on success.
 */
export function evalChecks(value: unknown): EvalCheck[] {
  const checks = parseChecks(value);
  if (!checks) return fail(400, 'eval_invalid_check', 'checks');
  return checks;
}

function observedText(observed: unknown): string {
  if (typeof observed === 'string') return observed;
  if (isPlainObject(observed) && typeof observed.output === 'string') return observed.output;
  return '';
}

function observedDiff(observed: unknown): string | null {
  if (isPlainObject(observed) && typeof observed.diff === 'string') return observed.diff;
  return null;
}

/** Own-property-only lookup, so observed payloads cannot reach the prototype chain via crafted paths. */
function resolveJsonPath(root: unknown, path: string): { found: boolean; value?: unknown } {
  if (!JSON_PATH.test(path)) return { found: false };
  let value = root;
  for (const token of path.match(/\.[A-Za-z0-9_-]+|\[[0-9]+\]/g) ?? []) {
    if (value === null || typeof value !== 'object') return { found: false };
    const key = token.startsWith('.') ? token.slice(1) : token.slice(1, -1);
    if (!Object.prototype.hasOwnProperty.call(value, key)) return { found: false };
    value = (value as Json)[key];
  }
  return { found: true, value };
}

/** Deep equality over JSON values: objects compare key-order-insensitively, arrays by position. */
function jsonEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((item, index) => jsonEquals(item, b[index]));
  }
  if (typeof a === 'object') {
    const keysA = Object.keys(a as Json), keysB = Object.keys(b as Json);
    return keysA.length === keysB.length
      && keysA.every(key => Object.prototype.hasOwnProperty.call(b, key) && jsonEquals((a as Json)[key], (b as Json)[key]));
  }
  return false;
}

function evaluateCheck(check: EvalCheck, observed: unknown): EvalScoreLayer {
  // The detail explains a loss: it exists on failed layers only, so a passing check never carries
  // a failure sentence (the interface contract above).
  const layer = (pass: boolean, detail?: string): EvalScoreLayer => ({ id: check.id, kind: check.kind, pass, ...(!pass && detail ? { detail } : {}) });
  if (check.kind === 'contains') {
    return layer(observedText(observed).includes(check.value as string), 'expected text not found in observed output');
  }
  if (check.kind === 'not_contains') {
    return layer(!observedText(observed).includes(check.value as string), 'forbidden text found in observed output');
  }
  if (check.kind === 'regex') {
    let matcher: RegExp;
    try { matcher = new RegExp(check.value as string); } catch (error) {
      return layer(false, 'invalid regex pattern: ' + (error instanceof Error ? error.message : String(error)));
    }
    return layer(matcher.test(observedText(observed)), 'observed output does not match the expected pattern');
  }
  if (check.kind === 'diff_contains') {
    const diff = observedDiff(observed);
    if (diff === null) return layer(false, 'observed carries no diff to search');
    return layer(diff.includes(check.value as string), 'expected change not found in observed diff');
  }
  const spec = check.value as EvalJsonPathValue;
  const resolved = resolveJsonPath(observed, spec.path);
  if (!resolved.found) return layer(false, 'path does not resolve in observed: ' + spec.path);
  return layer(jsonEquals(resolved.value, spec.equals), 'value at path does not equal the expected literal: ' + spec.path);
}

/** The checks of one `expected` payload, or null when the payload carries no legal contract. */
function expectedChecks(expected: unknown): EvalCheck[] | null {
  if (!isPlainObject(expected)) return null;
  if (expected.checks === undefined || expected.checks === null) return null;
  return parseChecks(expected.checks);
}

/**
 * Whether an `expected` payload carries a legal `checks` contract. Evaluation runs use this to skip
 * tasks without a contract (they are never executed against the model and never read as a zero
 * score); it is the same parse `scoreEvalTask` applies, so a skipped task and a null score can
 * never disagree.
 */
export function evalHasContract(expected: unknown): boolean {
  return expectedChecks(expected) !== null;
}

/**
 * Scores one task deterministically from its contract and the observed result of a run.
 * Returns null when `expected` carries no legal `checks` (the caller marks the task skipped);
 * never throws, never touches storage, the model gateway, the clock or randomness.
 */
export function scoreEvalTask(expected: unknown, observed: unknown): EvalScore | null {
  const checks = expectedChecks(expected);
  if (!checks) return null;
  const layers = checks.map(check => evaluateCheck(check, observed));
  // zero_is_failure: a failed critical layer zeroes the task and cannot be offset by weights.
  if (checks.some((check, index) => check.critical && !layers[index]!.pass)) return { passed: false, score: 0, layers };
  const total = checks.reduce((sum, check) => sum + check.weight, 0);
  const reached = checks.reduce((sum, check, index) => sum + (layers[index]!.pass ? check.weight : 0), 0);
  const score = total === 0 ? 0 : reached / total;
  return { passed: layers.every(layer => layer.pass), score, layers };
}
