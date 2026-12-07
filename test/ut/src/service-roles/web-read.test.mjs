import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSearchLimits } from '../../../../dist/service-roles/web-search.js';
import { egressWebRead, publicPage, WebReadSlots, WebReadTurn, webReadService, webReadTool } from '../../../../dist/service-roles/web-read.js';

// The web_read client: which addresses it opens, what it asks crawl4ai, what reaches the model, and that every failure is
// a tool result.
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const page = (extra = {}) => ({ url: 'https://docs.example.test/guide', redirected_url: 'https://docs.example.test/guide', success: true, status_code: 200,
  metadata: { title: '  The\n Guide ' }, markdown: { raw_markdown: '# Guide\r\n\r\n\r\n\r\nFirst part.   \nSecond part.', fit_markdown: '' }, html: '<html>…</html>', ...extra });
/** DNS as the tests need it: docs.example.test is public, intranet.example.test is private, nothing else resolves. */
const lookup = async host => {
  if (host === 'docs.example.test' || host === 'other.example.test') return [{ address: '93.184.215.14', family: 4 }];
  if (host === 'intranet.example.test') return [{ address: '93.184.215.14', family: 4 }, { address: '10.1.2.3', family: 4 }];
  if (host === 'v6.example.test') return [{ address: 'fd00::1', family: 6 }];
  throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
};
const tokenDir = mkdtempSync(join(tmpdir(), 'web-read-token-')), tokenFile = join(tokenDir, 'api_token');
writeFileSync(tokenFile, 'reader-token-value\n');
test.after(() => rmSync(tokenDir, { recursive: true, force: true }));

function reader(respond, options = {}) {
  const requests = [];
  const turn = new WebReadTurn({ service: { url: 'http://crawl4ai:11235', tokenFile }, owner: 'binding:b1', redact: value => value,
    limits: new WebSearchLimits(100, 100), slots: new WebReadSlots(4), lookup, ...options,
    fetch: async (url, init) => { requests.push({ url: String(url), init, body: JSON.parse(init.body) }); return respond(init); } });
  return { turn, requests };
}

test('webReadService reads BOT_CRAWL4AI_URL and the token file: empty or invalid turns reading off', () => {
  assert.equal(webReadService({}), null);
  assert.equal(webReadService({ BOT_CRAWL4AI_URL: ' ' }), null);
  assert.equal(webReadService({ BOT_CRAWL4AI_URL: 'crawl4ai:11235' }), null);
  assert.equal(webReadService({ BOT_CRAWL4AI_URL: 'file:///etc/passwd' }), null);
  assert.deepEqual(webReadService({ BOT_CRAWL4AI_URL: 'http://crawl4ai:11235/' }), { url: 'http://crawl4ai:11235', tokenFile: null });
  assert.deepEqual(webReadService({ BOT_CRAWL4AI_URL: 'http://crawl4ai:11235', BOT_CRAWL4AI_TOKEN_FILE: '/web-read/api_token' }), { url: 'http://crawl4ai:11235', tokenFile: '/web-read/api_token' });
});

test('only public http(s) addresses pass: local names, private, loopback, link-local and metadata addresses are refused', async () => {
  for (const url of ['https://docs.example.test/a', 'http://93.184.215.14:8080/x', 'https://[2606:4700::1111]/', 'https://DOCS.example.test./a'])
    assert.ok('url' in await publicPage(url, lookup), url);
  const refused = async (url, error) => assert.equal((await publicPage(url, lookup)).error, error, url);
  for (const url of ['ftp://docs.example.test/', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'not a url', 'https://user:pw@docs.example.test/'])
    await refused(url, 'invalid_arguments');
  for (const url of ['http://127.0.0.1:8791/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.8/', 'http://192.168.111.175:8791/', 'http://172.20.0.2/',
    'http://100.64.0.1/', 'http://0.0.0.0/', 'http://[::1]/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:a9fe:a9fe]/',
    'http://localhost:11235/', 'http://bot:8791/', 'http://manager:8793/', 'http://crawl4ai:11235/', 'http://metadata.google.internal/', 'http://printer.local/', 'http://router.home.arpa/',
    'https://intranet.example.test/', 'https://v6.example.test/'])
    await refused(url, 'web_read_blocked');
  // A name that does not resolve is the page's failure, not a refusal.
  await refused('https://nowhere.example.test/', 'web_read_failed');
});

test('a read asks crawl4ai for one fresh page with the token and returns title, final URL and Markdown', async () => {
  const { turn, requests } = reader(() => json({ success: true, results: [page()] }));
  const out = await turn.execute({ url: ' https://docs.example.test/guide ' });
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, 'http://crawl4ai:11235/crawl');
  assert.equal(request.init.method, 'POST'); assert.equal(request.init.redirect, 'error');
  assert.equal(request.init.headers.authorization, 'Bearer reader-token-value');
  assert.deepEqual(request.body, { urls: ['https://docs.example.test/guide'], crawler_config: { type: 'CrawlerRunConfig', params: { cache_mode: 'bypass', page_timeout: 30000 } } });
  assert.deepEqual(out, { url: 'https://docs.example.test/guide', final_url: 'https://docs.example.test/guide', status_code: 200, title: 'The Guide',
    start: 0, total_chars: 33, content: '# Guide\n\nFirst part.\nSecond part.', truncated: false });
  // An older reader answering markdown as a plain string works too.
  const plain = await reader(() => json({ success: true, results: [page({ markdown: 'Just text' })] })).turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(plain.content, 'Just text');
});

test('long pages come in parts: start and max_chars pick the slice and next_start continues it', async () => {
  const text = 'a'.repeat(2500) + '😀' + 'b'.repeat(2500);
  const { turn } = reader(() => json({ success: true, results: [page({ markdown: { raw_markdown: text } })] }));
  const first = await turn.execute({ url: 'https://docs.example.test/guide', max_chars: 2501 });
  // The slice would end between the two halves of the emoji, so it stops before it.
  assert.equal(first.content, 'a'.repeat(2500)); assert.equal(first.truncated, true); assert.equal(first.next_start, 2500); assert.equal(first.total_chars, 5002);
  const second = await turn.execute({ url: 'https://docs.example.test/guide', start: first.next_start, max_chars: 40000 });
  assert.equal(second.content, '😀' + 'b'.repeat(2500)); assert.equal(second.truncated, false); assert.equal(second.next_start, undefined);
  const past = await turn.execute({ url: 'https://docs.example.test/guide', start: 9000 });
  assert.equal(past.content, ''); assert.match(past.notice, /past the end/);
  const defaults = await reader(() => json({ success: true, results: [page({ markdown: { raw_markdown: 'x'.repeat(20000) } })] })).turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(defaults.content.length, 15000); assert.equal(defaults.next_start, 15000);
});

test('a page that redirected to a private address is withheld; a public redirect is reported', async () => {
  for (const redirected of ['http://127.0.0.1:8791/healthz', 'http://169.254.169.254/latest/meta-data/', 'https://intranet.example.test/secret', 'http://bot:8791/', 'file:///etc/passwd']) {
    const { turn } = reader(() => json({ success: true, results: [page({ redirected_url: redirected, markdown: { raw_markdown: 'internal secret' } })] }));
    const out = await turn.execute({ url: 'https://docs.example.test/guide' });
    assert.equal(out.error, 'web_read_blocked', redirected); assert.match(out.detail, /redirected/);
    assert.ok(!JSON.stringify(out).includes('internal secret'), redirected);
  }
  const moved = await reader(() => json({ success: true, results: [page({ redirected_url: 'https://other.example.test/new' })] })).turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(moved.url, 'https://docs.example.test/guide'); assert.equal(moved.final_url, 'https://other.example.test/new');
});

test('refused addresses never reach the reader and do not count against the limits', async () => {
  const { turn, requests } = reader(() => json({ success: true, results: [page()] }), { perTurn: 1 });
  for (const args of [null, [], 'u', {}, { url: '' }, { url: 'x'.repeat(2001) }, { url: 'https://docs.example.test/a b' }, { url: 'https://docs.example.test/', extra: 1 },
    { url: 'https://docs.example.test/', start: -1 }, { url: 'https://docs.example.test/', start: 1.5 }, { url: 'https://docs.example.test/', max_chars: 999 },
    { url: 'https://docs.example.test/', max_chars: 40001 }, { url: 'https://docs.example.test/', max_chars: '5000' }])
    assert.equal((await turn.execute(args)).error, 'invalid_arguments', JSON.stringify(args));
  assert.equal((await turn.execute({ url: 'http://169.254.169.254/' })).error, 'web_read_blocked');
  assert.equal((await turn.execute({ url: 'https://nowhere.example.test/' })).error, 'web_read_failed');
  assert.equal(requests.length, 0);
  assert.equal((await turn.execute({ url: 'https://docs.example.test/guide' })).title, 'The Guide');
  assert.equal((await turn.execute({ url: 'https://docs.example.test/guide' })).error, 'web_read_turn_limit');
  assert.equal(webReadTool.function.name, 'web_read');
});

test('per-minute windows and the deployment-wide slots bound the reads', async () => {
  let now = 0;
  const limited = reader(() => json({ success: true, results: [page()] }), { limits: new WebSearchLimits(1, 10, () => now) });
  assert.equal((await limited.turn.execute({ url: 'https://docs.example.test/guide' })).title, 'The Guide');
  const second = await limited.turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(second.error, 'web_read_rate_limited'); assert.equal(second.retry_after_seconds, 60);
  assert.equal(limited.requests.length, 1);
  // One slot: a second read waits for it and is refused when it does not free up in time.
  let finish;
  const slots = new WebReadSlots(1), busy = reader(() => new Promise(resolve => { finish = () => resolve(json({ success: true, results: [page()] })); }), { slots, slotWaitMs: 50 });
  const holding = busy.turn.execute({ url: 'https://docs.example.test/guide' });
  while (!finish) await new Promise(resolve => setImmediate(resolve));
  const refused = await busy.turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(refused.error, 'web_read_busy'); assert.equal(busy.requests.length, 1);
  finish(); assert.equal((await holding).title, 'The Guide');
  const waiting = reader(() => json({ success: true, results: [page()] }), { slots, slotWaitMs: 5000 });
  assert.equal((await waiting.turn.execute({ url: 'https://docs.example.test/guide' })).title, 'The Guide');
});

test('the whole result passes through the redactor before the model sees it', async () => {
  const secret = 'ghp_' + 'a'.repeat(36);
  const { turn } = reader(() => json({ success: true, results: [page({ markdown: { raw_markdown: 'leaked ' + secret }, metadata: { title: secret } })] }),
    { redact: value => JSON.parse(JSON.stringify(value).replaceAll(secret, '[redacted]')) });
  const out = await turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(out.content, 'leaked [redacted]'); assert.equal(out.title, '[redacted]');
});

test('a page that failed to load, an error status or an empty page says so in a short result', async () => {
  const failed = await reader(() => json({ success: true, results: [page({ success: false, status_code: null, markdown: null,
    error_message: 'Unexpected error in _crawl_web at line 799 in _crawl_web (../usr/local/lib/python3.12/site-packages/crawl4ai/async_crawler_strategy.py):\nError: Failed on navigating ACS-GOTO:\nPage.goto: net::ERR_CONNECTION_REFUSED at https://docs.example.test/guide' })] })).turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(failed.error, 'web_read_failed'); assert.match(failed.detail, /ERR_CONNECTION_REFUSED/); assert.doesNotMatch(failed.detail, /\.py|site-packages/);
  const slow = await reader(() => json({ success: true, results: [page({ success: false, status_code: null, error_message: 'Page.goto: Timeout 30000ms exceeded.' })] })).turn.execute({ url: 'https://docs.example.test/guide' });
  assert.match(slow.detail, /did not load in time/);
  const missing = await reader(() => json({ success: true, results: [page({ status_code: 404 })] })).turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(missing.status_code, 404); assert.match(missing.notice, /HTTP 404/);
  const empty = await reader(() => json({ success: true, results: [page({ markdown: { raw_markdown: '  ' } })] })).turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(empty.content, ''); assert.match(empty.notice, /no readable text/);
  const deadline = await reader(() => json({ detail: 'Crawl exceeded the time limit' }, 504)).turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(deadline.error, 'web_read_failed');
  const huge = await reader(() => new Response('x'.repeat(16 * 1024 * 1024 + 1))).turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(huge.error, 'web_read_failed'); assert.match(huge.detail, /too large/);
});

test('crawl4ai refusing the address is a refusal; an unavailable reader is a tool error, never a thrown failure', async () => {
  const blocked = await reader(() => json({ detail: 'URL blocked (SSRF protection): URL blocked' }, 400)).turn.execute({ url: 'https://docs.example.test/guide' });
  assert.equal(blocked.error, 'web_read_blocked');
  const cases = [
    [() => { throw new TypeError('fetch failed'); }, /connection failed/],
    [() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }, /timeout/],
    [() => json({ detail: 'Authentication required' }, 401), /HTTP 401/],
    [() => json({ error: 'Internal server error' }, 500), /HTTP 500/],
    [() => json({ detail: 'bad' }, 400), /HTTP 400/],
    [() => new Response('<html>not json</html>'), /invalid response/],
    [() => json({ success: true, results: [] }), /invalid response/],
    [() => json([1]), /invalid response/],
  ];
  for (const [respond, reason] of cases) {
    const out = await reader(respond).turn.execute({ url: 'https://docs.example.test/guide' });
    assert.equal(out.error, 'web_read_unavailable'); assert.match(out.detail, reason); assert.match(out.detail, /answer without reading the page/);
  }
  const noToken = new WebReadTurn({ service: { url: 'http://crawl4ai:11235', tokenFile: join(tokenDir, 'missing') }, owner: 'o', redact: v => v, lookup,
    limits: new WebSearchLimits(), fetch: async () => { throw new Error('never called'); } });
  assert.match((await noToken.execute({ url: 'https://docs.example.test/guide' })).detail, /token is missing/);
  // A real refused connection, through the platform's own fetch.
  const refused = new WebReadTurn({ service: { url: 'http://127.0.0.1:9', tokenFile: null }, owner: 'o', redact: v => v, lookup, limits: new WebSearchLimits() });
  assert.equal((await refused.execute({ url: 'https://docs.example.test/guide' })).error, 'web_read_unavailable');
});

test('task-side runs get a reader only with internet egress and a configured service', () => {
  const previous = process.env.BOT_CRAWL4AI_URL;
  try {
    process.env.BOT_CRAWL4AI_URL = 'http://crawl4ai:11235';
    assert.ok(egressWebRead(true, { owner: 'project:r', redact: v => v }) instanceof WebReadTurn);
    assert.equal(egressWebRead(false, { owner: 'project:r', redact: v => v }), null);
    process.env.BOT_CRAWL4AI_URL = '';
    assert.equal(egressWebRead(true, { owner: 'project:r', redact: v => v }), null);
  } finally { if (previous === undefined) delete process.env.BOT_CRAWL4AI_URL; else process.env.BOT_CRAWL4AI_URL = previous; }
});
