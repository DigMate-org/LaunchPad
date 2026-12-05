import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../../../dist/storage/database.js';
import { dispatchPayloads, dispatchUpdateData, dispatchUpdateRef } from '../../../../dist/storage/dispatch-payloads.js';
import { deliveryBody, writeDeliveryBody } from '../../../../dist/storage/webhook-bodies.js';
import { PayloadMigration, migrationKey } from '../../../../dist/storage/migration.js';
import { RetentionCleanup, saveRetention } from '../../../../dist/storage/retention.js';
import { storedInput, taskInput } from '../../../../dist/storage/payloads.js';
import { continuations, dispatchContext, recordEvent } from '../../../../dist/dispatch/store.js';
import { roundUpdatesAfter } from '../../../../dist/review/sessions.js';

const received = '2026-11-01T00:00:00.000Z';
const body = { action: 'created', issue: { number: 12, body: 'ORIGINAL_ISSUE '.repeat(300) },
  comment: { id: 42, body: 'ORIGINAL_COMMENT '.repeat(300) }, repository: { id: 101, full_name: 'owner/project' } };
const trigger = { reason: 'mentioned', actor: 'member' };
const enrich = { ...body, trigger, pull_request: { number: 12, body: 'LIVE_PR '.repeat(300) } };
const synthetic = { wake_type: 'pull_request.conflicted', reason: 'conflict', summary: 'SYNTHETIC '.repeat(300) };
const merge = { key: 'join', data: { ...trigger, object: body.issue, comment: body.comment }, trigger, kinds: ['review.pr'] };
const option = (id, input, delivery = 'archived') => ({ id, title: id, work: 'reply',
  spec: { type: 'generic', number: 12, delivery, input } });
const options = [option('whole', body), option('enriched', enrich), option('synthetic', synthetic)];

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-payloads-'));
  const store = new Store(join(dir, 'control.sqlite'), Buffer.alloc(32, 3));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','now')");
  store.run("INSERT INTO repositories VALUES('101','owner/project','10','a')");
  store.run("INSERT INTO policies(repository_id,enabled,capability_ceiling) VALUES('101',1,'comment')");
  return store;
}

async function archive(store, id = 'archived') {
  const buffer = Buffer.from(JSON.stringify(body, null, 1));
  const file = await writeDeliveryBody(store, '101', id, buffer);
  store.run(`INSERT INTO deliveries(id,account_id,repository_id,delivery_id,event,route,status,duplicate,received_at,
    http_status,request_headers,payload,body_complete,response,payload_ref,payload_sha256,payload_bytes)
    VALUES(?,'a','101',?,'issue_comment','issue_comment.created','accepted',0,?,200,'{}',x'',1,'{}',?,?,?)`,
    id, 'github-' + id, received, file.ref, file.sha256, file.bytes);
  return file;
}

const eventRow = (store, key) => store.get('SELECT * FROM dispatch_events WHERE event_key=?', key);
function saveLegacy(store, key, delivery, list, data) {
  store.run(`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,delivery_id,summary,facts,options,merge,created_at)
    VALUES(?,'101',?,'pull_request.mention','github','pr',12,?,'Fixture','{}',?,?,?)`,
    key, key, delivery, JSON.stringify(list), data && JSON.stringify(data), received);
}

test('new dispatch options and merge documents keep references and restore the same values', async t => {
  const store = fixture(t);
  await archive(store);
  const event = { repositoryId: '101', key: 'new', type: 'pull_request.mention', source: 'github', delivery: 'archived',
    object: { type: 'pr', number: 12 }, summary: 'Fixture', facts: {}, options, merge };
  assert.equal(recordEvent(store, event), 1);
  const row = eventRow(store, 'new'), storedOptions = JSON.parse(row.options), storedMerge = JSON.parse(row.merge);
  assert.deepEqual(storedOptions[0].spec.input_ref, { $dispatchDelivery: 'archived' });
  assert.equal(storedOptions[1].spec.input_ref.$dispatchDelivery, 'archived');
  assert.match(storedOptions[1].spec.input_ref.extra, /^[a-f0-9]{64}$/);
  assert.match(storedOptions[2].spec.input_ref.$dispatchBlob, /^[a-f0-9]{64}$/);
  assert.equal(storedMerge.data_ref.aliases.object, 'issue');
  assert.equal(storedMerge.data_ref.$dispatchDelivery, 'archived');
  assert.doesNotMatch(row.options + row.merge, /ORIGINAL_ISSUE|ORIGINAL_COMMENT|LIVE_PR|SYNTHETIC/);
  assert.deepEqual(dispatchPayloads(store, row).options(), options);
  assert.deepEqual(dispatchPayloads(store, row).merge(), merge);
  assert.deepEqual(dispatchContext(store, row).options, options);
  assert.equal(recordEvent(store, event), 0);
  assert.equal(store.get('SELECT count(*) n FROM dispatch_events').n, 1);
});

test('batched migration preserves option and merge readers and SQL metadata with or without a delivery', async t => {
  const store = fixture(t);
  await archive(store);
  saveLegacy(store, 'old', 'archived', options, merge);
  saveLegacy(store, 'missing', 'missing', [option('old', body, 'missing')], { ...merge, key: 'missing' });
  saveLegacy(store, 'partial', null, [], null);
  const view = () => ['old', 'missing', 'partial'].map(key => {
    const row = eventRow(store, key), payloads = dispatchPayloads(store, row);
    return [payloads.options(), payloads.merge(), dispatchContext(store, row).options, continuations(store, row)];
  });
  const sql = () => store.all(`SELECT e.event_key,e.object_number,e.delivery_id,d.status, o.key AS ordinal,
    json_extract(o.value,'$.id') AS option_id,json_extract(o.value,'$.work') AS work,
    json_extract(o.value,'$.spec.delivery') AS source_delivery,
    json_extract(e.merge,'$.key') AS merge_key,json_extract(e.merge,'$.kinds[0]') AS merge_kind
    FROM dispatch_events e LEFT JOIN deliveries d ON d.id=e.delivery_id LEFT JOIN json_each(e.options) o
    ORDER BY e.rowid,o.key`);
  const before = view(), metadata = sql();
  const migration = new PayloadMigration(store, { pauseMs: 1, idleMs: 60_000 });
  const phase = () => JSON.parse(store.get('SELECT value FROM settings WHERE key=?', migrationKey)?.value ?? '{}').phases?.dispatch_event_payloads;
  migration.start();
  try {
    for (let i = 0; i < 1000 && !phase()?.finished_at; i++) await new Promise(resolve => setTimeout(resolve, 10));
  } finally { await migration.stop(); }
  assert.ok(phase()?.finished_at);
  assert.deepEqual([phase().migrated, phase().failed], [2, 0]);
  assert.ok(phase().bytes > 20_000);
  assert.deepEqual(view(), before);
  assert.deepEqual(sql(), metadata);
  assert.match(JSON.parse(eventRow(store, 'missing').options)[0].spec.input_ref.$dispatchBlob, /^[a-f0-9]{64}$/);
});

test('review updates and task wake events reuse merge data across webhook expiry', async t => {
  const store = fixture(t), file = await archive(store);
  const projectedFile = await archive(store, 'projected');
  const event = { repositoryId: '101', key: 'dispatch', type: 'pull_request.mention', source: 'github', delivery: 'archived',
    object: { type: 'pr', number: 12 }, summary: 'Fixture', facts: {}, options, merge };
  recordEvent(store, event);
  recordEvent(store, { ...event, key: 'projected-dispatch', delivery: 'projected',
    options: [option('piece', { issue: body.issue, trigger }, 'projected')], merge: null });
  const row = eventRow(store, 'dispatch'), wakeRef = dispatchUpdateRef(store, row.id), updateRef = { ...wakeRef, at: received };
  const wakeInput = storedInput(store, { wake_events: [wakeRef] }, '101');
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','101','task.request','queued','Fixture',?)", wakeInput);
  store.run("INSERT INTO review_updates(task_id,event_key,data) VALUES('t','update',?)", JSON.stringify({ ...merge.data, at: received }));
  const task = store.get("SELECT * FROM tasks WHERE id='t'");
  const inlineUpdates = roundUpdatesAfter(store, task, 0);
  store.run("UPDATE review_updates SET data=? WHERE task_id='t' AND event_key='update'", JSON.stringify(updateRef));
  assert.deepEqual(roundUpdatesAfter(store, task, 0), inlineUpdates);
  const read = () => {
    const current = eventRow(store, 'dispatch'), payloads = dispatchPayloads(store, current);
    return [payloads.options(), payloads.merge(), roundUpdatesAfter(store, task, 0),
      dispatchUpdateData(store, JSON.stringify(updateRef)), taskInput(store, wakeInput)];
  };
  const before = read();
  assert.deepEqual(before[3], { ...merge.data, at: received });
  assert.deepEqual(before[4].wake_events, [merge.data]);
  assert.equal(storedInput(store, before[4], '101'), wakeInput);
  assert.doesNotMatch(wakeInput, /ORIGINAL_COMMENT/);
  const forged = { $dispatchMerge: row.id };
  assert.deepEqual(taskInput(store, JSON.stringify({ wake_events: [forged] })).wake_events, [forged]);

  assert.equal(existsSync(join(store.webhookBodiesDir, file.ref)), true);
  saveRetention(store, 'admin', { webhook_payload_days: 7 });
  const cleanup = await new RetentionCleanup(store, undefined, { now: () => Date.parse('2026-12-02T00:00:00Z'), pauseMs: 0 }).run();
  assert.deepEqual(cleanup.deliveries, { count: 2, bytes: file.bytes + projectedFile.bytes, failed: 0 });
  const delivery = store.get("SELECT * FROM deliveries WHERE id='archived'");
  assert.ok(delivery.payload_removed_at && delivery.dispatch_payload_sha256);
  assert.equal(deliveryBody(store, delivery).length, 0, 'expired webhook API body stays expired');
  assert.equal(existsSync(join(store.webhookBodiesDir, file.ref)), false);
  assert.deepEqual(read(), before);
  const projected = store.get("SELECT dispatch_payload_sha256 FROM deliveries WHERE id='projected'");
  assert.deepEqual(store.trajectories.getBlob(projected.dispatch_payload_sha256), { issue: body.issue });
  assert.deepEqual(dispatchPayloads(store, eventRow(store, 'projected-dispatch')).options()[0].spec.input, { issue: body.issue, trigger });
});
