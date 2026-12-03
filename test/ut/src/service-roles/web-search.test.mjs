import test from 'node:test';
import assert from 'node:assert/strict';
import { searchServiceUrl, WebSearchLimits, WebSearchTurn, webSearchTool } from '../../../../dist/service-roles/web-search.js';

// The web_search client (#1533): what it asks SearXNG, what reaches the model, and that every failure is a tool result.
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const result = (n, extra = {}) => ({ title: `Result ${n}`, url: `https://example.test/${n}`, content: `Snippet ${n}`, engines: ['360search'], ...extra });
function turn(respond, options = {}) {
  const requests = [];
  const search = new WebSearchTurn({ url: 'http://searxng:8080', owner: 'binding:b1', redact: value => value, limits: new WebSearchLimits(), ...options,
    fetch: async (url, init) => { requests.push({ url: new URL(url), init }); return respond(new URL(url), init); } });
  return { search, requests };
}

test('searchServiceUrl reads BOT_SEARXNG_URL: empty or invalid turns web search off', () => {
  assert.equal(searchServiceUrl({}), null);
  assert.equal(searchServiceUrl({ BOT_SEARXNG_URL: '' }), null);
  assert.equal(searchServiceUrl({ BOT_SEARXNG_URL: '  ' }), null);
  assert.equal(searchServiceUrl({ BOT_SEARXNG_URL: 'not a url' }), null);
  assert.equal(searchServiceUrl({ BOT_SEARXNG_URL: 'file:///etc/passwd' }), null);
  assert.equal(searchServiceUrl({ BOT_SEARXNG_URL: 'http://searxng:8080/' }), 'http://searxng:8080');
  assert.equal(searchServiceUrl({ BOT_SEARXNG_URL: 'https://search.example.test/searx//' }), 'https://search.example.test/searx');
});

test('a search asks SearXNG for JSON and returns titles, links and snippets within their caps', async () => {
  const long = 'x'.repeat(2000);
  const { search, requests } = turn(() => json({ results: [
    result(1, { title: '  Spaced\n  title  ', publishedDate: '2026-11-30T00:00:00' }),
    result(1),
    { title: 'script', url: 'javascript:alert(1)', content: 'no' },
    { title: 'file', url: 'file:///etc/passwd', content: 'no' },
    { title: 'broken', url: 'http://[::1', content: 'no' },
    result(2, { content: long, title: long }),
    result(3), result(4),
  ], unresponsive_engines: [['google', 'CAPTCHA'], ['bing', 'timeout']] }));
  const out = await search.execute({ query: ' codex   cli ', category: 'it', language: 'zh-CN', time_range: 'month', max_results: 3 });
  const params = requests[0].url.searchParams;
  assert.equal(requests[0].url.origin + requests[0].url.pathname, 'http://searxng:8080/search');
  assert.deepEqual(Object.fromEntries(params), { q: 'codex cli', format: 'json', categories: 'it', pageno: '1', safesearch: '0', language: 'zh-CN', time_range: 'month' });
  assert.equal(requests[0].init.redirect, 'error');
  assert.equal(out.query, 'codex cli'); assert.equal(out.category, 'it');
  // Duplicates and non-web links are dropped; text is collapsed and capped.
  assert.deepEqual(out.results.map(r => r.url), ['https://example.test/1', 'https://example.test/2', 'https://example.test/3']);
  assert.equal(out.results[0].title, 'Spaced title'); assert.equal(out.results[0].published_date, '2026-11-30T00:00:00');
  assert.equal(out.results[1].snippet.length, 500); assert.equal(out.results[1].title.length, 200);
  assert.deepEqual(out.results[0].engines, ['360search']);
  assert.deepEqual(out.unresponsive_engines, ['google: CAPTCHA', 'bing: timeout']);
  assert.equal(out.notice, undefined);
  // Defaults: the general category, five results, no language or time filter.
  const defaults = turn(() => json({ results: Array.from({ length: 9 }, (_, i) => result(i)) }));
  const plain = await defaults.search.execute({ query: 'searxng' });
  assert.equal(plain.results.length, 5);
  assert.deepEqual(Object.fromEntries(defaults.requests[0].url.searchParams), { q: 'searxng', format: 'json', categories: 'general', pageno: '1', safesearch: '0' });
});

test('the whole result passes through the redactor before the model sees it', async () => {
  const secret = 'ghp_' + 'a'.repeat(36);
  const { search } = turn(() => json({ results: [result(1, { content: 'leaked ' + secret })] }), { redact: value => JSON.parse(JSON.stringify(value).replaceAll(secret, '[redacted]')) });
  const out = await search.execute({ query: 'x' });
  assert.equal(out.results[0].snippet, 'leaked [redacted]');
});

test('an empty answer says so and names the engines that failed', async () => {
  const { search } = turn(() => json({ results: [], unresponsive_engines: [['duckduckgo', 'CAPTCHA']] }));
  const out = await search.execute({ query: 'nothing' });
  assert.deepEqual(out.results, []); assert.deepEqual(out.unresponsive_engines, ['duckduckgo: CAPTCHA']);
  assert.match(out.notice, /No results/);
});

test('invalid arguments are refused before any request and do not count against the limits', async () => {
  const { search, requests } = turn(() => json({ results: [] }), { perTurn: 1 });
  for (const args of [null, [], 'q', {}, { query: '' }, { query: '   ' }, { query: 'x'.repeat(401) }, { query: 'a', extra: 1 },
    { query: 'a', category: 'images' }, { query: 'a', language: 'zh CN' }, { query: 'a', language: 5 }, { query: 'a', time_range: 'hour' },
    { query: 'a', max_results: 0 }, { query: 'a', max_results: 11 }, { query: 'a', max_results: 2.5 }]) {
    assert.equal((await search.execute(args)).error, 'invalid_arguments', JSON.stringify(args));
  }
  assert.equal(requests.length, 0);
  assert.ok(Array.isArray((await search.execute({ query: 'ok' })).results));
  assert.equal(webSearchTool.function.name, 'web_search');
});

test('an unavailable search service is a tool error, never a thrown failure', async () => {
  const cases = [
    [() => { throw new TypeError('fetch failed'); }, /connection failed/],
    [() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }, /timeout/],
    [() => json({ error: 'x' }, 502), /HTTP 502/],
    [() => json({ error: 'forbidden' }, 403), /HTTP 403/],
    [() => new Response('<html>not json</html>', { status: 200 }), /invalid response/],
    [() => json({ answers: [] }), /invalid response/],
    [() => new Response('x'.repeat(1024 * 1024 + 1), { status: 200 }), /response too large/],
  ];
  for (const [respond, reason] of cases) {
    const out = await turn(respond).search.execute({ query: 'x' });
    assert.equal(out.error, 'web_search_unavailable'); assert.match(out.detail, reason); assert.match(out.detail, /Answer without web search/);
  }
  // A real refused connection, through the platform's own fetch.
  const refused = new WebSearchTurn({ url: 'http://127.0.0.1:9', owner: 'o', redact: v => v, limits: new WebSearchLimits() });
  assert.equal((await refused.execute({ query: 'x' })).error, 'web_search_unavailable');
});

test('a turn makes at most eight searches', async () => {
  const { search, requests } = turn(() => json({ results: [] }));
  for (let i = 0; i < 8; i++) assert.ok(Array.isArray((await search.execute({ query: 'q' + i })).results));
  const over = await search.execute({ query: 'q9' });
  assert.equal(over.error, 'web_search_turn_limit'); assert.match(over.detail, /At most 8 searches per turn/);
  assert.equal(requests.length, 8);
});

test('per-minute windows hold per owner and for the whole deployment', () => {
  let now = 1_000_000;
  const limits = new WebSearchLimits(2, 3, () => now);
  assert.equal(limits.admit('a'), null); assert.equal(limits.admit('a'), null);
  now += 10_000;
  assert.equal(limits.admit('a'), 50); // The owner's oldest call leaves the window 50 s from now.
  assert.equal(limits.admit('b'), null);
  assert.equal(limits.admit('c'), 50); // The deployment's three calls are used up.
  now += 50_000;
  assert.equal(limits.admit('a'), null); assert.equal(limits.admit('c'), null);
});

test('a rate-limited call says when to retry and sends nothing', async () => {
  let now = 0;
  const limits = new WebSearchLimits(1, 10, () => now);
  const { search, requests } = turn(() => json({ results: [] }), { limits });
  assert.ok(Array.isArray((await search.execute({ query: 'a' })).results));
  const limited = await search.execute({ query: 'b' });
  assert.equal(limited.error, 'web_search_rate_limited'); assert.equal(limited.retry_after_seconds, 60);
  assert.equal(requests.length, 1);
});
