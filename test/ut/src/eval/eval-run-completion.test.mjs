// Pure parts of the evaluation run engine (src/eval/run-completion.ts): usage normalization, cost
// math, the observed-shape rules, the prompt assembly, the CO-RSI aggregates, and the completion
// client's protocol and failure handling — the client is exercised with an injected fetch, so no
// socket is ever opened. These are the pieces whose correctness the run engine and the eval usage
// ledger depend on; orchestration and storage behavior live in the ST layer. Background:
// docs/design/evaluation-and-rsi.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EVAL_MODEL_TIMEOUT_MS,
  evalCost,
  evalModelCompletion,
  evalRunAggregates,
  evalRunPrompt,
  evalUsageFrom,
  observedFromCompletion,
} from '../../../../dist/eval/run-completion.js';

const PRICING = { currency: 'USD', input_per_million: 3, output_per_million: 12, cache_per_million: 1.5 };

const chatModel = (over = {}) => ({
  url: 'http://127.0.0.1:9', key: 'sk-ut-secret', model: 'm1',
  protocol: { interface_type: 'openai-chat-completions', auth_header: 'bearer' }, ...over,
});

const fetchJson = (status, body) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

test('evalUsageFrom normalizes all three protocol usage shapes', () => {
  assert.deepEqual(evalUsageFrom({ prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10 } }),
    { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 }, 'Chat Completions shape');
  assert.deepEqual(evalUsageFrom({ input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 10 } }),
    { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 }, 'Responses shape');
  assert.deepEqual(evalUsageFrom({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 10 }),
    { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 }, 'Anthropic Messages shape');
  assert.deepEqual(evalUsageFrom(undefined), { input_tokens: null, output_tokens: null, cached_input_tokens: null }, 'missing usage is unknown, never zero');
  assert.deepEqual(evalUsageFrom({ input_tokens: '100' }), { input_tokens: null, output_tokens: null, cached_input_tokens: null }, 'string counts are not counts');
  assert.deepEqual(evalUsageFrom({ input_tokens: -1 }), { input_tokens: null, output_tokens: null, cached_input_tokens: null }, 'negative counts are not counts');
  assert.deepEqual(evalUsageFrom({ input_tokens: 1.5 }), { input_tokens: null, output_tokens: null, cached_input_tokens: null }, 'fractional counts are not counts');
  assert.deepEqual(evalUsageFrom({ input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 9 }),
    { input_tokens: 5, output_tokens: 1, cached_input_tokens: null }, 'cached input above the input total is nonsense and stays unknown');
});

test('evalCost applies the production per-million formula and never invents a cost', () => {
  assert.equal(evalCost(PRICING, { input_tokens: 100, output_tokens: 20, cached_input_tokens: 10 }), 0.000525,
    '(100-10)*3 + 10*1.5 + 20*12 = 525, per million');
  assert.equal(evalCost(null, { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 }), null, 'no pricing, no cost');
  assert.equal(evalCost(PRICING, { input_tokens: null, output_tokens: 1, cached_input_tokens: null }), null, 'unknown input tokens, no cost');
  assert.equal(evalCost(PRICING, { input_tokens: 1, output_tokens: null, cached_input_tokens: null }), null, 'unknown output tokens, no cost');
  assert.equal(evalCost(PRICING, { input_tokens: 10, output_tokens: 1, cached_input_tokens: null }), null,
    'a missing cached rate is only acceptable when cache and input cost the same');
  const sameRates = { currency: 'USD', input_per_million: 2, output_per_million: 8, cache_per_million: 2 };
  assert.equal(evalCost(sameRates, { input_tokens: 10, output_tokens: 1, cached_input_tokens: null }), 0.000028,
    'cache rate equal to input rate: the whole input can bill at the input rate');
});

test('observedFromCompletion keeps the raw text authoritative and merges JSON objects safely', () => {
  assert.deepEqual(observedFromCompletion('plain text'), { output: 'plain text' }, 'plain text stays a single output field');
  assert.deepEqual(observedFromCompletion('{"verdict":"complete","n":1}'), { output: '{"verdict":"complete","n":1}', verdict: 'complete', n: 1 },
    'JSON object fields merge at the root for json_path checks');
  assert.deepEqual(observedFromCompletion('["a","b"]'), { output: '["a","b"]' }, 'JSON arrays are not merged');
  assert.deepEqual(observedFromCompletion('"just a string"'), { output: '"just a string"' }, 'JSON scalars are not merged');
  assert.deepEqual(observedFromCompletion('{"output":"fake","verdict":"x"}'), { output: '{"output":"fake","verdict":"x"}', verdict: 'x' },
    'the output field always stays the raw text: a model cannot overwrite it with parsed fields');
  assert.deepEqual(observedFromCompletion('{"expected":"leak","verdict":"x"}'), { output: '{"expected":"leak","verdict":"x"}', verdict: 'x' },
    'the reserved expected name is dropped from the merge: run surfaces must never carry it');
  assert.deepEqual(observedFromCompletion('not json {'), { output: 'not json {' }, 'unparsable text stays untouched');
});

test('evalRunPrompt sends the bank prompt verbatim and only appends real context', () => {
  assert.equal(evalRunPrompt('Do the thing', {}), 'Do the thing', 'an empty context changes nothing');
  assert.equal(evalRunPrompt('Do the thing', null), 'Do the thing');
  assert.equal(evalRunPrompt('Do the thing', { repo: 'a/b', issue: 7 }), 'Do the thing\n\n<context>\n{"repo":"a/b","issue":7}\n</context>');
});

test('evalRunAggregates are null exactly when their denominator is zero', () => {
  assert.deepEqual(evalRunAggregates({ total: 3, scored: 2, skipped: 1, failed: 0, scoreSum: 1.2 }),
    { coverage: 2 / 3, complete: 1, valid: 0.6 });
  assert.deepEqual(evalRunAggregates({ total: 3, scored: 1, skipped: 0, failed: 2, scoreSum: 0.2 }),
    { coverage: 1, complete: 1 / 3, valid: 0.2 }, 'all contracted tasks were attempted: coverage stays 1, failed executions lower complete');
  assert.deepEqual(evalRunAggregates({ total: 2, scored: 0, skipped: 0, failed: 2, scoreSum: 0 }),
    { coverage: 1, complete: 0, valid: null }, 'nothing scored: valid is null, not zero');
  assert.deepEqual(evalRunAggregates({ total: 2, scored: 0, skipped: 2, failed: 0, scoreSum: 0 }),
    { coverage: 0, complete: null, valid: null }, 'nothing contracted: complete is null');
  assert.deepEqual(evalRunAggregates({ total: 0, scored: 0, skipped: 0, failed: 0, scoreSum: 0 }),
    { coverage: null, complete: null, valid: null }, 'an empty roster measures nothing');
});

test('the completion client speaks Chat Completions and meters the answer', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'done' } }],
      usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 2 } },
    }), { status: 200 });
  };
  const outcome = await evalModelCompletion(chatModel(), 'hello', undefined, fetchImpl);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.text, 'done');
  assert.deepEqual(outcome.usage, { input_tokens: 10, output_tokens: 4, cached_input_tokens: 2 });
  assert.equal(outcome.http_status, 200);
  assert.ok(outcome.duration_ms >= 0);
  const call = calls[0];
  assert.equal(call.url, 'http://127.0.0.1:9/chat/completions');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer sk-ut-secret');
  assert.equal(call.init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(call.init.body);
  assert.equal(body.model, 'm1');
  assert.equal(body.messages[0].content, 'hello');
  assert.equal(body.max_completion_tokens, 32768);
  assert.equal(body.stream, false, 'the runner never streams: one complete answer per task');
  assert.equal(EVAL_MODEL_TIMEOUT_MS, 120_000, 'the per-call timeout stays generous but bounded');
});

test('the completion client speaks Responses and Anthropic Messages with their own shapes', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/responses')) {
      return new Response(JSON.stringify({ output_text: 'responses answer', output: [], usage: { input_tokens: 7, output_tokens: 3 } }), { status: 200 });
    }
    return new Response(JSON.stringify({ content: [{ type: 'text', text: 'anthropic answer' }], usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 1 } }), { status: 200 });
  };

  const responses = await evalModelCompletion(chatModel({ url: 'http://127.0.0.1:9/v1', protocol: { interface_type: 'openai-responses', auth_header: 'bearer' } }), 'hi', undefined, fetchImpl);
  assert.equal(responses.ok, true);
  assert.equal(responses.text, 'responses answer', 'output_text is the Responses text surface');
  const responsesBody = JSON.parse(calls[0].init.body);
  assert.equal(responsesBody.input[0].content[0].type, 'input_text');
  assert.equal(responsesBody.max_output_tokens, 32768);
  assert.equal(responsesBody.stream, false);

  const anthropic = await evalModelCompletion(chatModel({ url: 'http://127.0.0.1:9', protocol: { interface_type: 'anthropic-messages', auth_header: 'x-api-key' } }), 'hi', undefined, fetchImpl);
  assert.equal(anthropic.ok, true);
  assert.equal(anthropic.text, 'anthropic answer');
  assert.deepEqual(anthropic.usage, { input_tokens: 7, output_tokens: 3, cached_input_tokens: 1 });
  assert.equal(calls[1].url, 'http://127.0.0.1:9/v1/messages', 'the Messages wire URL carries /v1 when the base does not');
  assert.equal(calls[1].init.headers['x-api-key'], 'sk-ut-secret');
  assert.equal(calls[1].init.headers['anthropic-version'], '2023-06-01');
  const anthropicBody = JSON.parse(calls[1].init.body);
  assert.equal(anthropicBody.max_tokens, 32768);
  assert.equal(anthropicBody.messages[0].content, 'hi');
});

test('transport and protocol failures come back as structured outcomes, never exceptions', async () => {
  const refused = await evalModelCompletion(chatModel(), 'hi', undefined, async () => { throw new Error('ECONNREFUSED'); });
  assert.deepEqual(refused, { ok: false, state: 'failed', http_status: null, error: 'eval_model_unreachable' });

  const timedOut = await evalModelCompletion(chatModel(), 'hi', undefined, async () => {
    const error = new Error('aborted'); error.name = 'TimeoutError'; throw error;
  });
  assert.equal(timedOut.state, 'timeout');
  assert.equal(timedOut.error, 'eval_model_timeout');

  const signal = AbortSignal.abort();
  const cancelled = await evalModelCompletion(chatModel(), 'hi', signal, async () => {
    const error = new Error('aborted'); error.name = 'AbortError'; throw error;
  });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.error, 'eval_run_cancelled');

  const httpError = await evalModelCompletion(chatModel(), 'hi', undefined, fetchJson(401, { error: { message: 'bad key sk-ut-secret for tenant' } }));
  assert.equal(httpError.ok, false);
  assert.equal(httpError.state, 'failed');
  assert.equal(httpError.http_status, 401);
  assert.match(httpError.error, /eval_model_http_error/);
  assert.match(httpError.error, /bad key \[REDACTED\] for tenant/, 'the upstream explanation is kept but the model key is scrubbed');

  const opaqueError = await evalModelCompletion(chatModel(), 'hi', undefined, fetchJson(500, '<html>boom</html>'));
  assert.equal(opaqueError.error, 'eval_model_http_error', 'a non-JSON body carries nothing echoable');

  const invalidJson = await evalModelCompletion(chatModel(), 'hi', undefined, fetchJson(200, 'not json'));
  assert.equal(invalidJson.error, 'eval_model_response_invalid');

  const noContent = await evalModelCompletion(chatModel(), 'hi', undefined, fetchJson(200, { choices: [] }));
  assert.equal(noContent.error, 'eval_model_response_invalid', 'a response without recognizable content is a failed task, not a bogus empty answer');
});
