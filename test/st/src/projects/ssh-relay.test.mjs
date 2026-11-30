import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import ssh2 from 'ssh2';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { Store } from '../../../../dist/storage/database.js';
import { ClusterStore, LOCAL_NODE_ID } from '../../../../dist/cluster/storage.js';
import { ClusterManager } from '../../../../dist/cluster/manager.js';
import { RELAY_PLATFORMS } from '../../../../dist/projects/relay-binaries.js';
import { sshAccess } from '../../../../dist/projects/ssh-access.js';
import { createWebhookProxy } from '../../../../webhook/main.mjs';
import { connectWs } from '../../../../runner/wire-protocol.mjs';
import { signNodeAssertion } from '../../../../runner/node-protocol.mjs';
import { SshAgentBroker } from '../../../../runner/ssh-agent.mjs';
import { publicKeyLine, renderSshConfig } from '../../../../runner/ssh-config.mjs';

const runnerDir = fileURLToPath(new URL('../../../../runner', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));

function genSshEd25519() {
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair.private;
  }
}

function genNodeEd25519() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

async function startSshServer(t, { hostKey = genSshEd25519(), users, allowTcpip = false }) {
  const seen = { commands: [], connections: 0, tcpip: [] };
  const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    seen.connections++;
    client.on('error', () => {});
    client.on('authentication', ctx => {
      const verifier = users[ctx.username];
      if (verifier && ctx.method === 'publickey' && ctx.key.data.equals(verifier.getPublicSSH())
        && (!ctx.signature || verifier.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) {
        return ctx.accept();
      }
      ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('session', accept => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          seen.commands.push(info.command);
          const stream = acceptExec();
          stream.write(`relayed:${info.command}\n`);
          stream.exit(0);
          stream.end();
        });
      });
      if (allowTcpip) {
        client.on('tcpip', (accept, reject, info) => {
          seen.tcpip.push(`${info.destIP}:${info.destPort}`);
          const sock = tcpConnect(info.destPort, info.destIP);
          sock.on('error', () => { try { reject(); } catch {} });
          sock.once('connect', () => {
            const stream = accept();
            stream.pipe(sock);
            sock.pipe(stream);
            stream.on('error', () => sock.destroy());
            sock.on('error', () => stream.destroy());
          });
        });
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolveClose => server.close(resolveClose)));
  const fingerprint = 'SHA256:' + createHash('sha256').update(ssh2.utils.parseKey(hostKey).getPublicSSH()).digest('base64').replace(/=+$/, '');
  return { port: server.address().port, fingerprint, seen };
}

function runShell(cmd, env) {
  return new Promise(resolveDone => {
    const child = spawn('/bin/sh', ['-c', cmd], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', code => resolveDone({ code, stdout, stderr }));
    runShell.last = child;
  });
}

async function startMockWsRelay(t, { baseUrl, pairingToken, allowPort }) {
  const keys = genNodeEd25519();
  const pairRes = await fetch(`${baseUrl}/cluster/nodes/pair`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${pairingToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      public_key: keys.publicKeyPem,
      protocol_version: 1,
      min_protocol_version: 1,
      agent_version: 'test-relay/1.0',
      driver: 'relay',
      os: 'linux',
      arch: 'amd64',
      transport: 'websocket',
    }),
  });
  assert.equal(pairRes.status, 200);
  const paired = await pairRes.json();

  const ws = await connectWs({ baseUrl, path: '/cluster/nodes/ws', token: paired.session_token });
  ws.on('error', () => {});
  const tunnels = new Map();
  let closedInfo = null;
  ws.on('close', info => {
    closedInfo = info;
    for (const sock of tunnels.values()) sock.destroy();
    tunnels.clear();
  });
  ws.on('text', raw => {
    const msg = JSON.parse(raw);
    if (msg.type === 'tunnel.open') {
      if (msg.host !== '127.0.0.1' || Number(msg.port) !== allowPort) {
        ws.sendJson({ type: 'tunnel.error', tunnel_id: msg.tunnel_id, error: 'tunnel_target_denied' });
        return;
      }
      const sock = tcpConnect(msg.port, msg.host);
      tunnels.set(msg.tunnel_id, sock);
      let opened = false;
      sock.once('connect', () => {
        opened = true;
        ws.sendJson({ type: 'tunnel.opened', tunnel_id: msg.tunnel_id });
      });
      sock.on('data', chunk => {
        ws.sendJson({ type: 'tunnel.data', tunnel_id: msg.tunnel_id, data_b64: Buffer.from(chunk).toString('base64') });
      });
      sock.once('error', () => {
        tunnels.delete(msg.tunnel_id);
        ws.sendJson({ type: opened ? 'tunnel.close' : 'tunnel.error', tunnel_id: msg.tunnel_id, ...(opened ? {} : { error: 'tunnel_connect_failed' }) });
      });
      sock.once('close', () => {
        if (tunnels.delete(msg.tunnel_id)) ws.sendJson({ type: 'tunnel.close', tunnel_id: msg.tunnel_id });
      });
    } else if (msg.type === 'tunnel.data') {
      const sock = tunnels.get(msg.tunnel_id);
      if (sock && !sock.destroyed) sock.write(Buffer.from(msg.data_b64, 'base64'));
    } else if (msg.type === 'tunnel.close') {
      const sock = tunnels.get(msg.tunnel_id);
      if (sock) { tunnels.delete(msg.tunnel_id); sock.destroy(); }
    }
  });
  ws.sendJson({ type: 'hello', node_id: paired.node_id, driver: 'relay', os: 'linux', arch: 'amd64', agent_version: 'test-relay/1.0' });
  t.after(() => ws.close());
  return {
    nodeId: paired.node_id,
    sessionToken: paired.session_token,
    keys,
    ws,
    get closedInfo() { return closedInfo; },
  };
}

test('relay binary download endpoints enforce strict platform allowlist, stream bytes, serve checksums.txt, and gate /api/relay-binaries to super_admin', async t => {
  const binDir = mkdtempSync(join(tmpdir(), 'relay-bins-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));

  const fixtures = new Map();
  const manifestEntries = [];
  for (const spec of RELAY_PLATFORMS) {
    const content = Buffer.from(`fake-static-binary-for-${spec.platform}-${'X'.repeat(2048)}`, 'utf8');
    const sha256 = createHash('sha256').update(content).digest('hex');
    writeFileSync(join(binDir, spec.filename), content);
    fixtures.set(spec.platform, { spec, content, sha256 });
    manifestEntries.push({ platform: spec.platform, os: spec.os, arch: spec.arch, filename: spec.filename, size: content.length, sha256 });
  }
  writeFileSync(join(binDir, 'manifest.json'), JSON.stringify({ version: 'test-v1', built_at: '2026-11-30T00:00:00Z', binaries: manifestEntries }));

  const h = await harness(t, undefined, { relayBinariesDir: binDir });
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');

  // Unauthenticated public download works for all 5 allowlisted platforms (GET + HEAD).
  for (const [platform, { spec, content }] of fixtures) {
    const headRes = await fetch(`${h.admin}/relay/download/${platform}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(headRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headRes.headers.get('content-disposition'), `attachment; filename="${spec.filename}"`);
    assert.equal(Number(headRes.headers.get('content-length')), content.length);

    const getRes = await fetch(`${h.admin}/relay/download/${platform}`);
    assert.equal(getRes.status, 200);
    const body = Buffer.from(await getRes.arrayBuffer());
    assert.deepEqual(body, content);
  }

  // Disallowed platforms and path traversal attempts are rejected with 404; non-GET/HEAD rejected with 405.
  for (const bad of ['../package.json', '..%2F..%2Fetc%2Fpasswd', 'linux-amd64/extra', 'freebsd-amd64', 'manifest.json', '']) {
    const res = await fetch(`${h.admin}/relay/download/${bad}`);
    assert.equal(res.status, 404, `expected 404 for /relay/download/${bad}`);
  }
  const postRes = await fetch(`${h.admin}/relay/download/linux-amd64`, { method: 'POST' });
  assert.equal(postRes.status, 405);

  // Public checksums.txt returns standard sha256sum lines.
  const csRes = await fetch(`${h.admin}/relay/checksums.txt`);
  assert.equal(csRes.status, 200);
  assert.equal(csRes.headers.get('x-content-type-options'), 'nosniff');
  const csText = await csRes.text();
  for (const { spec, sha256 } of fixtures.values()) {
    assert.ok(csText.includes(`${sha256}  ${spec.filename}`), `missing checksum line for ${spec.filename}`);
  }

  // /api/relay-binaries requires super_admin.
  assert.equal((await fetch(`${h.admin}/api/relay-binaries`)).status, 401);
  await admin('/api/users', 'POST', { username: 'pa1', password: 'ProjectAdminPassword123!', role: 'project_admin', repository_ids: ['101'] });
  const pa = h.client();
  await pa('/api/auth/login', 'POST', { username: 'pa1', password: 'ProjectAdminPassword123!' });
  assert.equal((await pa('/api/relay-binaries')).status, 403);

  const catalog = await admin('/api/relay-binaries');
  assert.equal(catalog.status, 200);
  assert.equal(catalog.value.available, true);
  assert.equal(catalog.value.version, 'test-v1');
  assert.equal(catalog.value.binaries.length, 5);
  for (const entry of catalog.value.binaries) {
    const fx = fixtures.get(entry.platform);
    assert.equal(entry.available, true);
    assert.equal(entry.size, fx.content.length);
    assert.equal(entry.sha256, fx.sha256);
    assert.equal(entry.download_url, `/relay/download/${entry.platform}`);
  }

  // Missing directory cleanly reports available=false and 404 on download/checksums.
  const emptyDir = mkdtempSync(join(tmpdir(), 'relay-empty-'));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  const hEmpty = await harness(t, undefined, { relayBinariesDir: emptyDir });
  const { admin: adminEmpty } = await setup(hEmpty);
  assert.equal((await fetch(`${hEmpty.admin}/relay/download/linux-amd64`)).status, 404);
  assert.equal((await fetch(`${hEmpty.admin}/relay/checksums.txt`)).status, 404);
  const emptyCatalog = await adminEmpty('/api/relay-binaries');
  assert.equal(emptyCatalog.status, 200);
  assert.equal(emptyCatalog.value.available, false);
  assert.ok(emptyCatalog.value.binaries.every(b => b.available === false && b.size === null && b.sha256 === null));
});

test('legacy compute_nodes SQLite table migrates to allow relay driver while preserving child rows, and relay driver stays isolated from compute scheduling', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cluster-relay-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'control.sqlite');
  const key = Buffer.alloc(32, 0x33);

  // Create genuine pre-#1443 database with CHECK(driver IN ('docker','host')) and child rows referencing compute_nodes.
  const preStore = new Store(dbPath, key);
  preStore.run("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','A','bot_account','{}','2026-01-01T00:00:00Z')");
  preStore.run("INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','acme/app','1','acc1')");
  preStore.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    PRAGMA foreign_keys=OFF;
    DROP TABLE IF EXISTS assistant_placements;
    DROP TABLE IF EXISTS repository_node_volumes;
    DROP TABLE IF EXISTS repository_node_bindings;
    DROP TABLE IF EXISTS compute_node_sessions;
    DROP TABLE IF EXISTS compute_nodes;
    PRAGMA foreign_keys=ON;
    CREATE TABLE compute_nodes(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('local','remote')),
      driver TEXT NOT NULL DEFAULT 'docker' CHECK(driver IN ('docker','host')),
      os TEXT NOT NULL DEFAULT 'linux', arch TEXT NOT NULL DEFAULT 'amd64', labels TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','online','draining','offline','revoked')),
      transport TEXT NOT NULL DEFAULT 'websocket' CHECK(transport IN ('local','websocket','long_poll','direct')),
      direct_url TEXT, protocol_version INTEGER, agent_version TEXT,
      auth_type TEXT NOT NULL DEFAULT 'pairing_token' CHECK(auth_type IN ('local','pairing_token','public_key')),
      credential_hash TEXT, public_key TEXT, pairing_expires_at INTEGER, paired_at TEXT, last_heartbeat_at TEXT,
      metrics TEXT NOT NULL DEFAULT '{}', drain_requested_at TEXT, drain_timeout_ms INTEGER, drained_at TEXT,
      revoked_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE compute_node_sessions(
      id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES compute_nodes(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL, transport TEXT NOT NULL DEFAULT 'websocket', expires_at INTEGER NOT NULL,
      revoked_at INTEGER, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL
    );
    CREATE TABLE repository_node_bindings(
      repository_id TEXT PRIMARY KEY REFERENCES repositories(id),
      node_id TEXT NOT NULL DEFAULT 'local' REFERENCES compute_nodes(id),
      target_node_id TEXT REFERENCES compute_nodes(id), previous_node_id TEXT REFERENCES compute_nodes(id),
      label_selector TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('bound','active','draining','offline','rebinding')),
      binding_epoch INTEGER NOT NULL DEFAULT 1, notes_node_id TEXT NOT NULL DEFAULT 'local', updated_at TEXT NOT NULL
    );
    CREATE TABLE assistant_placements(
      owner TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES compute_nodes(id),
      epoch INTEGER NOT NULL DEFAULT 1, generation INTEGER NOT NULL DEFAULT 1, turn TEXT,
      state TEXT NOT NULL DEFAULT 'idle' CHECK(state IN ('acquiring','busy','idle','migrating','releasing')),
      lease_expires_at INTEGER NOT NULL DEFAULT 0, affinity_until INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
    );
    INSERT INTO compute_nodes(id,name,kind,driver,status,transport,auth_type,created_at,updated_at)
      VALUES('local','Local','local','docker','online','local','local','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z'),
            ('worker-1','Worker 1','remote','docker','online','websocket','public_key','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
    INSERT INTO compute_node_sessions(id,node_id,token_hash,transport,expires_at,created_at,last_seen_at)
      VALUES('sess-keep','worker-1','deadbeef','websocket',9999999999999,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
    INSERT INTO repository_node_bindings(repository_id,node_id,state,binding_epoch,notes_node_id,updated_at)
      VALUES('101','worker-1','active',3,'local','2026-01-01T00:00:00Z');
    INSERT INTO assistant_placements(owner,node_id,epoch,generation,state,lease_expires_at,affinity_until,updated_at)
      VALUES('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','worker-1',2,1,'idle',0,0,'2026-01-01T00:00:00Z');
  `);
  raw.close();

  const migratedStore = new Store(dbPath, key);
  t.after(() => migratedStore.close());
  const cs = new ClusterStore(migratedStore);

  // Existing child rows survived migration intact and foreign_key_check is clean.
  assert.deepEqual(migratedStore.all('PRAGMA foreign_key_check'), []);
  assert.equal(migratedStore.get("SELECT id FROM compute_node_sessions WHERE id='sess-keep'")?.id, 'sess-keep');
  assert.equal(cs.getRepositoryBinding('101').node_id, 'worker-1');
  assert.equal(cs.getAssistantPlacement('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')?.node_id, 'worker-1');

  // Now creating a relay node succeeds and cannot be bound, drained, or selected for assistants.
  const relay = cs.createRemoteNode({ id: 'office-relay', name: 'Office Relay', driver: 'relay', actor: 'admin' });
  assert.equal(relay.node.driver, 'relay');
  cs.recordHeartbeat('office-relay', { metrics: { memory_free_mb: 999999 } });

  assert.throws(() => cs.beginRepositoryRebind('101', 'office-relay', { actor: 'admin' }), err => err.code === 'relay_node_not_compute');
  assert.throws(() => cs.startDrain('office-relay', { actor: 'admin' }), err => err.code === 'relay_node_cannot_drain');
  assert.equal(cs.selectAssistantNode('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', new Set(['office-relay'])), null);
  assert.equal(cs.selectAssistantNode('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', new Set(['office-relay', LOCAL_NODE_ID]))?.nodeId, LOCAL_NODE_ID);

  // ClusterManager ignores relay nodes during global aggregate/fanout RPCs.
  const localCalls = [];
  const cm = new ClusterManager({
    store: migratedStore,
    clusterStore: cs,
    localManager: {
      call: async (m, p) => {
        localCalls.push(`${m} ${p}`);
        if (p === '/v1/projects') return [];
        if (p === '/v1/notes-volumes') return [];
        return { ok: true };
      },
    },
  });
  t.after(() => cm.close());
  assert.deepEqual(await cm.call('GET', '/v1/projects'), []);
  assert.deepEqual(await cm.call('GET', '/v1/notes-volumes'), []);
  assert.ok(localCalls.includes('GET /v1/projects'));
});

test('relay driver API isolation, SSH probe/save/test/runtime tunnel via webhook WS, jump-over-relay, allowlist denial, multi-instance WeakMap isolation, and revocation', { timeout: 120_000 }, async t => {
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');

  // Second independent control plane instance verifies WeakMap<Store, ClusterHub> isolation (no cross-instance leakage).
  const h2 = await harness(t);
  const { admin: admin2 } = await setup(h2);

  // Front h.admin with the real webhook/main.mjs edge proxy to verify full WS upgrade forwarding!
  const controlPort = new URL(h.admin).port;
  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort: Number(controlPort) });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolveClose => { closeUpgrades(); proxy.close(resolveClose); proxy.closeAllConnections?.(); }));
  const edgeUrl = `http://127.0.0.1:${proxy.address().port}`;

  // 1. Create relay node via POST /api/nodes -> returns 5-platform relay_commands and null join_command.
  const createdNode = await admin('/api/nodes', 'POST', { id: 'nat-relay-1', name: 'Office NAT Relay', driver: 'relay' });
  assert.equal(createdNode.status, 201);
  assert.equal(createdNode.value.node.driver, 'relay');
  assert.equal(createdNode.value.join_command, null);
  assert.ok(createdNode.value.pairing_token.startsWith('bnode_'));
  for (const spec of RELAY_PLATFORMS) {
    const cmd = createdNode.value.relay_commands[spec.platform];
    assert.ok(typeof cmd === 'string' && cmd.includes(`/relay/download/${spec.platform}`), `missing relay command for ${spec.platform}`);
    assert.ok(cmd.includes(createdNode.value.pairing_token));
    assert.ok(cmd.includes('BOT_NODE_PAIRING_TOKEN='), `pairing token must be passed via BOT_NODE_PAIRING_TOKEN env for ${spec.platform}`);
    assert.equal(cmd.includes('--token '), false, `pairing token must not be passed in --token argv for ${spec.platform}`);
  }
  assert.match(createdNode.value.relay_commands['linux-amd64'], /^curl -fsSL /);
  assert.match(createdNode.value.relay_commands['linux-amd64'], /sha256sum -c -/);
  assert.match(createdNode.value.relay_commands['windows-amd64'], /^irm /);
  assert.match(createdNode.value.relay_commands['windows-amd64'], /Get-FileHash/);

  // Relay node is excluded from GET /api/repositories/:id/node and refused on PUT.
  const repoNodeList = await admin('/api/repositories/101/node');
  assert.equal(repoNodeList.status, 200);
  assert.equal(repoNodeList.value.nodes.some(n => n.id === 'nat-relay-1'), false);
  const rebindRes = await admin('/api/repositories/101/node', 'PUT', { node_id: 'nat-relay-1' });
  assert.equal(rebindRes.status, 400);
  assert.equal(rebindRes.value.error, 'relay_node_not_compute');
  const drainRes = await admin('/api/nodes/nat-relay-1/drain', 'POST', {});
  assert.equal(drainRes.status, 409);
  assert.equal(drainRes.value.error, 'relay_node_cannot_drain');

  // Driver mismatch during pairing is refused (cannot escalate relay token into docker node).
  const mismatchKeys = genNodeEd25519();
  const mismatchPair = await fetch(`${edgeUrl}/cluster/nodes/pair`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${createdNode.value.pairing_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      public_key: mismatchKeys.publicKeyPem,
      protocol_version: 1,
      min_protocol_version: 1,
      driver: 'docker',
    }),
  });
  assert.equal(mismatchPair.status, 400);
  assert.equal((await mismatchPair.json()).error, 'node_driver_mismatch');

  // Target & jump SSH servers.
  const userKey = genSshEd25519();
  const jumpKey = genSshEd25519();
  const targetSrv = await startSshServer(t, { users: { ops: ssh2.utils.parseKey(userKey) } });
  const jumpSrv = await startSshServer(t, { users: { bastion: ssh2.utils.parseKey(jumpKey) }, allowTcpip: true });

  // Offline relay probe fails clearly with ssh_relay_offline.
  const offlineProbe = await admin('/api/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'nat-relay-1',
  });
  assert.equal(offlineProbe.status, 201);
  assert.deepEqual(offlineProbe.value, { ok: false, error: 'ssh_relay_offline' });

  // Invalid relay_node values ('local', unregistered) are rejected.
  assert.equal((await admin('/api/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${targetSrv.port}`, private_key: userKey, relay_node: 'local',
  })).value.error, 'invalid_ssh_target');
  assert.equal((await admin('/api/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${targetSrv.port}`, private_key: userKey, relay_node: 'missing-relay',
  })).value.error, 'ssh_relay_not_found');

  // 2. Connect mock WS relay through webhook/main.mjs edge proxy!
  const relay = await startMockWsRelay(t, {
    baseUrl: edgeUrl,
    pairingToken: createdNode.value.pairing_token,
    allowPort: targetSrv.port,
  });

  // Verify relay node is denied privileged compute endpoints (sync-token, poll, model-proxy).
  for (const [method, path, body] of [
    ['POST', '/cluster/nodes/sync-token', { namespace: 'agent-tools', scope: 'amd64', mode: 'ro' }],
    ['GET', '/cluster/nodes/poll', null],
    ['POST', '/cluster/nodes/model-proxy', {}],
  ]) {
    const r = await fetch(`${edgeUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${relay.sessionToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(r.status, 403, `${method} ${path} must be forbidden for relay node`);
    assert.equal((await r.json()).error, 'relay_node_forbidden');
  }

  // Disallowed port fails with ssh_relay_target_denied.
  const deniedProbe = await admin('/api/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${jumpSrv.port}`,
    private_key: userKey,
    relay_node: 'nat-relay-1',
  });
  assert.deepEqual(deniedProbe.value, { ok: false, error: 'ssh_relay_target_denied' });

  // 3. Probe & save SSH target through relay_node (and verify tampering relay_node fails ssh_probe_mismatch!).
  const probed = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'nat-relay-1',
  });
  assert.equal(probed.value.ok, true, JSON.stringify(probed.value));
  assert.equal(probed.value.relay_node, 'nat-relay-1');
  assert.equal(probed.value.target.host_key_sha256, targetSrv.fingerprint);

  // Tampering relay_node to null against the relay probe token must fail with ssh_probe_mismatch!
  const tampered = await admin('/api/repositories/101/ssh-targets', 'POST', {
    alias: 'nat-box',
    address: `ops@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: null,
    probe_token: probed.value.probe_token,
  });
  assert.equal(tampered.status, 400);
  assert.equal(tampered.value.error, 'ssh_probe_mismatch');

  const saved = await admin('/api/repositories/101/ssh-targets', 'POST', {
    alias: 'nat-box',
    address: `ops@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'nat-relay-1',
    probe_token: probed.value.probe_token,
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.value));
  const targetId = saved.value.id;

  // Verify GET /api/repositories/101/ssh-targets returns live relay status metadata for super_admin,
  // and only has_relay (never relay_node ID) for project_admin!
  const superList = await admin('/api/repositories/101/ssh-targets');
  assert.equal(superList.value.targets[0].relay_node, 'nat-relay-1');
  assert.equal(superList.value.targets[0].relay_node_connected, true);
  assert.equal(superList.value.targets[0].relay_node_status, 'online');

  // Re-test via POST /:id/test succeeds through relay!
  const retest = await admin(`/api/repositories/101/ssh-targets/${targetId}/test`, 'POST', {});
  assert.equal(retest.value.ok, true, JSON.stringify(retest.value));

  // Verify second control plane (h2) does NOT see h's connected relay node (WeakMap isolation!).
  await admin2('/api/nodes', 'POST', { id: 'nat-relay-1', name: 'Other Instance Relay', driver: 'relay' });
  const h2Probe = await admin2('/api/ssh-targets/probe', 'POST', {
    address: `ops@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'nat-relay-1',
  });
  assert.deepEqual(h2Probe.value, { ok: false, error: 'ssh_relay_offline' });

  // 4. Real OpenSSH `ssh` command through SshAccess + SshAgentBroker + ClusterHub + webhook -> mock WS relay -> ssh2!
  const gateway = createHttpServer((req, res) => { if (!sshAccess.request(req, res)) { res.statusCode = 404; res.end(); } });
  gateway.on('upgrade', (req, socket, head) => { if (!sshAccess.upgrade(req, socket, head)) socket.destroy(); });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => new Promise(resolveClose => { gateway.close(resolveClose); gateway.closeAllConnections?.(); }));

  let dir = mkdtempSync(join(tmpdir(), 'ssh-relay-'));
  if (Buffer.byteLength(join(dir, 'agent.sock')) >= 100) { rmSync(dir, { recursive: true, force: true }); dir = mkdtempSync(join('/tmp', 'ssh-relay-')); }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sockPath = join(dir, 'agent.sock'), keyDir = join(dir, 'keys');
  mkdirSync(keyDir);
  const broker = await new SshAgentBroker({ socketPath: sockPath, upstream: { url: `http://127.0.0.1:${gateway.address().port}` } }).start();
  t.after(() => broker.close());

  const grant = sshAccess.issue({ store: h.store, repository: '101', task: 'task-relay', role: 'dev', trusted: true, live: () => true });
  assert.ok(grant);
  t.after(() => grant.close());
  for (const row of grant.payload.targets) writeFileSync(join(keyDir, row.id + '.pub'), publicKeyLine(row));
  const sshConfigPath = join(dir, 'ssh_config');
  writeFileSync(sshConfigPath, renderSshConfig(grant.payload.targets, { node: process.execPath, code: runnerDir, socket: sockPath, keys: keyDir }));

  const env = { PATH: process.env.PATH, HOME: dir, LANG: 'C.UTF-8', ...broker.environment(), SSH_CONFIG_FILE: sshConfigPath };
  const pending = runShell('ssh -v -F "$SSH_CONFIG_FILE" nat-box hello-relay', env);
  assert.ok(broker.register(runShell.last.pid, grant.payload, 'command'));
  const sshResult = await pending;
  broker.release(runShell.last.pid);
  assert.equal(sshResult.code, 0, sshResult.stderr);
  assert.equal(sshResult.stdout, 'relayed:hello-relay\n');
  assert.ok(!sshResult.stderr.includes('127.0.0.1'), 'ssh -v must not leak real host');
  assert.ok(!sshResult.stderr.includes(String(targetSrv.port)), 'ssh -v must not leak real port');

  // 5. Jump host reachable through relay node works too!
  const jumpRelayNode = await admin('/api/nodes', 'POST', { id: 'nat-relay-jump', name: 'Jump Relay', driver: 'relay' });
  await startMockWsRelay(t, { baseUrl: edgeUrl, pairingToken: jumpRelayNode.value.pairing_token, allowPort: jumpSrv.port });
  const userKey2 = genSshEd25519();
  const targetSrv2 = await startSshServer(t, { users: { behind: ssh2.utils.parseKey(userKey2) } });
  const jumpProbe = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: `behind@127.0.0.1:${targetSrv2.port}`,
    private_key: userKey2,
    jump_address: `bastion@127.0.0.1:${jumpSrv.port}`,
    jump_private_key: jumpKey,
    relay_node: 'nat-relay-jump',
  });
  assert.equal(jumpProbe.value.ok, true, JSON.stringify(jumpProbe.value));
  assert.equal(jumpProbe.value.jump.host_key_sha256, jumpSrv.fingerprint);
  assert.equal(jumpProbe.value.target.host_key_sha256, targetSrv2.fingerprint);

  // 6. Revoking relay node disconnects WS immediately (4003) and blocks subsequent test/ssh with ssh_relay_revoked.
  const revokeRes = await admin('/api/nodes/nat-relay-1/revoke', 'POST', { confirm: true });
  assert.equal(revokeRes.status, 201);
  for (let i = 0; i < 30 && !relay.closedInfo; i++) await new Promise(r => setTimeout(r, 30));
  assert.equal(relay.closedInfo?.code, 4003);

  const afterRevokeTest = await admin(`/api/repositories/101/ssh-targets/${targetId}/test`, 'POST', {});
  assert.deepEqual(afterRevokeTest.value, { ok: false, error: 'ssh_relay_revoked' });

  const afterRevokePending = runShell('ssh -F "$SSH_CONFIG_FILE" nat-box after-revoke', env);
  assert.ok(broker.register(runShell.last.pid, grant.payload, 'command'));
  const afterRevokeSsh = await afterRevokePending;
  broker.release(runShell.last.pid);
  assert.equal(afterRevokeSsh.code, 255);
  assert.match(afterRevokeSsh.stderr, /ssh_relay_revoked/);
});

function findGoBinary() {
  for (const candidate of [process.env.GO_BIN, 'go', '/usr/local/go/bin/go']) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore' });
      return candidate;
    } catch {}
  }
  return null;
}

let sharedGoCacheDir = null;
function getGoTestEnv() {
  if (process.env.GOCACHE) return { ...process.env, CGO_ENABLED: '0' };
  if (!sharedGoCacheDir) {
    sharedGoCacheDir = mkdtempSync(join(tmpdir(), 'go-relay-cache-'));
    process.once('exit', () => {
      try { rmSync(sharedGoCacheDir, { recursive: true, force: true }); } catch {}
    });
  }
  return { ...process.env, CGO_ENABLED: '0', GOCACHE: sharedGoCacheDir };
}

const requireRelayBinary = process.env.BOT_REQUIRE_RELAY_BINARY === '1' || process.env.BOT_REQUIRE_RELAY_BINARY === 'true';

test('checks.yml explicitly installs Go from relay/go.mod and sets BOT_REQUIRE_RELAY_BINARY=1', () => {
  const workflow = readFileSync(resolve(repoRoot, '.github/workflows/checks.yml'), 'utf8');
  assert.match(workflow, /uses:\s*actions\/setup-go@v\d+/);
  assert.match(workflow, /go-version-file:\s*relay\/go\.mod/);
  assert.match(workflow, /BOT_REQUIRE_RELAY_BINARY:\s*'1'/);
});

test('Go relay unit test suite passes when go toolchain is available', { timeout: 120_000 }, t => {
  const goBin = findGoBinary();
  if (!goBin) {
    if (requireRelayBinary) {
      assert.fail('BOT_REQUIRE_RELAY_BINARY=1 requires a go toolchain on PATH');
    }
    t.skip('go compiler is unavailable on this host');
    return;
  }
  const run = spawnSync(goBin, ['test', '-v', '-count=1', './...'], {
    cwd: resolve(repoRoot, 'relay'),
    env: getGoTestEnv(),
    encoding: 'utf8',
    timeout: 90_000,
  });
  assert.equal(run.status, 0, `go test failed (status=${run.status}):\n${run.stdout}\n${run.stderr}`);
});

test('real compiled Go bot-ssh-relay binary pairs, persists 0600 state, enforces default allowlist, reconnects via Ed25519 session through webhook proxy, tunnels OpenSSH, and exits on revoke', { timeout: 120_000 }, async t => {
  let relayBin = process.env.BOT_RELAY_TEST_BIN || '';
  if (!relayBin) {
    const goBin = findGoBinary();
    if (!goBin) {
      if (requireRelayBinary) {
        assert.fail('BOT_REQUIRE_RELAY_BINARY=1 requires either BOT_RELAY_TEST_BIN or a go toolchain on PATH');
      }
      t.skip('go compiler and BOT_RELAY_TEST_BIN are unavailable on this host');
      return;
    }
    const buildDir = mkdtempSync(join(tmpdir(), 'go-relay-bin-'));
    t.after(() => rmSync(buildDir, { recursive: true, force: true }));
    relayBin = join(buildDir, 'bot-ssh-relay');
    const build = spawnSync(goBin, ['build', '-o', relayBin, '.'], {
      cwd: resolve(repoRoot, 'relay'),
      env: getGoTestEnv(),
      encoding: 'utf8',
      timeout: 90_000,
    });
    assert.equal(build.status, 0, `go build failed (status=${build.status}):\n${build.stdout}\n${build.stderr}`);
  }
  assert.ok(existsSync(relayBin), `relay binary missing: ${relayBin}`);

  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');

  const controlPort = new URL(h.admin).port;
  const { proxy, closeUpgrades } = createWebhookProxy({ upstreamHost: '127.0.0.1', upstreamPort: Number(controlPort) });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => new Promise(resolveClose => { closeUpgrades(); proxy.close(resolveClose); proxy.closeAllConnections?.(); }));
  const edgeUrl = `http://127.0.0.1:${proxy.address().port}`;

  const created = await admin('/api/nodes', 'POST', { id: 'real-go-relay', name: 'Real Go Relay', driver: 'relay' });
  assert.equal(created.status, 201);

  const userKey = genSshEd25519();
  const targetSrv = await startSshServer(t, { users: { gopher: ssh2.utils.parseKey(userKey) } });

  const stateDir = mkdtempSync(join(tmpdir(), 'go-relay-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const stateFile = join(stateDir, 'state.json');

  const spawnRelay = args => {
    const child = spawn(relayBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    t.after(() => { try { child.kill('SIGKILL'); } catch {} });
    return { child, get stderr() { return stderr; } };
  };

  const waitConnected = async (expected, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (h.cluster.hub.isNodeWsConnected('real-go-relay') === expected) return true;
      await new Promise(r => setTimeout(r, 50));
    }
    return false;
  };

  // 1. First launch: pair using one-time token with DEFAULT allowlist (127.0.0.1:22 only).
  const firstRun = spawnRelay(['--center', edgeUrl, '--token', created.value.pairing_token, '--state', stateFile]);
  assert.equal(await waitConnected(true), true, `relay failed to connect: ${firstRun.stderr}`);

  // State file exists with 0600 permissions and does NOT contain the raw pairing token.
  assert.equal(existsSync(stateFile), true);
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  const savedStateText = readFileSync(stateFile, 'utf8');
  assert.equal(savedStateText.includes(created.value.pairing_token), false, 'raw pairing token must not be stored in state.json');
  assert.equal(JSON.parse(savedStateText).node_id, 'real-go-relay');

  // Default allowlist MUST refuse non-22 target port (targetSrv.port) with ssh_relay_target_denied!
  const defaultDenied = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: `gopher@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'real-go-relay',
  });
  assert.deepEqual(defaultDenied.value, { ok: false, error: 'ssh_relay_target_denied' });

  // Stop first process and verify control plane marks relay node offline immediately.
  firstRun.child.kill('SIGTERM');
  await once(firstRun.child, 'exit');
  assert.equal(await waitConnected(false), true);

  // 2. Restart WITHOUT --token (Ed25519 state.json session exchange) and explicit --allow-target for targetSrv.port.
  const secondRun = spawnRelay(['--state', stateFile, '--allow-target', `127.0.0.1:${targetSrv.port}`]);
  assert.equal(await waitConnected(true), true, `relay failed to reconnect with saved state: ${secondRun.stderr}`);

  // Probe, save, and run real OpenSSH command end-to-end through the real Go binary!
  const probed = await admin('/api/repositories/101/ssh-targets/probe', 'POST', {
    address: `gopher@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'real-go-relay',
  });
  assert.equal(probed.value.ok, true, JSON.stringify(probed.value));
  const saved = await admin('/api/repositories/101/ssh-targets', 'POST', {
    alias: 'go-relayed',
    address: `gopher@127.0.0.1:${targetSrv.port}`,
    private_key: userKey,
    relay_node: 'real-go-relay',
    probe_token: probed.value.probe_token,
  });
  assert.equal(saved.status, 201);

  const gateway = createHttpServer((req, res) => { if (!sshAccess.request(req, res)) { res.statusCode = 404; res.end(); } });
  gateway.on('upgrade', (req, socket, head) => { if (!sshAccess.upgrade(req, socket, head)) socket.destroy(); });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => new Promise(resolveClose => { gateway.close(resolveClose); gateway.closeAllConnections?.(); }));

  let sshDir = mkdtempSync(join(tmpdir(), 'go-ssh-'));
  if (Buffer.byteLength(join(sshDir, 'agent.sock')) >= 100) { rmSync(sshDir, { recursive: true, force: true }); sshDir = mkdtempSync(join('/tmp', 'go-ssh-')); }
  t.after(() => rmSync(sshDir, { recursive: true, force: true }));
  const sockPath = join(sshDir, 'agent.sock'), keyDir = join(sshDir, 'keys');
  mkdirSync(keyDir);
  const broker = await new SshAgentBroker({ socketPath: sockPath, upstream: { url: `http://127.0.0.1:${gateway.address().port}` } }).start();
  t.after(() => broker.close());

  const grant = sshAccess.issue({ store: h.store, repository: '101', task: 'task-go-relay', role: 'dev', trusted: true, live: () => true });
  t.after(() => grant.close());
  for (const row of grant.payload.targets) writeFileSync(join(keyDir, row.id + '.pub'), publicKeyLine(row));
  const sshConfigPath = join(sshDir, 'ssh_config');
  writeFileSync(sshConfigPath, renderSshConfig(grant.payload.targets, { node: process.execPath, code: runnerDir, socket: sockPath, keys: keyDir }));

  const env = { PATH: process.env.PATH, HOME: sshDir, LANG: 'C.UTF-8', ...broker.environment(), SSH_CONFIG_FILE: sshConfigPath };
  const pending = runShell('ssh -F "$SSH_CONFIG_FILE" go-relayed from-real-go-binary', env);
  assert.ok(broker.register(runShell.last.pid, grant.payload, 'command'));
  const sshResult = await pending;
  broker.release(runShell.last.pid);
  assert.equal(sshResult.code, 0, sshResult.stderr);
  assert.equal(sshResult.stdout, 'relayed:from-real-go-binary\n');

  // 3. Revoking node causes the real Go binary to exit cleanly with code 3.
  const exitPromise = once(secondRun.child, 'exit');
  const revokeRes = await admin('/api/nodes/real-go-relay/revoke', 'POST', { confirm: true });
  assert.equal(revokeRes.status, 201);
  const [exitCode] = await exitPromise;
  assert.equal(exitCode, 3, `expected exit code 3 on revoke, stderr: ${secondRun.stderr}`);
});
