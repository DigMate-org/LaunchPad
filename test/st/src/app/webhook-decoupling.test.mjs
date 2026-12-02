import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { channelFixture, envelope, post as postFeishu } from '../../../fixtures/channel-fixture.mjs';
import { Store } from '../../../../dist/storage/database.js';
import { deleteProjectRecords } from '../../../../dist/projects/removal.js';
import { RetentionCleanup } from '../../../../dist/storage/retention.js';
import { safeShutdown } from '../../../../dist/maintenance/safe-shutdown.js';
import { channelStorage } from '../../../../dist/channels/storage.js';
import { ChannelTurnMessages } from '../../../../dist/channels/turn-messages.js';
import { classifyProcessingError } from '../../../../dist/app/webhook-processor.js';
import { DeliveryBodyError } from '../../../../dist/storage/webhook-bodies.js';
import { dispatchPayloads } from '../../../../dist/storage/dispatch-payloads.js';
import { TaskError } from '../../../../dist/agent/common.js';
import { HttpError } from '../../../../dist/core/security.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('#1402 GitHub webhook accepts HTTP 200 without awaiting slow GitHub preflight and processes repos in parallel', async t => {
  const prReadStarted = deferred();
  const releasePrRead = deferred();
  const pull = {
    id: 700,
    number: 7,
    state: 'open',
    draft: false,
    title: 'Blocked preflight PR',
    head: { sha: 'b'.repeat(40), ref: 'feat', repo: { id: 101 } },
    base: { ref: 'main', repo: { id: 101 } },
  };
  const github = createServer((req, res) => {
    const path = new URL(req.url, 'http://fake').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (path.endsWith('/installation')) {
      return res.end(JSON.stringify({ id: 9, account: { id: 10 }, permissions: { pull_requests: 'write', contents: 'write' } }));
    }
    if (path.endsWith('/access_tokens')) return res.end(JSON.stringify({ token: 'gh-tok' }));
    if (path === '/repositories/101') return res.end(JSON.stringify({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' }));
    if (path.endsWith('/pulls/7')) {
      prReadStarted.resolve();
      void releasePrRead.promise.then(() => res.end(JSON.stringify(pull)));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections?.(); }));

  const h = await harness(t, undefined, { githubUrl: `http://127.0.0.1:${github.address().port}`, maxBodyBytes: 64 * 1024 });
  const { admin } = await setup(h);
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const a = await account(admin, { type: 'github_app', app_id: '1', private_key: pem, token: undefined });
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });
  await admin('/api/repositories/202/policy', 'PATCH', { review_enabled: true });

  // Open PR #7 first and mark its review succeeded so the follow-up mention needs GET /pulls/7 preflight.
  const openPayload = { repository: { id: 101 }, action: 'opened',
    pull_request: { ...pull, body: 'Archived PR body. '.repeat(256), head: { sha: 'a'.repeat(40), ref: 'feat', repo: { id: 101 } } } };
  const openPr = await h.hook(
    a.path,
    a.secret,
    'pr-7-open',
    openPayload,
    { 'X-GitHub-Event': 'pull_request' },
  );
  assert.equal(openPr.status, 200);
  assert.equal(openPr.value.tasks_created, 1);
  const openedEvent = h.store.get("SELECT * FROM dispatch_events WHERE delivery_id=? AND type='pull_request.opened'", openPr.value.record_id);
  const storedOption = JSON.parse(openedEvent.options).find(o => o.id === 'review');
  assert.deepEqual(storedOption.spec.input_ref, { $dispatchDelivery: openPr.value.record_id });
  assert.equal(storedOption.spec.input, undefined);
  assert.deepEqual(dispatchPayloads(h.store, openedEvent).options().find(o => o.id === 'review').spec.input, openPayload);
  const openedTaskId = h.store.get("SELECT id FROM tasks WHERE repository_id='101'").id;
  h.store.run("UPDATE tasks SET status='succeeded' WHERE id=?", openedTaskId);

  // Send PR mention comment while GET /pulls/7 is blocked indefinitely; HTTP 200 must return immediately.
  const mentionPayload = {
    repository: { id: 101 },
    action: 'created',
    sender: { type: 'User' },
    issue: { number: 7, state: 'open', pull_request: { url: 'https://api.github.invalid/repos/fixture/project-101/pulls/7' } },
    comment: { id: 901, body: '@Agent-CI-Infra-Bot please review', html_url: 'https://github.invalid/issue/7#issuecomment-901' },
  };
  let accepted;
  try {
    accepted = await h.hookAsync(a.path, a.secret, 'pr-7-mention', mentionPayload, { 'X-GitHub-Event': 'issue_comment' });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.value.ok, true);
    assert.equal(accepted.value.accepted, true);
    assert.equal(accepted.value.queued, true);
    assert.equal(accepted.value.duplicate, false);

    // Background processor enters the GitHub preflight while HTTP 200 already succeeded.
    await prReadStarted.promise;
    const inboxWhileBlocked = h.store.get('SELECT state FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id);
    assert.equal(inboxWhileBlocked.state, 'processing');
    const eventsWhileBlocked = (await admin('/api/events?repository_id=101')).value.events;
    assert.equal(eventsWhileBlocked.find(e => e.id === accepted.value.record_id).processing_result, 'queued');

    // While repo 101 is blocked on external GitHub I/O, repo 202's webhook still processes end-to-end without waiting.
    const repo202 = await h.hook(
      a.path,
      a.secret,
      'repo-202-open',
      { repository: { id: 202, full_name: 'fixture/project-202' }, action: 'opened', issue: { number: 5, title: 'Independent repo' } },
    );
    assert.equal(repo202.status, 200);
    assert.equal(repo202.value.tasks_created, 1);
  } finally {
    releasePrRead.resolve();
  }
  const settled = await h.webhooks.waitFor(accepted.value.record_id);
  assert.equal(settled.state, 'completed');
  assert.equal(h.store.get('SELECT status FROM tasks WHERE id=?', openedTaskId).status, 'queued');
});

test('#1402 crash recovery replays webhook_inbox rows interrupted in processing state across restart', async t => {
  let automatic = false;
  const h = await harness(t, undefined, () => ({ webhooks: { automatic } }));
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });

  const accepted = await h.hookAsync(a.path, a.secret, 'crash-delivery', {
    repository: { id: 101, full_name: 'fixture/project-101' },
    action: 'opened',
    issue: { number: 19, title: 'Survives process crash' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.value.queued, true);
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 0);

  // Simulate SIGKILL after a previous process claimed the inbox row into 'processing'.
  h.store.run("UPDATE webhook_inbox SET state='processing' WHERE delivery_record_id=?", accepted.value.record_id);
  await h.stop();

  automatic = true;
  await h.start();
  const recovered = await h.webhooks.waitFor(accepted.value.record_id);
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.response.tasks_created, 1);
  assert.equal(h.store.get('SELECT count(*) n FROM tasks WHERE source_delivery_id=?', accepted.value.record_id).n, 1);
});

test('#1402 corrupt externalized delivery body marks webhook_inbox failed without infinite retry and reports processing_failed', async t => {
  const h = await harness(t, undefined, { maxBodyBytes: 64 * 1024, webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });

  const largePayload = {
    repository: { id: 101, full_name: 'fixture/project-101' },
    action: 'opened',
    issue: { number: 23, title: 'Large body', body: 'X'.repeat(4096) },
  };
  const accepted = await h.hookAsync(a.path, a.secret, 'corrupt-large', largePayload);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.value.queued, true);
  const row = h.store.get('SELECT payload_ref FROM deliveries WHERE id=?', accepted.value.record_id);
  assert.ok(row.payload_ref, 'payload > 2 KiB should be stored in webhook-bodies directory');

  // Corrupt the externalized body file before WebhookProcessor reads it.
  writeFileSync(join(h.store.webhookBodiesDir, row.payload_ref), Buffer.from('corrupted-bytes'));
  h.webhooks.start();
  const failed = await h.webhooks.waitFor(accepted.value.record_id);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.last_error, 'delivery_body_corrupt');

  const events = (await admin('/api/events?repository_id=101')).value.events;
  assert.equal(events.find(e => e.id === accepted.value.record_id).processing_result, 'processing_failed');
});

test('#1402 instant fail-closed security revocations take effect before HTTP 200 and rejections never enqueue inbox rows', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  h.store.run("UPDATE installed_repositories SET private=0 WHERE repository_id='101'");

  // Seed a GitHub-derived identity, grant, and active session for actor 777.
  const now = Date.now();
  h.store.run("INSERT INTO principals(id,kind,active,authorization_revision) VALUES('p-777','human',1,1)");
  h.store.run(
    `INSERT INTO external_identities(id,principal_id,provider,host,connector,external_tenant,external_actor,display_name,status,verified_at)
     VALUES('id-777','p-777','github','github.com','oauth','','777','alice','active',?)`,
    now,
  );
  h.store.run(
    `INSERT INTO scoped_grants(id,principal_id,project_id,scope,role,capabilities,source,policy,evidence,verified_at)
     VALUES('g-777','p-777','101','project','member','["tasks.read"]','github_derived','{}','{}',?)`,
    now,
  );
  const adminUserId = h.store.get("SELECT id FROM users WHERE username='administrator'").id;
  h.store.run(
    `INSERT INTO sessions(token_hash,user_id,csrf,expires_at,identity_id)
     VALUES('tok-777',?,'csrf-777',?,'id-777')`,
    adminUserId,
    now + 3600_000,
  );

  // Even with WebhookProcessor stopped, privatized repository and revoked authorization take effect synchronously.
  const privatized = await h.hookAsync(
    a.path,
    a.secret,
    'privatized-101',
    { action: 'privatized', repository: { id: 101, full_name: 'fixture/project-101', private: true } },
    { 'X-GitHub-Event': 'repository' },
  );
  assert.equal(privatized.status, 200);
  assert.equal(h.store.get("SELECT private FROM installed_repositories WHERE repository_id='101'").private, 1);

  const revoked = await h.hookAsync(
    a.path,
    a.secret,
    'auth-revoked-777',
    { action: 'revoked', sender: { id: 777, login: 'alice' } },
    { 'X-GitHub-Event': 'github_app_authorization' },
  );
  assert.equal(revoked.status, 200);
  assert.equal(h.store.get("SELECT status FROM external_identities WHERE id='id-777'").status, 'revoked');
  assert.ok(h.store.get("SELECT revoked_at FROM scoped_grants WHERE id='g-777'").revoked_at);
  assert.equal(h.store.get("SELECT count(*) n FROM sessions WHERE identity_id='id-777'").n, 0);

  // Rejected deliveries (401, 400, 404, 413) never enqueue webhook_inbox rows.
  const beforeInbox = h.store.get('SELECT count(*) n FROM webhook_inbox').n;
  assert.equal((await h.hookAsync(a.path, 'wrong-secret', 'bad-sig', { repository: { id: 101 } })).status, 401);
  assert.equal((await h.hookAsync(a.path, a.secret, 'bad-json', '{not-json')).status, 400);
  assert.equal((await h.hookAsync('/hooks/github/' + 'a'.repeat(48) + '/' + 'b'.repeat(48), a.secret, 'missing-ep', {})).status, 404);
  assert.equal((await h.hookAsync(a.path, a.secret, 'too-big', 'z'.repeat(4096))).status, 413);
  assert.equal(h.store.get('SELECT count(*) n FROM webhook_inbox').n, beforeInbox);
});

test('#1402 SafeShutdown pauses new webhook_inbox claims while still accepting HTTP 200 and resumes on cancel', async t => {
  t.after(() => safeShutdown.reset());
  const h = await harness(t);
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });

  safeShutdown.attach(h.store, 60_000);
  safeShutdown.begin({ by: 'test', waitMs: 60_000 });
  assert.equal(safeShutdown.current.state, 'paused');

  // Inbound webhook acceptance still commits HTTP 200 while paused, leaving processing queued.
  const accepted = await h.hookAsync(a.path, a.secret, 'during-pause', {
    repository: { id: 101, full_name: 'fixture/project-101' },
    action: 'opened',
    issue: { number: 31, title: 'Arrived during safe shutdown' },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.value.queued, true);
  assert.equal(h.webhooks.tick(), 0, 'WebhookProcessor must not claim pending rows while safeShutdown is pausing');
  assert.equal(h.store.get('SELECT state FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id).state, 'pending');
  assert.equal(h.store.get('SELECT count(*) n FROM tasks').n, 0);

  // Lifting the pause wakes WebhookProcessor via safeShutdown.onResume() and processes the queued delivery.
  safeShutdown.cancel('test');
  const settled = await h.webhooks.waitFor(accepted.value.record_id);
  assert.equal(settled.state, 'completed');
  assert.equal(settled.response.tasks_created, 1);
});

test('#1402 RetentionCleanup protects pending webhook_inbox delivery bodies, prunes old terminal rows, and ProjectRemoval cleans webhook_inbox', async t => {
  const h = await harness(t, undefined, { maxBodyBytes: 64 * 1024, webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');

  const makePayload = (repoId, number) => ({
    repository: { id: Number(repoId), full_name: `fixture/project-${repoId}` },
    action: 'opened',
    issue: { number, title: `Retention ${number}`, body: 'R'.repeat(4096) },
  });

  const pendingDelivery = await h.hookAsync(a.path, a.secret, 'ret-pending', makePayload('101', 1));
  const completedDelivery = await h.hookAsync(a.path, a.secret, 'ret-done', makePayload('202', 2));
  assert.equal(pendingDelivery.status, 200);
  assert.equal(completedDelivery.status, 200);

  // Process only 202's delivery, leaving 101's pending in webhook_inbox.
  const oldIso = new Date(Date.now() - 40 * 24 * 3600_000).toISOString();
  const oldMs = Date.now() - 40 * 24 * 3600_000;
  h.store.run("UPDATE webhook_inbox SET state='completed', updated_at=? WHERE delivery_record_id=?", oldMs, completedDelivery.value.record_id);
  h.store.run('UPDATE deliveries SET received_at=? WHERE id IN (?,?)', oldIso, pendingDelivery.value.record_id, completedDelivery.value.record_id);

  await admin('/api/storage/retention', 'PUT', { webhook_payload_days: 7 });
  const retention = new RetentionCleanup(h.store, undefined, { batch: 50, pauseMs: 1 });
  const summary = await retention.run();
  assert.equal(summary.webhook_inbox.count, 1, 'old completed webhook_inbox row should be pruned');

  // Pending inbox row's body must remain intact; completed old row's body must be cleared and inbox row removed.
  const kept = h.store.get('SELECT payload_ref,payload_removed_at FROM deliveries WHERE id=?', pendingDelivery.value.record_id);
  assert.ok(kept.payload_ref && kept.payload_removed_at === null, 'pending webhook_inbox delivery body must not be stripped');
  const cleared = h.store.get('SELECT payload_ref,payload_removed_at FROM deliveries WHERE id=?', completedDelivery.value.record_id);
  assert.equal(cleared.payload_ref, null);
  assert.ok(cleared.payload_removed_at);
  assert.equal(h.store.get('SELECT count(*) n FROM webhook_inbox WHERE delivery_record_id=?', completedDelivery.value.record_id).n, 0);
  assert.equal(h.store.get('SELECT count(*) n FROM webhook_inbox WHERE delivery_record_id=?', pendingDelivery.value.record_id).n, 1);

  // ProjectRemoval deletes pending webhook_inbox rows for project 101 without FK errors, and allows clean re-activation.
  h.store.transaction(() => deleteProjectRecords(h.store, '101', { files: true }));
  assert.equal(h.store.get("SELECT count(*) n FROM webhook_inbox WHERE repository_id='101'").n, 0);
  await repository(admin, a.id, '101');
  assert.ok(h.store.get("SELECT id FROM repositories WHERE id='101'"));
});

test('#1402 inbox hot paths use indexes and Feishu accepts while outbound APIs are blocked', async t => {
  const store = new Store(':memory:', randomBytes(32));
  t.after(() => store.close());
  channelStorage(store);
  new ChannelTurnMessages(store);

  const plan = sql => store.all('EXPLAIN QUERY PLAN ' + sql).map(r => String(r.detail)).join(' | ');

  // webhook_inbox hot queries must use dedicated partial indexes without temp sorts or full table scans.
  const whHeads = plan("SELECT queue_key, MIN(seq) AS head_seq FROM webhook_inbox WHERE state='pending' GROUP BY queue_key");
  assert.match(whHeads, /USING COVERING INDEX webhook_inbox_queue_fifo/, whHeads);
  assert.doesNotMatch(whHeads, /TEMP B-TREE/, whHeads);

  const whFifoGuard = plan("SELECT 1 FROM webhook_inbox WHERE state='pending' AND queue_key='repo:101' AND seq<10 LIMIT 1");
  assert.match(whFifoGuard, /SEARCH webhook_inbox USING COVERING INDEX webhook_inbox_queue_fifo/, whFifoGuard);

  const whProcGuard = plan("SELECT 1 FROM webhook_inbox WHERE state='processing' AND queue_key='repo:101' LIMIT 1");
  assert.match(whProcGuard, /SEARCH webhook_inbox USING COVERING INDEX webhook_inbox_processing/, whProcGuard);

  const whRetPending = plan("SELECT delivery_record_id FROM webhook_inbox WHERE state='pending'");
  assert.match(whRetPending, /USING COVERING INDEX webhook_inbox_queue_fifo/, whRetPending);

  const whRecover = plan("SELECT delivery_record_id FROM webhook_inbox WHERE state='processing'");
  assert.match(whRecover, /USING COVERING INDEX webhook_inbox_processing/, whRecover);

  const whRepo = plan("SELECT delivery_record_id FROM webhook_inbox WHERE repository_id='101'");
  assert.match(whRepo, /USING (?:COVERING )?INDEX webhook_inbox_repository/, whRepo);

  const whPrune = plan("SELECT seq FROM webhook_inbox WHERE state IN ('completed','failed') AND updated_at<1000 ORDER BY updated_at, seq LIMIT 500");
  assert.match(whPrune, /USING (?:COVERING )?INDEX webhook_inbox_terminal/, whPrune);
  assert.doesNotMatch(whPrune, /TEMP B-TREE/, whPrune);

  // Feishu channel_inbox hot queries: active tick, unique dedup lookups, and recovery lookup.
  const fsActive = plan("SELECT * FROM channel_inbox WHERE state IN ('queued','submitted') ORDER BY created_at, rowid LIMIT 50");
  assert.match(fsActive, /USING INDEX channel_inbox_active/, fsActive);
  assert.doesNotMatch(fsActive, /TEMP B-TREE/, fsActive);

  const fsEventDedup = plan("SELECT id,state FROM channel_inbox WHERE connector_id='c1' AND event_id='e1'");
  assert.match(fsEventDedup, /SEARCH channel_inbox USING INDEX sqlite_autoindex_channel_inbox_\d+ \(connector_id=\? AND event_id=\?\)/, fsEventDedup);

  const fsKeyDedup = plan("SELECT id,state FROM channel_inbox WHERE connector_id='c1' AND dedup_key='message:m1'");
  assert.match(fsKeyDedup, /SEARCH channel_inbox USING INDEX sqlite_autoindex_channel_inbox_\d+ \(connector_id=\? AND dedup_key=\?\)/, fsKeyDedup);

  const fsRecoverChat = plan("SELECT 1 FROM channel_inbox WHERE chat_ref='chat1' AND dedup_key='message:m1'");
  assert.match(fsRecoverChat, /SEARCH channel_inbox USING INDEX channel_inbox_chat_pending/, fsRecoverChat);

  // Verify Feishu inbound HTTP acceptance returns HTTP 200 immediately even while outbound Feishu APIs are blocked.
  const f = await channelFixture(t);
  const blockOutbound = deferred();
  try {
    f.wire.state.authGate = blockOutbound.promise;
    f.wire.state.profileGate = blockOutbound.promise;
    const sentBefore = f.wire.sent.length;
    const accepted = await postFeishu(f.h, f.id, envelope('测试快速入站确认'), { signal: AbortSignal.timeout(5000) });
    assert.equal(accepted.status, 200);
    assert.ok(accepted.value.operation_id);
    assert.equal(f.wire.sent.length, sentBefore, 'Feishu inbound acceptance must acknowledge without sending outbound messages');
    // The inbox consumer can start authentication before the client observes HTTP 200.
    // The gate guarantees authentication has not returned when the delivery is acknowledged.
    // Duplicate delivery returns duplicate: true via indexed lookup.
    const data = envelope('重复投递测试');
    const first = await postFeishu(f.h, f.id, data);
    const dup = await postFeishu(f.h, f.id, data);
    assert.equal(first.status, 200);
    assert.equal(dup.status, 200);
    assert.equal(dup.value.duplicate, true);
    assert.equal(dup.value.operation_id, first.value.operation_id);
  } finally {
    // Release outbound gates before channelFixture's t.after(() => h.stop()) awaits channels.drain().
    blockOutbound.resolve();
  }
});

test('#1402 transient GitHub 429 Retry-After stays pending past maxAttempts, honors Retry-After, and recovers without event loss', async t => {
  let pr7Mode = 'rate_limit';
  const pull7 = {
    id: 707,
    number: 7,
    state: 'open',
    draft: false,
    title: 'Rate-limited PR',
    head: { sha: 'c'.repeat(40), ref: 'feat', repo: { id: 101 } },
    base: { ref: 'main', repo: { id: 101 } },
  };
  const github = createServer((req, res) => {
    const path = new URL(req.url, 'http://fake').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (path.endsWith('/installation')) {
      return res.end(JSON.stringify({ id: 9, account: { id: 10 }, permissions: { pull_requests: 'write', contents: 'write' } }));
    }
    if (path.endsWith('/access_tokens')) return res.end(JSON.stringify({ token: 'gh-tok' }));
    if (path === '/repositories/101') return res.end(JSON.stringify({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' }));
    if (path.endsWith('/pulls/7')) {
      if (pr7Mode === 'rate_limit') {
        res.statusCode = 429;
        res.setHeader('Retry-After', '3600');
        return res.end(JSON.stringify({ message: 'API rate limit exceeded' }));
      }
      return res.end(JSON.stringify(pull7));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections?.(); }));

  let clock = Date.now();
  const h = await harness(t, undefined, {
    githubUrl: `http://127.0.0.1:${github.address().port}`,
    webhooks: { retryBaseMs: 10, retryMaxMs: 50, maxAttempts: 2, now: () => clock },
  });
  const { admin } = await setup(h);
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const a = await account(admin, { type: 'github_app', app_id: '1', private_key: pem, token: undefined });
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });

  // Open PR #7 and mark it succeeded so a follow-up mention triggers GET /pulls/7 preflight.
  const openPr = await h.hook(
    a.path,
    a.secret,
    'pr-7-rl-open',
    { repository: { id: 101 }, action: 'opened', pull_request: { ...pull7, head: { sha: 'a'.repeat(40), ref: 'feat', repo: { id: 101 } } } },
    { 'X-GitHub-Event': 'pull_request' },
  );
  assert.equal(openPr.value.tasks_created, 1);
  const taskId = h.store.get("SELECT id FROM tasks WHERE repository_id='101'").id;
  h.store.run("UPDATE tasks SET status='succeeded' WHERE id=?", taskId);

  const mention = {
    repository: { id: 101 },
    action: 'created',
    sender: { type: 'User' },
    issue: { number: 7, state: 'open', pull_request: { url: 'https://api.github.invalid/repos/fixture/project-101/pulls/7' } },
    comment: { id: 911, body: '@Agent-CI-Infra-Bot re-review after rate limit', html_url: 'https://github.invalid/issue/7#issuecomment-911' },
  };
  const accepted = await h.hookAsync(a.path, a.secret, 'pr-7-rl-mention', mention, { 'X-GitHub-Event': 'issue_comment' });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.value.queued, true);

  // Attempt 1 hits HTTP 429 + Retry-After: 3600; next_attempt_at must honor the full 3600s instead of clamping to retryMaxMs=50.
  const first = await h.webhooks.waitFor(accepted.value.record_id);
  assert.equal(first.state, 'pending');
  assert.equal(first.attempts, 1);
  assert.equal(first.last_error, 'github_rate_limited');
  assert.ok(first.next_attempt_at >= clock + 3_500_000, `expected Retry-After ~3600s, got ${first.next_attempt_at - clock}ms`);

  // Keep hitting transient 429s well beyond maxAttempts=2 (up to 5 attempts); the event must NEVER become terminal 'failed'.
  for (let expectedAttempts = 2; expectedAttempts <= 5; expectedAttempts++) {
    const before = h.store.get('SELECT state,attempts,next_attempt_at FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id);
    if (expectedAttempts % 2 === 0) {
      // Simulate rate-limit bucket clearing so the request hits the fake GitHub 429 + Retry-After again.
      h.store.run('DELETE FROM github_rate_limits');
    }
    clock = Number(before.next_attempt_at);
    await h.webhooks.drain(15_000, clock);
    const after = h.store.get('SELECT state,attempts,next_attempt_at,last_error FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id);
    assert.equal(after.state, 'pending', `attempt ${expectedAttempts} must remain pending on transient rate limit`);
    assert.equal(after.attempts, expectedAttempts);
    assert.equal(after.last_error, 'github_rate_limited');
    assert.ok(Number(after.next_attempt_at) > clock, 'next_attempt_at must advance past current clock');
  }
  const eventsWhileLimited = (await admin('/api/events?repository_id=101')).value.events;
  assert.equal(eventsWhileLimited.find(e => e.id === accepted.value.record_id).processing_result, 'queued');

  // Once GitHub recovers (200) and the backoff window elapses, the accepted event completes and re-queues the review task.
  pr7Mode = 'ok';
  h.store.run('DELETE FROM github_rate_limits');
  const beforeRecover = h.store.get('SELECT next_attempt_at FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id);
  clock = Number(beforeRecover.next_attempt_at);
  await h.webhooks.drain(15_000, clock);

  const recovered = h.store.get('SELECT state,attempts,last_error FROM webhook_inbox WHERE delivery_record_id=?', accepted.value.record_id);
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.attempts, 6);
  assert.equal(recovered.last_error, null);
  assert.equal(h.store.get('SELECT status FROM tasks WHERE id=?', taskId).status, 'queued');

  // By contrast, a non-retryable permanent 404 on preflight still fails immediately without wedging the repo queue.
  const openPr99 = await h.hook(
    a.path,
    a.secret,
    'pr-99-open',
    { repository: { id: 101 }, action: 'opened', pull_request: { ...pull7, id: 799, number: 99, head: { sha: 'd'.repeat(40), ref: 'gone', repo: { id: 101 } } } },
    { 'X-GitHub-Event': 'pull_request' },
  );
  assert.equal(openPr99.value.tasks_created, 1);
  const task99 = h.store.get("SELECT id FROM tasks WHERE repository_id='101' AND id<>?", taskId).id;
  h.store.run("UPDATE tasks SET status='succeeded' WHERE id=?", task99);

  const missingMention = await h.hookAsync(
    a.path,
    a.secret,
    'pr-99-404-mention',
    {
      repository: { id: 101 },
      action: 'created',
      sender: { type: 'User' },
      issue: { number: 99, state: 'open', pull_request: { url: 'https://api.github.invalid/repos/fixture/project-101/pulls/99' } },
      comment: { id: 999, body: '@Agent-CI-Infra-Bot check missing pr', html_url: 'https://github.invalid/issue/99#issuecomment-999' },
    },
    { 'X-GitHub-Event': 'issue_comment' },
  );
  const failed404 = await h.webhooks.waitFor(missingMention.value.record_id);
  assert.equal(failed404.state, 'failed');
  assert.equal(failed404.attempts, 1);
  assert.equal(failed404.last_error, 'github_permission_404');
  assert.equal(failed404.response.review_outcome, 'processing_failed');

  // Verify error-tier classification for transient body/network/SQLite/408/5xx vs permanent vs unexpected bounded errors.
  assert.equal(classifyProcessingError(new DeliveryBodyError('delivery_body_unreadable', 'x', { cause: Object.assign(new Error('too many open files'), { code: 'EMFILE' }) })).kind, 'transient');
  assert.equal(classifyProcessingError(new DeliveryBodyError('delivery_body_unreadable', 'x', { cause: Object.assign(new Error('table overflow'), { code: 'ENFILE' }) })).kind, 'transient');
  assert.equal(classifyProcessingError(new DeliveryBodyError('delivery_body_missing', 'x')).kind, 'permanent');
  assert.equal(classifyProcessingError(new TaskError('github_http_408', 'failed')).kind, 'transient');
  assert.equal(classifyProcessingError(new TaskError('github_rate_limited', 'retry_wait', '', 3_600_000)).retryAfterMs, 3_600_000);
  assert.equal(classifyProcessingError(new HttpError(503, 'upstream_down')).kind, 'transient');
  assert.equal(classifyProcessingError(new HttpError(400, 'bad_request')).kind, 'permanent');
  assert.equal(classifyProcessingError(Object.assign(new Error('database is locked'), { errcode: 5 })).kind, 'transient');
  assert.equal(classifyProcessingError(Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })).kind, 'transient');
  assert.equal(classifyProcessingError(new SyntaxError('bad json')).kind, 'permanent');
  assert.equal(classifyProcessingError(new Error('unexpected runtime failure')).kind, 'bounded_retry');
});

test('#1402 per-repository FIFO head-of-line wait prevents later deliveries from overtaking a retrying delivery while other repos proceed', async t => {
  let failPull7 = true;
  const pull7 = {
    id: 710,
    number: 7,
    state: 'open',
    draft: false,
    title: 'FIFO PR',
    head: { sha: 'e'.repeat(40), ref: 'fifo', repo: { id: 101 } },
    base: { ref: 'main', repo: { id: 101 } },
  };
  const github = createServer((req, res) => {
    const path = new URL(req.url, 'http://fake').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (path.endsWith('/installation')) {
      return res.end(JSON.stringify({ id: 9, account: { id: 10 }, permissions: { pull_requests: 'write', contents: 'write' } }));
    }
    if (path.endsWith('/access_tokens')) return res.end(JSON.stringify({ token: 'gh-tok' }));
    if (path === '/repositories/101') return res.end(JSON.stringify({ id: 101, owner: { id: 10 }, full_name: 'fixture/project-101', default_branch: 'main' }));
    if (path.endsWith('/pulls/7')) {
      if (failPull7) {
        res.statusCode = 500;
        return res.end(JSON.stringify({ message: 'Internal Server Error' }));
      }
      return res.end(JSON.stringify(pull7));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  github.listen(0, '127.0.0.1');
  await once(github, 'listening');
  t.after(() => new Promise(resolve => { github.close(resolve); github.closeAllConnections?.(); }));

  let clock = Date.now();
  const h = await harness(t, undefined, {
    githubUrl: `http://127.0.0.1:${github.address().port}`,
    webhooks: { retryBaseMs: 5_000, retryMaxMs: 60_000, now: () => clock },
  });
  const { admin } = await setup(h);
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const a = await account(admin, { type: 'github_app', app_id: '1', private_key: pem, token: undefined });
  await repository(admin, a.id, '101');
  await repository(admin, a.id, '202');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });
  await admin('/api/repositories/202/policy', 'PATCH', { review_enabled: true });

  // Open PR #7 and finish its review so Delivery A needs GET /pulls/7 preflight.
  const openPr = await h.hook(
    a.path,
    a.secret,
    'pr-7-fifo-open',
    { repository: { id: 101 }, action: 'opened', pull_request: { ...pull7, head: { sha: 'a'.repeat(40), ref: 'fifo', repo: { id: 101 } } } },
    { 'X-GitHub-Event': 'pull_request' },
  );
  assert.equal(openPr.value.tasks_created, 1);
  const prTaskId = h.store.get("SELECT id FROM tasks WHERE repository_id='101'").id;
  h.store.run("UPDATE tasks SET status='succeeded' WHERE id=?", prTaskId);

  // Record exact SQLite commit completion order for the three deliveries below.
  h.store.db.exec(`
    CREATE TABLE fifo_completion_log(id INTEGER PRIMARY KEY AUTOINCREMENT, delivery_record_id TEXT NOT NULL);
    CREATE TRIGGER log_webhook_complete AFTER UPDATE OF state ON webhook_inbox
    WHEN NEW.state='completed'
    BEGIN
      INSERT INTO fifo_completion_log(delivery_record_id) VALUES (NEW.delivery_record_id);
    END;
  `);

  // Delivery A for repo 101 hits transient GitHub 500 and is scheduled for backoff retry (next_attempt_at = clock + 5000).
  const deliveryA = await h.hookAsync(
    a.path,
    a.secret,
    'repo-101-fifo-a',
    {
      repository: { id: 101 },
      action: 'created',
      sender: { type: 'User' },
      issue: { number: 7, state: 'open', pull_request: { url: 'https://api.github.invalid/repos/fixture/project-101/pulls/7' } },
      comment: { id: 921, body: '@Agent-CI-Infra-Bot fifo check', html_url: 'https://github.invalid/issue/7#issuecomment-921' },
    },
    { 'X-GitHub-Event': 'issue_comment' },
  );
  const aAfterFail = await h.webhooks.waitFor(deliveryA.value.record_id);
  assert.equal(aAfterFail.state, 'pending');
  assert.equal(aAfterFail.attempts, 1);
  assert.equal(aAfterFail.last_error, 'github_http_500');
  assert.ok(aAfterFail.next_attempt_at >= clock + 5_000);

  // While Delivery A is waiting in retry backoff, Delivery B arrives for the SAME repo 101 and Delivery C arrives for repo 202.
  const deliveryB = await h.hookAsync(a.path, a.secret, 'repo-101-fifo-b', {
    repository: { id: 101, full_name: 'fixture/project-101' },
    action: 'opened',
    issue: { number: 55, title: 'Must wait behind retrying Delivery A' },
  });
  const deliveryC = await h.hookAsync(a.path, a.secret, 'repo-202-fifo-c', {
    repository: { id: 202, full_name: 'fixture/project-202' },
    action: 'opened',
    issue: { number: 66, title: 'Independent repo must not be blocked' },
  });

  // Drain at current clock: Delivery C completes immediately while Delivery B MUST NOT overtake Delivery A.
  await h.webhooks.drain(15_000, clock);
  const rowA = h.store.get('SELECT state,attempts,next_attempt_at FROM webhook_inbox WHERE delivery_record_id=?', deliveryA.value.record_id);
  const rowB = h.store.get('SELECT state,attempts FROM webhook_inbox WHERE delivery_record_id=?', deliveryB.value.record_id);
  const rowC = h.store.get('SELECT state,attempts FROM webhook_inbox WHERE delivery_record_id=?', deliveryC.value.record_id);
  assert.equal(rowC.state, 'completed', 'repo 202 must proceed without cross-repo head-of-line blocking');
  assert.equal(rowA.state, 'pending');
  assert.equal(rowA.attempts, 1);
  assert.equal(rowB.state, 'pending', 'later delivery for repo 101 must wait behind retrying earlier delivery');
  assert.equal(rowB.attempts, 0, 'Delivery B must not even be attempted ahead of Delivery A');
  assert.equal(h.store.get("SELECT count(*) n FROM tasks WHERE source_delivery_id=?", deliveryB.value.record_id).n, 0);
  assert.equal(h.store.get("SELECT count(*) n FROM tasks WHERE source_delivery_id=?", deliveryC.value.record_id).n, 1);

  // Recover GitHub and advance clock to A's retry time: A must complete strictly BEFORE B.
  failPull7 = false;
  clock = Number(rowA.next_attempt_at);
  await h.webhooks.drain(15_000, clock);

  assert.equal(h.store.get('SELECT state FROM webhook_inbox WHERE delivery_record_id=?', deliveryA.value.record_id).state, 'completed');
  assert.equal(h.store.get('SELECT state FROM webhook_inbox WHERE delivery_record_id=?', deliveryB.value.record_id).state, 'completed');
  assert.equal(h.store.get('SELECT status FROM tasks WHERE id=?', prTaskId).status, 'queued');
  assert.equal(h.store.get('SELECT count(*) n FROM tasks WHERE source_delivery_id=?', deliveryB.value.record_id).n, 1);

  const completionOrder = h.store.all('SELECT delivery_record_id FROM fifo_completion_log ORDER BY id').map(r => r.delivery_record_id);
  assert.deepEqual(completionOrder, [deliveryC.value.record_id, deliveryA.value.record_id, deliveryB.value.record_id]);
});
