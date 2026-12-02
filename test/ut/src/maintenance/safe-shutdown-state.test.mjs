import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Store } from '../../../../dist/storage/database.js';
import { SafeShutdown, readPauseStatus, requestPause, statusKey, requestKey } from '../../../../dist/maintenance/safe-shutdown.js';

const quiet = { log: () => {} };
const fixture = t => { const store = new Store(':memory:', randomBytes(32)); t.after(() => store.close()); return store; };

test('a pause closes admission, waits for the work it is given, and reports what paused', t => {
  const store = fixture(t), pause = new SafeShutdown(quiet); t.after(() => pause.reset());
  pause.attach(store, 60_000);
  let work = [{ kind: 'task', id: 't1', detail: 'model' }, { kind: 'task', id: 't2' }];
  pause.provide('engine', () => work);
  assert.equal(pause.pausing, false);
  const started = pause.begin({ waitMs: 60_000, by: 'test' });
  assert.equal(pause.pausing, true);
  assert.equal(started.state, 'pausing');
  assert.deepEqual(readPauseStatus(store).working.map(w => w.id), ['t1', 't2']);
  work = [work[1]]; pause.noted({ kind: 'task', id: 't1' }); pause.tick();
  assert.equal(readPauseStatus(store).state, 'pausing');
  work = []; pause.noted({ kind: 'task', id: 't2' }); pause.tick();
  const status = readPauseStatus(store);
  assert.equal(status.state, 'paused');
  assert.deepEqual(status.paused.map(p => p.id), ['t1', 't2']);
  // Admission stays closed after everything paused: only the next process, or a lifted pause, starts work again.
  assert.equal(pause.pausing, true);
});

test('at the limit the waiting runs are cut, and what still works is reported as not paused', async t => {
  const store = fixture(t), pause = new SafeShutdown({ ...quiet, graceMs: 1000 }); t.after(() => pause.reset());
  pause.attach(store, 60_000);
  pause.provide('engine', () => [{ kind: 'task', id: 'long', detail: 'running npm test' }]);
  let cuts = 0; pause.onLimit(() => cuts++);
  const { requested_at } = pause.begin({ waitMs: 1000, by: 'test' });
  pause.tick(requested_at + 500); assert.equal(cuts, 0);
  pause.tick(requested_at + 1000); assert.equal(cuts, 1);
  pause.tick(requested_at + 1500); assert.equal(readPauseStatus(store).state, 'pausing');
  const settled = pause.settled();
  pause.tick(requested_at + 2100);
  assert.equal(await settled, 'timed_out');
  const status = readPauseStatus(store);
  assert.equal(status.state, 'timed_out');
  assert.deepEqual(status.working.map(w => [w.id, w.detail]), [['long', 'running npm test']]);
  assert.equal(cuts, 1, 'a run is cut once');
  // A run that registers after the limit is cut at once.
  pause.onLimit(() => cuts++); await new Promise(resolve => queueMicrotask(resolve));
  assert.equal(cuts, 2);
});

test('requests come through their own row; a cancel lifts the pause and wakes the listeners', t => {
  const store = fixture(t), pause = new SafeShutdown(quiet); t.after(() => pause.reset());
  pause.attach(store, 60_000);
  pause.provide('engine', () => [{ kind: 'task', id: 'busy' }]);
  let resumed = 0; pause.onResume(() => resumed++);
  const request = requestPause(store, { action: 'pause', wait_ms: 120_000, by: 'cli' });
  pause.tick();
  const status = readPauseStatus(store);
  assert.deepEqual([status.id, status.state, status.by, status.deadline - status.requested_at], [request.id, 'pausing', 'cli', 120_000]);
  // The same request is not taken twice; a second pause request while one is on keeps the first one's limit.
  pause.tick(); assert.equal(readPauseStatus(store).id, request.id);
  const cancel = requestPause(store, { action: 'cancel', by: 'cli' });
  pause.tick();
  assert.equal(pause.pausing, false);
  assert.equal(resumed, 1);
  assert.deepEqual([readPauseStatus(store).state, readPauseStatus(store).cancel_request], ['cancelled', cancel.id]);
});

test('a new process never starts paused: it closes the old status and ignores a request older than itself', t => {
  const store = fixture(t);
  store.run('INSERT INTO settings VALUES(?,?)', statusKey, JSON.stringify({ id: 'old', state: 'paused', by: 'cli', paused: [{ kind: 'task', id: 't' }], working: [] }));
  store.run('INSERT INTO settings VALUES(?,?)', requestKey, JSON.stringify({ id: 'stale', action: 'pause', by: 'cli', at: Date.now() - 60_000 }));
  const lines = [], pause = new SafeShutdown({ log: line => lines.push(line) }); t.after(() => pause.reset());
  pause.attach(store, 60_000); pause.tick();
  assert.equal(pause.pausing, false);
  assert.deepEqual([readPauseStatus(store).id, readPauseStatus(store).state], ['old', 'ended']);
  assert.match(lines.join('\n'), /previous pause old \(paused, by cli\) ended by start-up: 1 paused/);
});

test('a process the deploy never replaced lifts its own pause after the release interval', t => {
  const store = fixture(t), pause = new SafeShutdown({ ...quiet, releaseAfterMs: 5000 }); t.after(() => pause.reset());
  pause.attach(store, 60_000);
  pause.provide('engine', () => []);
  const { requested_at } = pause.begin({ waitMs: 60_000, by: 'cli' });
  assert.equal(readPauseStatus(store).state, 'paused');
  const finished = readPauseStatus(store).finished_at;
  pause.tick(finished + 4000); assert.equal(pause.pausing, true);
  pause.tick(finished + 5000);
  assert.equal(pause.pausing, false);
  assert.match(readPauseStatus(store).reason, /not_replaced/);
  assert.ok(requested_at <= finished);
});

test('a work source that fails counts as still working, so a broken report never reads as everything paused', t => {
  const store = fixture(t), lines = [], pause = new SafeShutdown({ log: line => lines.push(line) }); t.after(() => pause.reset());
  pause.attach(store, 60_000);
  let broken = true;
  pause.provide('engine', () => { if (broken) throw new Error('no such column: active_role'); return []; });
  pause.begin({ waitMs: 60_000, by: 'test' });
  const status = readPauseStatus(store);
  assert.equal(status.state, 'pausing');
  assert.deepEqual(status.working.map(w => [w.kind, w.id]), [['source_error', 'engine']]);
  assert.match(lines.join('\n'), /work source engine failed: no such column: active_role/);
  broken = false; pause.tick();
  assert.equal(readPauseStatus(store).state, 'paused');
});
