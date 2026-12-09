// Fake model upstream for evaluation-run tests: one loopback HTTP server that answers all three
// interface protocols by URL suffix (/chat/completions, /responses, /messages), records every
// request it saw, and lets a test override the response behavior per request. The evaluation
// runner calls it exactly the way it would call a real provider, so the fixture also proves the
// per-protocol request bodies and usage extraction end to end.
import { createServer } from 'node:http';
import { once } from 'node:events';

const CHAT_SUFFIX = '/chat/completions', RESPONSES_SUFFIX = '/responses', MESSAGES_SUFFIX = '/messages';

export function chatBody(text, usage = {}) {
  return {
    id: 'chatcmpl-fixture', object: 'chat.completion', created: 0, model: 'fixture-model',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: usage.input ?? 10, completion_tokens: usage.output ?? 5, prompt_tokens_details: { cached_tokens: usage.cached ?? 0 } },
  };
}

export function responsesBody(text, usage = {}) {
  return {
    id: 'resp-fixture', object: 'response', status: 'completed', model: 'fixture-model',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: usage.input ?? 10, output_tokens: usage.output ?? 5, input_tokens_details: { cached_tokens: usage.cached ?? 0 } },
  };
}

export function messagesBody(text, usage = {}) {
  return {
    id: 'msg-fixture', type: 'message', role: 'assistant', model: 'fixture-model', stop_reason: 'end_turn',
    content: [{ type: 'text', text }],
    usage: { input_tokens: usage.input ?? 10, output_tokens: usage.output ?? 5, cache_read_input_tokens: usage.cached ?? 0 },
  };
}

function bodyFor(url, text, usage) {
  if (url.endsWith(MESSAGES_SUFFIX)) return messagesBody(text, usage);
  if (url.endsWith(RESPONSES_SUFFIX)) return responsesBody(text, usage);
  return chatBody(text, usage);
}

export async function evalUpstream(t) {
  const state = { requests: [], handler: null };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const record = {
        url: req.url,
        authorization: req.headers.authorization ?? null,
        x_api_key: req.headers['x-api-key'] ?? null,
        anthropic_version: req.headers['anthropic-version'] ?? null,
        body: raw ? JSON.parse(raw) : null,
      };
      state.requests.push(record);
      if (state.handler) { await state.handler(record, res); return; }
      // Default: answer every protocol with a text that passes a `contains` check and carries a
      // JSON verdict, plus realistic usage numbers.
      answer(res, 200, bodyFor(req.url, 'All checks green.\n{"verdict":"complete"}', { input: 100, output: 20, cached: 10 }));
    });
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    requests: state.requests,
    state,
    answer: (res, status, body) => answer(res, status, body),
    bodyFor: (url, text, usage) => bodyFor(url, text, usage),
  };
}

function answer(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
