import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConsole } from '../../fixtures/console-page.mjs';

function makeTurn(index, { receiptState = null } = {}) {
  const at = `2026-11-23T08:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}.000Z`;
  const id = `m-${String(index).padStart(3, '0')}`;
  const message = { id, state: 'completed', input: { content: `提问 ${index}` }, created_at: at, updated_at: at };
  const baseSeq = index * 10;
  const events = [
    { sequence: baseSeq + 1, message_id: id, type: 'running', data: {}, created_at: at },
    ...(receiptState ? [
      { sequence: baseSeq + 2, message_id: id, type: 'tool_call', data: { call_id: 'call-' + index, name: 'management_command', arguments: { operation: 'manager.update', target: { project_id: '101' }, arguments: { prompt: 'x' } } }, created_at: at },
      { sequence: baseSeq + 3, message_id: id, type: 'tool_result', data: { call_id: 'call-' + index, name: 'management_command', result: { id: 'cmd-' + index, operation: 'manager.update', project_id: '101', target: { project_id: '101' }, state: receiptState, updated_at: at } }, created_at: at },
    ] : []),
    { sequence: baseSeq + 4, message_id: id, type: 'reply', data: { text: `回答 ${index}` }, created_at: at },
    { sequence: baseSeq + 5, message_id: id, type: 'done', data: { state: 'completed' }, created_at: at },
  ];
  return { rowid: index, message, events };
}

function setupConversationConsole(responder) {
  const console = loadConsole(['static/app.js', 'static/views.js', 'static/project.js', 'static/management.js'], responder);
  console.run(`
    me = { id: 'u1', csrf_token: 'csrf' };
    var consoleMedia = { matches: false };
    var getSelection = () => null;
    var requestAnimationFrame = fn => { fn(); return 1; };
    var cancelAnimationFrame = () => {};
    renderManagementMarkdown = (node, text) => {
      const p = document.createElement('p');
      p.textContent = text;
      node.replaceChildren(p);
    };
  `);
  return console;
}

async function waitUntil(console, expr, label) {
  for (let tries = 0; tries < 80; tries++) {
    if (console.run(expr)) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('timed out waiting for: ' + label);
}

test('initial load fetches latest page only, upward scroll prepends older history without cursor loss or jump, and retries errors cleanly', async () => {
  const at = '2026-11-23T08:00:00.000Z';
  const conversation = { id: 'c1', scope: 'project:101', title: '长会话', created_at: at, last_activity_at: at };
  const allTurns = Array.from({ length: 35 }, (_, i) => makeTurn(i + 1, {
    receiptState: i + 1 === 35 ? 'succeeded' : i + 1 === 34 ? 'unknown' : null,
  }));
  const latestSequence = allTurns.at(-1).events.at(-1).sequence;
  let failSecondPageOnce = true;
  let holdOlderPage = null;

  const console = setupConversationConsole(async (_method, path) => {
    if (path === '/api/management/query') {
      return [200, { projects: [{ id: '101', full_name: 'acme/alpha', enabled: true, configuration_gaps: [] }], pending_repositories: [] }];
    }
    if (path === '/api/management/conversations') return [200, { conversations: [conversation] }];
    if (path === '/api/management/commands/cmd-34') {
      return [200, { id: 'cmd-34', operation: 'manager.update', project_id: '101', target: { project_id: '101' }, state: 'unknown', updated_at: at }];
    }
    const url = new URL('http://local' + path);
    if (url.pathname === '/api/management/conversations/c1/events') {
      const limit = Number(url.searchParams.get('limit') ?? 15);
      const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null;
      if (before !== null && holdOlderPage) await holdOlderPage.promise;
      if (before === 21 && failSecondPageOnce) {
        failSecondPageOnce = false;
        return [503, { error: 'temporary_unavailable' }];
      }
      const eligible = before === null ? allTurns : allTurns.filter(t => t.rowid < before);
      const slice = eligible.slice(-limit);
      const hasOlder = eligible.length > slice.length;
      return [200, {
        conversation,
        messages: slice.map(t => t.message),
        events: slice.flatMap(t => t.events),
        has_older: hasOlder,
        oldest_cursor: hasOlder ? slice[0].rowid : null,
        latest_sequence: latestSequence,
        title_pending: false,
      }];
    }
    return [404, { error: 'not_found' }];
  });

  console.run(`
    var panel = Object.assign(document.createElement('section'), { isConnected: true });
    var view = renderManagement(panel, '101');
  `);
  await console.run('view');
  await waitUntil(console, `panel.querySelector('.management-status').textContent.startsWith('就绪')`, 'initial history ready');

  // Verify initial load made ONLY one latest-page request (no ?after=0 waterfall) and enabled sending immediately.
  const eventReqsAfterInit = console.requests.filter(r => r.includes('/conversations/c1/events'));
  assert.deepEqual(eventReqsAfterInit, ['GET /api/management/conversations/c1/events?limit=15']);
  assert.equal(console.run(`panel.querySelector('.management-send').disabled`), false);
  assert.equal(console.run(`panel.querySelector('.management-latest').hidden`), true);
  assert.equal(console.run(`panel.querySelector('.management-history-bar').dataset.state`), 'more');
  assert.equal(console.run(`panel.querySelector('.management-history-action').textContent`), '加载更早记录');

  // Terminal receipt (cmd-35) must NOT trigger an extra GET /commands/cmd-35; non-terminal (cmd-34) still re-reads.
  assert.equal(console.requests.some(r => r.includes('/commands/cmd-35')), false, 'terminal historical receipt skips redundant re-read');
  assert.equal(console.requests.some(r => r.includes('/commands/cmd-34')), true, 'non-terminal receipt still refreshes');

  // Check latest 15 turns rendered synchronously (21..35) with their answers.
  const initialUsers = JSON.parse(console.run(`JSON.stringify(panel.querySelectorAll('.management-user p').map(n => n.textContent))`));
  assert.deepEqual(initialUsers, Array.from({ length: 15 }, (_, i) => `提问 ${i + 21}`));
  const initialAnswers = JSON.parse(console.run(`JSON.stringify(panel.querySelectorAll('.management-markdown p').map(n => n.textContent))`));
  assert.deepEqual(initialAnswers, Array.from({ length: 15 }, (_, i) => `回答 ${i + 21}`));

  // Attach deterministic scroll geometry to the fake feed element.
  console.run(`
    var feed = panel.querySelector('.management-feed');
    var scrollPos = 0;
    Object.defineProperty(feed, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(feed, 'scrollHeight', {
      get() {
        const bar = panel.querySelector('.management-history-bar');
        return feed.querySelectorAll('.management-turn').length * 200 + (bar.hidden ? 0 : 40);
      },
      configurable: true
    });
    Object.defineProperty(feed, 'scrollTop', {
      get() { return scrollPos; },
      set(v) { scrollPos = Math.max(0, Math.min(v, Math.max(0, feed.scrollHeight - feed.clientHeight))); },
      configurable: true
    });
    // Start scrolled near bottom, then scroll up to top to trigger first older page (which fails once).
    feed.scrollTop = feed.scrollHeight;
    for (const fn of feed.listeners.scroll || []) fn();
    feed.scrollTop = 40;
    for (const fn of feed.listeners.scroll || []) fn();
  `);

  await waitUntil(console, `panel.querySelector('.management-history-bar').dataset.state === 'error'`, 'older load error state');
  assert.match(console.run(`panel.querySelector('.management-history-text').textContent`), /加载更早记录失败/);
  assert.equal(console.run(`panel.querySelector('.management-send').disabled`), false, 'older load error keeps composer usable');

  // Hold the retry response so we can prove concurrent scroll events never issue duplicate requests.
  holdOlderPage = Promise.withResolvers();
  console.run(`panel.querySelector('.management-history-action').click()`);
  assert.equal(console.run(`panel.querySelector('.management-history-bar').dataset.state`), 'loading');
  // Fire repeated upward scrolls while in flight: must NOT trigger another request.
  console.run(`
    feed.scrollTop = 10;
    for (const fn of feed.listeners.scroll || []) fn();
    feed.scrollTop = 0;
    for (const fn of feed.listeners.scroll || []) fn();
  `);
  const before21Count = console.requests.filter(r => r.includes('before=21')).length;
  assert.equal(before21Count, 2, 'only the failed attempt and the single retry requested before=21');

  // Release page 2 (turns 6..20, all having sequence < latestSequence!): scrollTop must be compensated by 15 * 200 = 3000px.
  const scrollBeforeRelease = console.run(`feed.scrollTop`);
  holdOlderPage.resolve();
  holdOlderPage = null;
  await waitUntil(console, `panel.querySelectorAll('.management-turn').length === 30`, 'page 2 prepended');
  assert.equal(console.run(`feed.scrollTop`), scrollBeforeRelease + 15 * 200, 'scrollTop compensated by exact prepended height');
  assert.equal(console.run(`panel.querySelector('.management-latest').hidden`), true, 'prepending history never triggers unseen latest button');
  assert.equal(console.run(`panel.querySelector('.management-history-bar').dataset.state`), 'more');

  const afterPage2Users = JSON.parse(console.run(`JSON.stringify(panel.querySelectorAll('.management-user p').map(n => n.textContent))`));
  assert.deepEqual(afterPage2Users, Array.from({ length: 30 }, (_, i) => `提问 ${i + 6}`));
  const afterPage2Answers = JSON.parse(console.run(`JSON.stringify(panel.querySelectorAll('.management-markdown p').map(n => n.textContent))`));
  assert.deepEqual(afterPage2Answers, Array.from({ length: 30 }, (_, i) => `回答 ${i + 6}`), 'older events with sequence < live cursor rendered intact');

  // Scroll up again to load the final page (turns 1..5).
  console.run(`
    feed.scrollTop = 30;
    for (const fn of feed.listeners.scroll || []) fn();
  `);
  await waitUntil(console, `panel.querySelectorAll('.management-turn').length === 35`, 'final page prepended');
  assert.equal(console.run(`feed.scrollTop`), 30 + 5 * 200);
  assert.equal(console.run(`panel.querySelector('.management-history-bar').dataset.state`), 'end');
  assert.equal(console.run(`panel.querySelector('.management-history-text').textContent`), '已显示全部历史');
  const allRenderedUsers = JSON.parse(console.run(`JSON.stringify(panel.querySelectorAll('.management-user p').map(n => n.textContent))`));
  assert.deepEqual(allRenderedUsers, Array.from({ length: 35 }, (_, i) => `提问 ${i + 1}`));
});

test('switching conversations while an older history page is in flight discards the stale response', async () => {
  const at = '2026-11-23T08:00:00.000Z';
  const conv1 = { id: 'c1', scope: 'project:101', title: '会话一', created_at: at, last_activity_at: at };
  const conv2 = { id: 'c2', scope: 'project:101', title: '会话二', created_at: at, last_activity_at: at };
  const c1Latest = [makeTurn(20)];
  const c1Older = [makeTurn(10)];
  const c2Latest = [makeTurn(99)];
  const gate = Promise.withResolvers();

  const console = setupConversationConsole(async (_method, path) => {
    if (path === '/api/management/query') {
      return [200, { projects: [{ id: '101', full_name: 'acme/alpha', enabled: true, configuration_gaps: [] }], pending_repositories: [] }];
    }
    if (path === '/api/management/conversations') return [200, { conversations: [conv1, conv2] }];
    if (path === '/api/management/conversations/c1/events?limit=15') {
      return [200, { conversation: conv1, messages: c1Latest.map(t => t.message), events: c1Latest.flatMap(t => t.events), has_older: true, oldest_cursor: 20, latest_sequence: 205, title_pending: false }];
    }
    if (path === '/api/management/conversations/c1/events?before=20&limit=15') {
      await gate.promise;
      return [200, { conversation: conv1, messages: c1Older.map(t => t.message), events: c1Older.flatMap(t => t.events), has_older: false, oldest_cursor: null, latest_sequence: 205, title_pending: false }];
    }
    if (path === '/api/management/conversations/c2/events?limit=15') {
      return [200, { conversation: conv2, messages: c2Latest.map(t => t.message), events: c2Latest.flatMap(t => t.events), has_older: false, oldest_cursor: null, latest_sequence: 995, title_pending: false }];
    }
    return [404, { error: 'not_found' }];
  });

  console.run(`
    var panel = Object.assign(document.createElement('section'), { isConnected: true });
    var view = renderManagement(panel, '101');
  `);
  await console.run('view');
  await waitUntil(console, `panel.querySelectorAll('.management-turn').length === 1 && panel.querySelector('.management-user p').textContent === '提问 20'`, 'conv1 loaded');

  // Start loading older page for c1, then immediately switch to c2 before c1's older page resolves.
  console.run(`panel.querySelector('.management-history-action').click()`);
  console.run(`panel.querySelector('.management-conversation[data-conversation-id=c2]').click()`);
  await waitUntil(console, `panel.querySelector('.management-user p')?.textContent === '提问 99'`, 'conv2 loaded');

  // Now resolve c1's stale older-page response and confirm c2 is completely untouched.
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const users = JSON.parse(console.run(`JSON.stringify(panel.querySelectorAll('.management-user p').map(n => n.textContent))`));
  assert.deepEqual(users, ['提问 99'], 'stale older response from conv1 must never bleed into conv2');
  assert.equal(console.run(`panel.querySelector('.management-history-bar').dataset.state`), 'end');
});

test('incremental ?after= sync after sending or reconnecting never appends unloaded older turns regardless of message order', async () => {
  const at = '2026-11-23T08:00:00.000Z';
  const conversation = { id: 'c1', scope: 'project:101', title: '长会话', created_at: at, last_activity_at: at };
  const allTurns = Array.from({ length: 35 }, (_, i) => makeTurn(i + 1));
  const latestSequence = allTurns.at(-1).events.at(-1).sequence;
  let turn36 = null;
  let returnDescOrder = true;
  let afterCalls = 0;

  const console = setupConversationConsole(async (method, path, body) => {
    if (path === '/api/management/query') {
      return [200, { projects: [{ id: '101', full_name: 'acme/alpha', enabled: true, configuration_gaps: [] }], pending_repositories: [] }];
    }
    if (path === '/api/management/conversations') return [200, { conversations: [conversation] }];
    if (method === 'POST' && path === '/api/management/conversations/c1/messages') {
      turn36 = makeTurn(36);
      turn36.message.input = { content: body.content };
      return [201, { id: turn36.message.id, state: 'completed' }];
    }
    const url = new URL('http://local' + path);
    if (url.pathname === '/api/management/conversations/c1/events') {
      if (url.searchParams.has('limit')) {
        const limit = Number(url.searchParams.get('limit'));
        const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null;
        const eligible = before === null ? allTurns : allTurns.filter(t => t.rowid < before);
        const slice = eligible.slice(-limit);
        const hasOlder = eligible.length > slice.length;
        return [200, {
          conversation,
          messages: slice.map(t => t.message),
          events: slice.flatMap(t => t.events),
          has_older: hasOlder,
          oldest_cursor: hasOlder ? slice[0].rowid : null,
          latest_sequence: latestSequence,
          title_pending: false,
        }];
      }
      afterCalls++;
      const after = Number(url.searchParams.get('after') ?? 0);
      const pool = turn36 ? [...allTurns, turn36] : allTurns;
      const ordered = returnDescOrder ? [...pool].reverse() : pool;
      return [200, {
        conversation,
        messages: ordered.map(t => t.message),
        events: pool.flatMap(t => t.events).filter(e => e.sequence > after),
        has_more: false,
        title_pending: false,
      }];
    }
    return [404, { error: 'not_found' }];
  });

  console.run(`
    var crypto = { randomUUID: () => 'uuid-36' };
    var panel = Object.assign(document.createElement('section'), { isConnected: true });
    var view = renderManagement(panel, '101');
  `);
  await console.run('view');
  await waitUntil(console, `panel.querySelector('.management-status').textContent.startsWith('就绪')`, 'initial latest page loaded');
  assert.equal(console.run(`panel.querySelectorAll('.management-turn').length`), 15);
  assert.equal(console.run(`panel.querySelector('.management-history-bar').dataset.state`), 'more');

  // Submit turn 36 while turns 1..20 are still unloaded AND ?after= returns messages in DESC order.
  console.run(`
    panel.querySelector('textarea').value = '新追问 36';
    panel.querySelector('form.management-input').onsubmit({ preventDefault() {} });
  `);
  await waitUntil(console, `panel.querySelectorAll('.management-turn').length === 16 && panel.querySelector('.management-status').textContent.startsWith('就绪')`, 'turn 36 settled');

  const usersAfterSend = JSON.parse(console.run(`JSON.stringify(panel.querySelectorAll('.management-user p').map(n => n.textContent))`));
  assert.deepEqual(usersAfterSend, [...Array.from({ length: 15 }, (_, i) => `提问 ${i + 21}`), '新追问 36'],
    'unloaded older turns 1..20 must NOT be appended by incremental ?after= sync');
  assert.equal(console.run(`panel.querySelector('.management-history-bar').dataset.state`), 'more', 'has_older stays intact');

  // Repeat incremental sync in ASC order as well (e.g. reconnect path) and confirm no older turns leak in.
  const callsBeforeReconnect = afterCalls;
  assert.ok(callsBeforeReconnect >= 1, 'submit triggered incremental ?after= sync');
  returnDescOrder = false;
  console.run(`panel.querySelector('.management-status-bar button').click()`);
  await waitUntil(console, `true`, 'tick');
  for (let i = 0; i < 50 && afterCalls === callsBeforeReconnect; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(afterCalls > callsBeforeReconnect, 'reconnect triggered incremental ?after= sync');
  await waitUntil(console, `panel.querySelector('.management-status').textContent.startsWith('就绪')`, 'reconnect settled');
  const usersAfterReconnect = JSON.parse(console.run(`JSON.stringify(panel.querySelectorAll('.management-user p').map(n => n.textContent))`));
  assert.deepEqual(usersAfterReconnect, usersAfterSend);

  // Loading older pages afterwards still prepends 6..20 and 1..5 in chronological order before 21..36.
  console.run(`panel.querySelector('.management-history-action').click()`);
  await waitUntil(console, `panel.querySelectorAll('.management-turn').length === 31`, 'page 2 prepended after send');
  console.run(`panel.querySelector('.management-history-action').click()`);
  await waitUntil(console, `panel.querySelectorAll('.management-turn').length === 36`, 'final page prepended after send');
  const allUsers = JSON.parse(console.run(`JSON.stringify(panel.querySelectorAll('.management-user p').map(n => n.textContent))`));
  assert.deepEqual(allUsers, [...Array.from({ length: 35 }, (_, i) => `提问 ${i + 1}`), '新追问 36']);
  assert.equal(console.run(`panel.querySelector('.management-history-bar').dataset.state`), 'end');
});
