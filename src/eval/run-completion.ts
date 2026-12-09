import { resolveModelWireUrl } from '../models/endpoints.js';
import type { ModelAuthHeader, ModelInterfaceType } from '../models/catalog.js';
import type { Pricing } from '../metrics/accounting.js';
import type { Json } from '../core/security.js';

/**
 * One model completion for an evaluation run, plus the pure math around it (docs/design/evaluation-and-rsi.md).
 *
 * The runner deliberately takes the minimal execution path: a single, non-streaming completion call
 * straight to the configured model endpoint — not a full agent/harness session. A session would need
 * a project computer, a workspace and the shared gateway, and would meter its calls into the
 * production `model_requests` ledger along the way; the benchmark needs exactly one observable
 * artifact per task, which a single completion already produces. The eval usage ledger
 * (`eval_run_usage`) therefore stays fully independent of the production accounting paths.
 *
 * Request and response shapes mirror the per-protocol probe in src/app/model-probe.ts, which is
 * battle-tested against all three interface types; no cross-protocol conversion is attempted, and
 * a model's protocol mismatch is its administrator's configuration error, surfaced as a failed task.
 */

export const EVAL_MODEL_TIMEOUT_MS = 120_000;
export const EVAL_MAX_OUTPUT_TOKENS = 32_768;
export const EVAL_MODEL_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

export interface EvalUsage {
  input_tokens: number | null;
  output_tokens: number | null;
  cached_input_tokens: number | null;
}

export type EvalCompletionOutcome =
  | { ok: true; text: string; usage: EvalUsage; http_status: number; duration_ms: number }
  | { ok: false; state: 'failed' | 'timeout' | 'cancelled'; http_status: number | null; error: string };

export interface EvalWireModel {
  url: string;
  key: string;
  model: string;
  /** The resolved interface of the model row (openModel); when absent, the platform defaults apply. */
  protocol?: { interface_type?: ModelInterfaceType; auth_header?: ModelAuthHeader };
}

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * Normalizes provider usage across the three supported protocols (Chat Completions, Responses,
 * Anthropic Messages). Cached input is clamped to the input total; unknown usage stays null and is
 * never recorded as a known zero.
 */
export function evalUsageFrom(value: unknown): EvalUsage {
  if (!value || typeof value !== 'object') return { input_tokens: null, output_tokens: null, cached_input_tokens: null };
  const usage = value as Record<string, unknown>;
  const input = count(usage.input_tokens ?? usage.prompt_tokens);
  const output = count(usage.output_tokens ?? usage.completion_tokens);
  const cachedRaw = count(usage.cache_read_input_tokens
    ?? (usage.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens
    ?? (usage.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens);
  return { input_tokens: input, output_tokens: output, cached_input_tokens: cachedRaw !== null && input !== null && cachedRaw <= input ? cachedRaw : null };
}

/**
 * Same cost formula as the production ledger (finishModelRequest), applied to the eval ledger's own
 * rows. Unknown usage or a missing cached rate never invents a cost.
 */
export function evalCost(pricing: Pricing | null, usage: EvalUsage): number | null {
  if (!pricing || usage.input_tokens === null || usage.output_tokens === null) return null;
  const cached = usage.cached_input_tokens;
  if (cached === null && pricing.input_per_million !== pricing.cache_per_million) return null;
  return ((usage.input_tokens - (cached ?? 0)) * pricing.input_per_million
    + (cached ?? 0) * pricing.cache_per_million
    + usage.output_tokens * pricing.output_per_million) / 1_000_000;
}

/**
 * The text surface of one completion, per protocol. Returns null when the response shape does not
 * carry any recognizable content, so a silently misunderstood provider is a failed task instead of
 * a bogus empty observed payload.
 */
function completionText(interfaceType: ModelInterfaceType, json: Record<string, any>): string | null {
  if (interfaceType === 'anthropic-messages') {
    if (!Array.isArray(json.content)) return null;
    return json.content.map((part: any) => part?.type === 'text' && typeof part.text === 'string' ? part.text : '').join('');
  }
  if (interfaceType === 'openai-responses') {
    if (!Array.isArray(json.output) && typeof json.output_text !== 'string') return null;
    return typeof json.output_text === 'string' ? json.output_text
      : (json.output as any[]).flatMap(item => Array.isArray(item?.content) ? item.content : [])
        .map(part => typeof part?.text === 'string' ? part.text : '').join('');
  }
  const choice = json.choices?.[0];
  if (!choice) return null;
  const content = choice.message?.content;
  return typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('')
    : '';
}

/** Reads at most `limit` bytes, so an endless or huge body is reported rather than buffered. */
async function readBody(response: Response, limit: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The upstream's own short explanation, taken only from the usual JSON error fields, with the model
 * key scrubbed out. Any other body is never echoed, so the ledger cannot become a readback channel.
 */
function upstreamError(raw: string, key: string): string {
  let message: string | null = null;
  try {
    const value = JSON.parse(raw), error = value?.error;
    const found = [error?.message, error, value?.message, value?.detail, value?.msg].find(item => typeof item === 'string' && item.trim());
    if (found) message = String(found).split(key).join('[REDACTED]').replace(/\s+/g, ' ').trim().slice(0, 300);
  } catch { /* a non-JSON error body carries nothing echoable */ }
  return message ? 'eval_model_http_error: ' + message : 'eval_model_http_error';
}

function authHeaders(model: EvalWireModel, interfaceType: ModelInterfaceType): Record<string, string> {
  const headers: Record<string, string> = (model.protocol?.auth_header ?? (interfaceType === 'anthropic-messages' ? 'x-api-key' : 'bearer')) === 'x-api-key'
    ? { 'x-api-key': model.key }
    : { Authorization: 'Bearer ' + model.key };
  if (interfaceType === 'anthropic-messages') headers['anthropic-version'] = '2023-06-01';
  return headers;
}

function requestBody(model: EvalWireModel, interfaceType: ModelInterfaceType, prompt: string): Record<string, unknown> {
  if (interfaceType === 'anthropic-messages') {
    return { model: model.model, messages: [{ role: 'user', content: prompt }], max_tokens: EVAL_MAX_OUTPUT_TOKENS, stream: false };
  }
  if (interfaceType === 'openai-responses') {
    return {
      model: model.model,
      input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }],
      max_output_tokens: EVAL_MAX_OUTPUT_TOKENS,
      stream: false,
    };
  }
  return { model: model.model, messages: [{ role: 'user', content: prompt }], max_completion_tokens: EVAL_MAX_OUTPUT_TOKENS, stream: false };
}

/**
 * One completion call. Transport and protocol failures come back as a structured outcome instead of
 * an exception, so the caller can meter the attempt and mark its task failed without try/catch.
 * `signal` is the run's cancel signal; the call also enforces its own per-request timeout.
 */
export async function evalModelCompletion(
  model: EvalWireModel,
  prompt: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<EvalCompletionOutcome> {
  const started = Date.now();
  const interfaceType = model.protocol?.interface_type ?? 'openai-chat-completions';
  const url = resolveModelWireUrl(model.url, interfaceType);
  const timeout = AbortSignal.timeout(EVAL_MODEL_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'manual',
      signal: combined,
      headers: { ...authHeaders(model, interfaceType), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(requestBody(model, interfaceType, prompt)),
    });
  } catch (error) {
    if (signal?.aborted) return { ok: false, state: 'cancelled', http_status: null, error: 'eval_run_cancelled' };
    if ((error as Error)?.name === 'TimeoutError') return { ok: false, state: 'timeout', http_status: null, error: 'eval_model_timeout' };
    return { ok: false, state: 'failed', http_status: null, error: 'eval_model_unreachable' };
  }
  let raw: string | null;
  try { raw = await readBody(response, EVAL_MODEL_RESPONSE_MAX_BYTES); } catch (error) {
    if (signal?.aborted) return { ok: false, state: 'cancelled', http_status: null, error: 'eval_run_cancelled' };
    if ((error as Error)?.name === 'TimeoutError') return { ok: false, state: 'timeout', http_status: response.status, error: 'eval_model_timeout' };
    return { ok: false, state: 'failed', http_status: response.status, error: 'eval_model_unreachable' };
  }
  if (raw === null) return { ok: false, state: 'failed', http_status: response.status, error: 'eval_model_response_too_large' };
  if (!response.ok) return { ok: false, state: 'failed', http_status: response.status, error: upstreamError(raw, model.key) };
  let json: Record<string, any>;
  try { json = JSON.parse(raw); } catch {
    return { ok: false, state: 'failed', http_status: response.status, error: 'eval_model_response_invalid' };
  }
  const text = completionText(interfaceType, json);
  if (text === null) return { ok: false, state: 'failed', http_status: response.status, error: 'eval_model_response_invalid' };
  return {
    ok: true,
    text,
    usage: evalUsageFrom(json.usage),
    http_status: response.status,
    duration_ms: Date.now() - started,
  };
}

/**
 * The prompt sent for one task: the bank's prompt verbatim, plus the task's `context` as a trailing
 * block when it carries keys. The runner injects no persona and no system message — the benchmark
 * measures the raw model at the prompt its author wrote.
 */
export function evalRunPrompt(prompt: string, context: Json): string {
  const keys = Object.keys(context ?? {});
  return keys.length ? prompt + '\n\n<context>\n' + JSON.stringify(context) + '\n</context>' : prompt;
}

/**
 * The observed payload handed to the scorer. The text surface is always the raw response text;
 * when that text parses as a JSON object, its fields are merged at the root so
 * `json_path_equals` checks can walk them (`$.verdict`). Two reserved names never come from the
 * merge: `output` stays the raw text (the parsed form is derived from it, so the raw text is the
 * authority), and `expected` is dropped — run surfaces must never carry the benchmark-private
 * field name, whatever the model chose to echo.
 */
export function observedFromCompletion(text: string): Json {
  const observed: Json = { output: text };
  let structured: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) structured = parsed as Record<string, unknown>;
  } catch { /* plain text output */ }
  if (!structured) return observed;
  for (const [key, value] of Object.entries(structured)) {
    if (key === 'output' || key === 'expected') continue;
    observed[key] = value as Json[string];
  }
  return observed;
}

export interface EvalRunCounters {
  total: number;
  scored: number;
  skipped: number;
  failed: number;
  scoreSum: number;
}

export interface EvalRunAggregates {
  /** Share of the roster that carries a measurable contract (scored + failed over total). */
  coverage: number | null;
  /** Of the contracted tasks, the share the run actually executed and scored. */
  complete: number | null;
  /** Mean weight-normalized score over the scored tasks. */
  valid: number | null;
}

/**
 * The three CO-RSI aggregates, recomputed from stored per-task rows alone. A run can only measure
 * what it scored: skipped tasks (no contract) lower coverage, failed executions lower complete,
 * and lost checks lower valid. Every value is null exactly when its denominator is zero.
 */
export function evalRunAggregates(counters: EvalRunCounters): EvalRunAggregates {
  const contracted = counters.scored + counters.failed;
  return {
    coverage: counters.total > 0 ? contracted / counters.total : null,
    complete: contracted > 0 ? counters.scored / contracted : null,
    valid: counters.scored > 0 ? counters.scoreSum / counters.scored : null,
  };
}
