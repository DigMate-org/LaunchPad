import test from 'node:test';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { connect as tcpConnect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import ssh2 from 'ssh2';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { SecretBox } from '../../../../dist/core/security.js';
import { configuredRedactor, redactEgress } from '../../../../dist/core/redaction.js';
import { ResultSession, commandResult } from '../../../../dist/agent/tool-results.js';
import { parseSshAddress, formatSshAddress, sshProbeTokens, sshKeyDrafts } from '../../../../dist/projects/ssh-targets.js';
import { sshAccess, sshPublicKey } from '../../../../dist/projects/ssh-access.js';
import { testSshTarget } from '../../../../dist/projects/ssh-target-test.js';
import { Store } from '../../../../dist/storage/database.js';

function genKey(type = 'ed25519') {
  if (type === 'rsa') return generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' });
  for (;;) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    if (!(ssh2.utils.parseKey(pair.private) instanceof Error) && !(ssh2.utils.parseKey(pair.public) instanceof Error)) return pair.private;
  }
}

function fingerprintOf(privateKeyPem) {
  const pub = ssh2.utils.parseKey(privateKeyPem).getPublicSSH();
  return 'SHA256:' + createHash('sha256').update(pub).digest('base64').replace(/=+$/, '');
}

async function startMockSshServer(t, { hostKey, users, allowTcpip = false }) {
  let sessions = 0;
  const auth = [];
  const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    client.on('error', () => {});
    client.on('authentication', ctx => {
      auth.push(`${ctx.username}:${ctx.method}`);
      const raw = users[ctx.username];
      const verifiers = Array.isArray(raw) ? raw : (raw ? [raw] : []);
      for (const verifier of verifiers) {
        if (verifier && ctx.method === 'publickey' && ctx.key.data.equals(verifier.getPublicSSH())
          && (!ctx.signature || verifier.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true)) {
          return ctx.accept();
        }
      }
      ctx.reject(['publickey']);
    });
    client.on('ready', () => {
      client.on('session', (_accept, reject) => { sessions++; reject(); });
      if (allowTcpip) {
        client.on('tcpip', (accept, reject, info) => {
          const upstream = tcpConnect(info.destPort, info.destIP);
          upstream.on('error', () => { try { reject(); } catch {} });
          upstream.once('connect', () => {
            const stream = accept();
            stream.pipe(upstream);
            upstream.pipe(stream);
            stream.on('error', () => upstream.destroy());
            upstream.on('error', () => stream.destroy());
          });
        });
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {
    port: server.address().port,
    fingerprint: fingerprintOf(hostKey),
    auth,
    get sessions() { return sessions; },
  };
}

test('parseSshAddress handles IPv4, hostnames, bracketed IPv6, default port 22, and @ in usernames while rejecting malformed inputs', () => {
  assert.deepEqual(parseSshAddress('tester@10.0.1.25', 'address'), { username: 'tester', host: '10.0.1.25', port: 22 });
  assert.deepEqual(parseSshAddress('tester@10.0.1.25:2222', 'address'), { username: 'tester', host: '10.0.1.25', port: 2222 });
  assert.deepEqual(parseSshAddress('deploy@lab.internal', 'address'), { username: 'deploy', host: 'lab.internal', port: 22 });
  assert.deepEqual(parseSshAddress('deploy@lab.internal:2200', 'address'), { username: 'deploy', host: 'lab.internal', port: 2200 });
  assert.deepEqual(parseSshAddress('root@[::1]', 'address'), { username: 'root', host: '::1', port: 22 });
  assert.deepEqual(parseSshAddress('root@[2001:db8::1]:2222', 'address'), { username: 'root', host: '2001:db8::1', port: 2222 });
  assert.deepEqual(parseSshAddress('alice@corp.com@10.0.0.5:2201', 'address'), { username: 'alice@corp.com', host: '10.0.0.5', port: 2201 });
  assert.deepEqual(parseSshAddress('CORP\\ops@10.0.0.5', 'address'), { username: 'CORP\\ops', host: '10.0.0.5', port: 22 });
  assert.equal(formatSshAddress('root', '::1', 2222), 'root@[::1]:2222');
  assert.equal(formatSshAddress('tester', '10.0.1.25', 22), 'tester@10.0.1.25:22');

  for (const bad of [
    '', '10.0.0.1', '@10.0.0.1', 'user@', 'user@::1', 'user@[::1]:', 'user@[not-ipv6]:22',
    'user@10.0.0.1:0', 'user@10.0.0.1:65536', 'user@10.0.0.1:022', 'user@10.0.0.1:abc',
    'user@host name:22', 'user@host\nProxyCommand sh', 'user@[::1]extra', 'user@10.0.0.1:22:33',
  ]) {
    assert.throws(() => parseSshAddress(bad, 'address'), err => err.code === 'invalid_ssh_target', `should reject ${JSON.stringify(bad)}`);
  }
});

test('system-generated SSH keys, decoupled save-then-test with TOFU confirmation, key rotation, key-only enforcement, redaction, and role isolation', async t => {
  const h = await harness(t), { admin } = await setup(h), acc = await account(admin);
  for (const id of ['101', '202']) await repository(admin, acc.id, id);

  const targetHostKey = genKey('ed25519');
  const jumpHostKey = genKey('rsa');
  const targetUsers = { tester: [], deploy: [] };
  const jumpUsers = { bastion: [], shared: [] };

  const targetSrv = await startMockSshServer(t, { hostKey: targetHostKey, users: targetUsers });
  const jumpSrv = await startMockSshServer(t, { hostKey: jumpHostKey, users: jumpUsers, allowTcpip: true });

  const pool = '/api/ssh-targets';
  const project = '/api/repositories/101/ssh-targets';
  const targetAddress = `tester@127.0.0.1:${targetSrv.port}`;
  const jumpAddress = `bastion@127.0.0.1:${jumpSrv.port}`;

  // 1. Password authentication is completely rejected on both probe and save.
  assert.equal((await admin(`${pool}/probe`, 'POST', { address: targetAddress, auth: 'password', password: 'secret' })).value.error, 'ssh_password_not_supported');
  assert.equal((await admin(pool, 'POST', { alias: 'pw', address: targetAddress, auth: 'password', password: 'secret' })).value.error, 'ssh_password_not_supported');
  assert.equal((await admin(pool, 'POST', { alias: 'pw2', address: targetAddress, password: 'secret' })).value.error, 'ssh_password_not_supported');

  // 2. Decoupled save WITHOUT private_key and WITHOUT probe_token auto-generates an Ed25519 keypair,
  // seals the private key, returns authorized_key, and saves as verified=false!
  const created = await admin(pool, 'POST', {
    alias: 'board',
    address: targetAddress,
    jump_address: jumpAddress,
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  assert.equal(created.value.verified, false);
  assert.equal(created.value.verified_at, null);
  assert.equal(created.value.host_key_sha256, null);
  assert.equal(created.value.jump_host_key_sha256, null);
  assert.match(created.value.authorized_key, /^ssh-ed25519 [A-Za-z0-9+/]+=* launchpad-board$/);
  assert.equal(JSON.stringify(created.value).includes('PRIVATE KEY'), false, 'private key must never leave control plane');
  const id = created.value.id;

  // Unverified saved target cannot be bound to a project and is never issued to containers.
  assert.equal((await admin(`${project}/${id}/binding`, 'PUT', {})).value.error, 'ssh_target_unverified');
  assert.equal(sshAccess.issue({ store: h.store, repository: '101', task: 't0', role: 'dev', trusted: true, live: () => true }), null);

  // 3. Testing BEFORE installing the generated public key on the jump/target servers fails with ssh_jump_auth_failed / ssh_auth_failed.
  const preKeyTest = await admin(`${pool}/${id}/test`, 'POST', {});
  assert.deepEqual(preKeyTest.value, { ok: false, error: 'ssh_jump_auth_failed' });

  // Authorize the system-generated public key on jump server only -> target auth still fails.
  const parsedPub = ssh2.utils.parseKey(created.value.authorized_key);
  assert.ok(!(parsedPub instanceof Error), 'generated authorized_key must parse cleanly as OpenSSH public key');
  jumpUsers.bastion.push(parsedPub);
  const targetMissingKey = await admin(`${pool}/${id}/test`, 'POST', {});
  assert.deepEqual(targetMissingKey.value, { ok: false, error: 'ssh_auth_failed' });

  // 4. Authorize the system-generated public key on target server too -> POST /:id/test succeeds with TOFU confirmation required!
  targetUsers.tester.push(parsedPub);
  const firstTest = await admin(`${pool}/${id}/test`, 'POST', {});
  assert.equal(firstTest.status, 201, JSON.stringify(firstTest.value));
  assert.equal(firstTest.value.ok, true);
  assert.equal(firstTest.value.verified, false);
  assert.equal(firstTest.value.needs_fingerprint_confirmation, true);
  assert.match(firstTest.value.probe_token, /^spt_/);
  assert.equal(firstTest.value.target.host_key_sha256, targetSrv.fingerprint);
  assert.equal(firstTest.value.target.host_key_algorithm, 'ssh-ed25519');
  assert.equal(firstTest.value.jump.host_key_sha256, jumpSrv.fingerprint);
  assert.equal(firstTest.value.jump.host_key_algorithm, 'ssh-rsa');
  assert.equal(targetSrv.sessions, 0);
  assert.equal(jumpSrv.sessions, 0);

  // Cross-actor confirmation is rejected.
  await admin('/api/users', 'POST', { username: 'admin2', password: 'SecondAdminPassword123!', role: 'super_admin' });
  const admin2 = h.client();
  await admin2('/api/auth/login', 'POST', { username: 'admin2', password: 'SecondAdminPassword123!' });
  assert.equal((await admin2(`${pool}/${id}/test`, 'POST', { probe_token: firstTest.value.probe_token })).value.error, 'ssh_probe_invalid');

  // 5. Confirming fingerprint pins both target & jump fingerprints, marks verified=true, and consumes probe_token.
  const confirmed = await admin(`${pool}/${id}/test`, 'POST', { probe_token: firstTest.value.probe_token });
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.value));
  assert.equal(confirmed.value.ok, true);
  assert.equal(confirmed.value.verified, true);
  assert.equal(confirmed.value.host_key_sha256, targetSrv.fingerprint);
  assert.equal(confirmed.value.jump_host_key_sha256, jumpSrv.fingerprint);

  // Replay of consumed probe_token is rejected.
  assert.equal((await admin(`${pool}/${id}/test`, 'POST', { probe_token: firstTest.value.probe_token })).value.error, 'ssh_probe_invalid');

  // 6. Re-testing an already-pinned verified host succeeds directly without needing confirmation again.
  const retest = await admin(`${pool}/${id}/test`, 'POST', {});
  assert.equal(retest.value.ok, true);
  assert.equal(retest.value.verified, true);
  assert.equal(retest.value.needs_fingerprint_confirmation, undefined);
  assert.equal(retest.value.host_key_sha256, targetSrv.fingerprint);
  assert.equal(retest.value.jump_host_key_sha256, jumpSrv.fingerprint);

  // 7. Editing metadata-only (alias / allow_untrusted_pr) on a verified host preserves verified=true!
  const metaEdit = await admin(`${pool}/${id}`, 'PUT', { alias: 'board-v2', allow_untrusted_pr: true });
  assert.equal(metaEdit.status, 200);
  assert.equal(metaEdit.value.verified, true);
  const afterMeta = (await admin(pool)).value.targets[0];
  assert.equal(afterMeta.alias, 'board-v2');
  assert.equal(afterMeta.allow_untrusted_pr, true);
  assert.equal(afterMeta.verified, true);
  assert.equal(afterMeta.has_jump, true);
  assert.match(afterMeta.authorized_key, /^ssh-ed25519 .* launchpad-board-v2$/);

  // 8. Editing connection parameters (removing jump_address) saves immediately as verified=false and resets host key pin!
  const removedJump = await admin(`${pool}/${id}`, 'PUT', { alias: 'board-v2', address: targetAddress, jump_address: null });
  assert.equal(removedJump.status, 200);
  assert.equal(removedJump.value.verified, false);
  assert.equal(removedJump.value.host_key_sha256, null);
  const afterNoJump = (await admin(pool)).value.targets[0];
  assert.equal(afterNoJump.has_jump, false);
  assert.equal(afterNoJump.verified, false);

  // Test & confirm after removing jump -> back to verified=true!
  const reTestNoJump = await admin(`${pool}/${id}/test`, 'POST', {});
  assert.equal(reTestNoJump.value.ok, true);
  assert.equal(reTestNoJump.value.needs_fingerprint_confirmation, true);
  assert.equal(reTestNoJump.value.jump, null);
  assert.equal((await admin(`${pool}/${id}/test`, 'POST', { probe_token: reTestNoJump.value.probe_token })).value.verified, true);

  // 9. Rotating system-generated keypair via regenerate_key=true generates a new key, resets verified=false,
  // and keeps the existing pinned host key while requiring authentication with the new key!
  const rotated = await admin(`${pool}/${id}`, 'PUT', { regenerate_key: true });
  assert.equal(rotated.status, 200);
  assert.equal(rotated.value.verified, false);
  assert.notEqual(rotated.value.authorized_key, afterMeta.authorized_key);
  assert.equal(rotated.value.host_key_sha256, targetSrv.fingerprint);
  assert.deepEqual((await admin(`${pool}/${id}/test`, 'POST', {})).value, { ok: false, error: 'ssh_auth_failed' });
  targetUsers.tester.push(ssh2.utils.parseKey(rotated.value.authorized_key));
  const afterRotateTest = await admin(`${pool}/${id}/test`, 'POST', {});
  assert.equal(afterRotateTest.value.ok, true);
  assert.equal(afterRotateTest.value.verified, true);

  // 10. Project-exclusive host created with auto-generated key, saved first, then tested & confirmed!
  const ownCreated = await admin(project, 'POST', {
    alias: 'own-jump',
    address: `deploy@127.0.0.1:${targetSrv.port}`,
    jump_address: `shared@127.0.0.1:${jumpSrv.port}`,
  });
  assert.equal(ownCreated.status, 201);
  assert.equal(ownCreated.value.verified, false);
  const ownPub = ssh2.utils.parseKey(ownCreated.value.authorized_key);
  targetUsers.deploy.push(ownPub);
  jumpUsers.shared.push(ownPub);
  const ownTest1 = await admin(`${project}/${ownCreated.value.id}/test`, 'POST', {});
  assert.equal(ownTest1.value.ok, true);
  assert.equal(ownTest1.value.needs_fingerprint_confirmation, true);
  // Cross-scope token confirmation (project token sent to global endpoint) is rejected.
  assert.equal((await admin(`${pool}/${ownCreated.value.id}/test`, 'POST', { probe_token: ownTest1.value.probe_token })).status, 404);
  assert.equal((await admin(`${project}/${ownCreated.value.id}/test`, 'POST', { probe_token: ownTest1.value.probe_token })).value.verified, true);

  // 11. Bind global host to project 101 and verify non-super-admin (project_admin) never sees real addresses, jump topology, or authorized_key!
  assert.equal((await admin(`${project}/${id}/binding`, 'PUT', {})).status, 200);
  assert.deepEqual((await admin(pool)).value.targets[0].bound_projects, [{ id: '101', full_name: 'fixture/project-101' }]);

  const projectUser = h.client();
  await admin('/api/users', 'POST', { username: 'padmin', password: 'project-admin-password-123', role: 'project_admin', repository_ids: ['101'] });
  await projectUser('/api/auth/login', 'POST', { username: 'padmin', password: 'project-admin-password-123' });
  const paRes = await projectUser(project);
  assert.equal(paRes.status, 200);
  assert.equal(paRes.value.targets.length, 2);
  for (const row of paRes.value.targets) {
    assert.deepEqual(Object.keys(row).sort(), ['alias', 'allow_untrusted_pr', 'has_jump', 'has_relay', 'id', 'legacy_password', 'owner_project', 'verified', 'verified_at']);
    for (const secretField of ['host', 'port', 'username', 'address', 'jump_host', 'jump_port', 'jump_username', 'jump_address', 'relay_node', 'relay_node_name', 'host_key_sha256', 'jump_host_key_sha256', 'authorized_key', 'public_key', 'sealed', 'private_key', 'jump_private_key', 'password']) {
      assert.equal(Object.hasOwn(row, secretField), false, `project_admin must not see ${secretField}`);
    }
  }
  const serializedPa = JSON.stringify(paRes.value);
  assert.ok(!serializedPa.includes('127.0.0.1') && !serializedPa.includes(String(targetSrv.port)) && !serializedPa.includes(String(jumpSrv.port)) && !serializedPa.includes('ssh-ed25519'));
  assert.equal((await projectUser(pool)).status, 403);

  // 12. Redaction covers control-plane auto-generated private_key across outputs and paginated tool results!
  const sealedRow = h.store.get('SELECT sealed FROM ssh_targets WHERE id=?', id);
  const generatedPriv = h.store.secrets.open(sealedRow.sealed, 'ssh-target:' + id).private_key;
  const redactor101 = configuredRedactor(h.store, '101');
  const redactor202 = configuredRedactor(h.store, '202');
  assert.equal(redactor101.text(`leak ${generatedPriv.trim()} end`), 'leak [REDACTED] end');
  assert.equal(redactor202.text(`leak ${generatedPriv.trim()} end`), `leak ${generatedPriv.trim()} end`);

  const scope = h.store.trajectories.scopeOf({ id: 'turn', repository_id: '101', conversation_id: 'chat' });
  const session = new ResultSession(h.store, scope, () => 'owner', () => {});
  const secretText = `key=${generatedPriv.trim()}!`;
  const parts = [secretText.slice(0, 40), secretText.slice(40)];
  let offset = 0;
  const ref = await commandResult({ output: secretText, truncated: true, output_file: 'journal' }, 'command', async pos => {
    assert.equal(pos, offset);
    const part = parts.shift(); offset += Buffer.byteLength(part);
    return { data: part, offset, size: Buffer.byteLength(secretText) };
  }, session);
  assert.equal(ref.output, 'key=[REDACTED]!');
  assert.equal((await session.read({ file: ref.file })).content, 'key=[REDACTED]!');

  // 13. MITM detection on re-test when pinned fingerprint mismatches.
  h.store.run('UPDATE ssh_targets SET host_key_sha256=? WHERE id=?', 'SHA256:' + 'Y'.repeat(43), id);
  assert.deepEqual((await admin(`${pool}/${id}/test`, 'POST', {})).value, { ok: false, error: 'ssh_host_key_mismatch' });
  h.store.run('UPDATE ssh_targets SET jump_host_key_sha256=? WHERE id=?', 'SHA256:' + 'Z'.repeat(43), ownCreated.value.id);
  assert.deepEqual((await admin(`${project}/${ownCreated.value.id}/test`, 'POST', {})).value, { ok: false, error: 'ssh_jump_host_key_mismatch' });

  // 14. Expired probe_token is rejected on test confirmation.
  const prevTtl = sshProbeTokens.ttlMs;
  sshProbeTokens.ttlMs = 1;
  t.after(() => { sshProbeTokens.ttlMs = prevTtl; });
  h.store.run("UPDATE ssh_targets SET host_key_sha256='', verified=0 WHERE id=?", id);
  const expTest = await admin(`${pool}/${id}/test`, 'POST', {});
  assert.equal(expTest.value.ok, true);
  assert.equal(expTest.value.needs_fingerprint_confirmation, true);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal((await admin(`${pool}/${id}/test`, 'POST', { probe_token: expTest.value.probe_token })).value.error, 'ssh_probe_invalid');
});

test('key-draft pre-generates SSH public key for create form, supports probe + one-step verified save, preserves tokens on alias collision, and enforces actor/scope/expiry isolation', async t => {
  const h = await harness(t), { admin } = await setup(h), acc = await account(admin);
  for (const id of ['101', '202']) await repository(admin, acc.id, id);

  const targetHostKey = genKey('ed25519');
  const targetUsers = { ops: [], draftuser: [] };
  const targetSrv = await startMockSshServer(t, { hostKey: targetHostKey, users: targetUsers });
  const pool = '/api/ssh-targets';
  const project = '/api/repositories/101/ssh-targets';
  const address = `ops@127.0.0.1:${targetSrv.port}`;

  // Non-super-admin (project_admin) cannot mint draft keys on either global or project scope.
  await admin('/api/users', 'POST', { username: 'pa', password: 'ProjectAdminPassword123!', role: 'project_admin', repository_ids: ['101'] });
  const pa = h.client();
  await pa('/api/auth/login', 'POST', { username: 'pa', password: 'ProjectAdminPassword123!' });
  assert.equal((await pa(`${pool}/key-draft`, 'POST', {})).status, 403);
  assert.equal((await pa(`${project}/key-draft`, 'POST', {})).status, 403);

  // Create a second super_admin to verify cross-actor draft key isolation.
  await admin('/api/users', 'POST', { username: 'admin2', password: 'SecondAdminPassword123!', role: 'super_admin' });
  const admin2 = h.client();
  await admin2('/api/auth/login', 'POST', { username: 'admin2', password: 'SecondAdminPassword123!' });

  // 1. Mint draft key on global scope; response NEVER leaks private key!
  const draft = await admin(`${pool}/key-draft`, 'POST', { alias: 'edge-box' });
  assert.equal(draft.status, 201, JSON.stringify(draft.value));
  assert.match(draft.value.draft_key_token, /^skd_[A-Za-z0-9_-]{43}$/);
  assert.match(draft.value.authorized_key, /^ssh-ed25519 [A-Za-z0-9+/]+=* launchpad-edge-box$/);
  assert.equal(typeof draft.value.public_key, 'string');
  assert.ok(draft.value.expires_in_seconds >= 60);
  assert.equal(JSON.stringify(draft.value).includes('PRIVATE KEY'), false);

  // Cross-actor and cross-scope use of draft_key_token is rejected fail-closed.
  assert.equal((await admin2(`${pool}/probe`, 'POST', { address, draft_key_token: draft.value.draft_key_token })).value.error, 'ssh_draft_key_expired');
  assert.equal((await admin(`${project}/probe`, 'POST', { address, draft_key_token: draft.value.draft_key_token })).value.error, 'ssh_draft_key_expired');
  assert.equal((await admin(project, 'POST', { alias: 'edge-box', address, draft_key_token: draft.value.draft_key_token })).value.error, 'ssh_draft_key_expired');

  // Invalid combinations (draft_key_token + private_key) are rejected.
  assert.equal((await admin(`${pool}/probe`, 'POST', { address, draft_key_token: draft.value.draft_key_token, private_key: genKey('ed25519') })).value.error, 'invalid_ssh_credential');

  // 2. Probe BEFORE installing draft public key fails with ssh_auth_failed without consuming draft_key_token.
  const preInstallProbe = await admin(`${pool}/probe`, 'POST', { address, draft_key_token: draft.value.draft_key_token });
  assert.deepEqual(preInstallProbe.value, { ok: false, error: 'ssh_auth_failed' });

  // 3. Install draft public key on target SSH server -> probe succeeds and returns probe_token!
  targetUsers.ops.push(ssh2.utils.parseKey(draft.value.authorized_key));
  const okProbe = await admin(`${pool}/probe`, 'POST', { address, draft_key_token: draft.value.draft_key_token });
  assert.equal(okProbe.status, 201, JSON.stringify(okProbe.value));
  assert.equal(okProbe.value.ok, true);
  assert.match(okProbe.value.probe_token, /^spt_/);
  assert.equal(okProbe.value.target.host_key_sha256, targetSrv.fingerprint);

  // Seed an existing target with alias 'taken-alias' to prove alias collision does NOT burn draft_key_token or probe_token!
  const blocker = await admin(pool, 'POST', { alias: 'taken-alias', address: `draftuser@127.0.0.1:${targetSrv.port}` });
  assert.equal(blocker.status, 201);
  assert.equal((await admin(pool, 'POST', {
    alias: 'taken-alias',
    address,
    draft_key_token: draft.value.draft_key_token,
    probe_token: okProbe.value.probe_token,
  })).value.error, 'ssh_alias_in_use');

  // Retrying with a free alias succeeds in ONE step as verified=true with the EXACT pre-installed public key!
  const verifiedSave = await admin(pool, 'POST', {
    alias: 'edge-box',
    address,
    draft_key_token: draft.value.draft_key_token,
    probe_token: okProbe.value.probe_token,
  });
  assert.equal(verifiedSave.status, 201, JSON.stringify(verifiedSave.value));
  assert.equal(verifiedSave.value.verified, true);
  assert.equal(verifiedSave.value.host_key_sha256, targetSrv.fingerprint);
  assert.equal(verifiedSave.value.authorized_key, draft.value.authorized_key);

  // Replaying consumed draft_key_token fails cleanly, and passing draft_key_token to PUT /:id is rejected.
  assert.equal((await admin(pool, 'POST', { alias: 'replay-box', address, draft_key_token: draft.value.draft_key_token })).value.error, 'ssh_draft_key_expired');
  assert.equal((await admin(`${pool}/${verifiedSave.value.id}`, 'PUT', { draft_key_token: draft.value.draft_key_token })).value.error, 'invalid_ssh_target');

  // 4. Decoupled save with draft_key_token (NO probe_token) saves as verified=false with the EXACT draft key, then /:id/test passes immediately!
  const projDraft = await admin(`${project}/key-draft`, 'POST', { alias: 'proj-draft' });
  assert.equal(projDraft.status, 201);
  targetUsers.draftuser.push(ssh2.utils.parseKey(projDraft.value.authorized_key));
  const savedPending = await admin(project, 'POST', {
    alias: 'proj-draft',
    address: `draftuser@127.0.0.1:${targetSrv.port}`,
    draft_key_token: projDraft.value.draft_key_token,
  });
  assert.equal(savedPending.status, 201, JSON.stringify(savedPending.value));
  assert.equal(savedPending.value.verified, false);
  assert.equal(savedPending.value.authorized_key, projDraft.value.authorized_key);
  const laterTest = await admin(`${project}/${savedPending.value.id}/test`, 'POST', {});
  assert.equal(laterTest.value.ok, true);
  assert.equal(laterTest.value.needs_fingerprint_confirmation, true);

  // 5. Expired draft_key_token fails closed (never silently generates a different key).
  const prevDraftTtl = sshKeyDrafts.ttlMs;
  sshKeyDrafts.ttlMs = 1;
  t.after(() => { sshKeyDrafts.ttlMs = prevDraftTtl; });
  const shortDraft = await admin(`${pool}/key-draft`, 'POST', {});
  assert.equal(shortDraft.status, 201);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal((await admin(`${pool}/probe`, 'POST', { address, draft_key_token: shortDraft.value.draft_key_token })).value.error, 'ssh_draft_key_expired');
  assert.equal((await admin(pool, 'POST', { alias: 'expired-box', address, draft_key_token: shortDraft.value.draft_key_token })).value.error, 'ssh_draft_key_expired');
});

test('true legacy-schema database migration adds columns, disables all pre-existing hosts until sealed-key re-verification, and is idempotent across restarts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ssh-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'control.sqlite');
  const masterKey = Buffer.alloc(32, 0x42);
  const secrets = new SecretBox(masterKey);

  const jumpKey = genKey('ed25519');
  const behindKey = genKey('ed25519');
  const jumpPub = sshPublicKey(jumpKey);
  const behindPub = sshPublicKey(behindKey);
  const jumpId = '1'.repeat(48);
  const behindId = '2'.repeat(48);
  const pwId = '3'.repeat(48);

  // Real loopback SSH servers so we can verify Option A sealed-key re-verification after migration without re-pasting keys.
  const jumpSrv = await startMockSshServer(t, {
    hostKey: genKey('ed25519'),
    users: { ops: ssh2.utils.parseKey(jumpKey) },
    allowTcpip: true,
  });
  const targetSrv = await startMockSshServer(t, {
    hostKey: genKey('ed25519'),
    users: { deploy: ssh2.utils.parseKey(behindKey) },
  });

  // 1. Construct a genuine pre-#1434 SQLite database WITHOUT jump_host/jump_port/jump_username/jump_host_key_sha256/verified/verified_at.
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE accounts(id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('github_app','bot_account')),
      app_id TEXT, credentials TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE repositories(id TEXT PRIMARY KEY, full_name TEXT NOT NULL COLLATE NOCASE UNIQUE, owner_id TEXT NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id));
    CREATE TABLE ssh_targets(
      id TEXT PRIMARY KEY, owner_project TEXT REFERENCES repositories(id) ON DELETE CASCADE,
      alias TEXT NOT NULL COLLATE NOCASE, host TEXT NOT NULL, port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535),
      username TEXT NOT NULL, host_key_sha256 TEXT NOT NULL, auth TEXT NOT NULL CHECK(auth IN ('key','password')),
      sealed TEXT NOT NULL, route TEXT NOT NULL CHECK(route IN ('direct','proxy_jump','tunnel')),
      jump_id TEXT REFERENCES ssh_targets(id), allowed_roles TEXT NOT NULL,
      allow_untrusted_pr INTEGER NOT NULL DEFAULT 0 CHECK(allow_untrusted_pr IN (0,1)), public_key TEXT, relay_node TEXT,
      CHECK((route='proxy_jump')=(jump_id IS NOT NULL)), CHECK((auth='key')=(public_key IS NOT NULL)),
      CHECK(relay_node IS NULL OR route='tunnel'));
    CREATE UNIQUE INDEX ssh_target_alias ON ssh_targets(COALESCE(owner_project,''),alias);
    CREATE UNIQUE INDEX ssh_target_public_key ON ssh_targets(public_key) WHERE public_key IS NOT NULL;
    CREATE TABLE ssh_target_projects(
      repository_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL REFERENCES ssh_targets(id) ON DELETE CASCADE, PRIMARY KEY(repository_id,target_id));
  `);
  legacyDb.prepare("INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','A','bot_account','{}','2026-01-01T00:00:00Z')").run();
  legacyDb.prepare("INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','acme/app','1','acc1')").run();
  legacyDb.prepare(`INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,allowed_roles,allow_untrusted_pr,public_key)
    VALUES(?,'101','bastion','127.0.0.1',?,'ops',?,'key',?,'direct',NULL,'["dev"]',0,?)`).run(
    jumpId, jumpSrv.port, jumpSrv.fingerprint, secrets.seal({ private_key: jumpKey }, 'ssh-target:' + jumpId), jumpPub);
  legacyDb.prepare(`INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,allowed_roles,allow_untrusted_pr,public_key)
    VALUES(?,'101','behind','127.0.0.1',?,'deploy',?,'key',?,'proxy_jump',?,'["dev"]',0,?)`).run(
    behindId, targetSrv.port, targetSrv.fingerprint, secrets.seal({ private_key: behindKey }, 'ssh-target:' + behindId), jumpId, behindPub);
  legacyDb.prepare(`INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,allowed_roles,allow_untrusted_pr,public_key)
    VALUES(?,NULL,'old-pw','10.0.0.3',22,'root',?,'password',?,'direct',NULL,'["dev"]',0,NULL)`).run(
    pwId, 'SHA256:' + 'P'.repeat(43), secrets.seal({ password: 'old-password-123' }, 'ssh-target:' + pwId));
  const legacyCols = legacyDb.prepare('PRAGMA table_info(ssh_targets)').all().map(r => r.name);
  assert.equal(legacyCols.includes('verified'), false);
  assert.equal(legacyCols.includes('jump_host'), false);
  legacyDb.close();

  // 2. First Store open exercises real ALTER TABLE + backfill migration.
  const first = new Store(dbPath, masterKey);
  try {
    const newCols = first.all('PRAGMA table_info(ssh_targets)').map(r => r.name);
    for (const col of ['jump_host', 'jump_port', 'jump_username', 'jump_host_key_sha256', 'verified', 'verified_at']) {
      assert.ok(newCols.includes(col), `missing migrated column ${col}`);
    }

    const bastionRow = first.get('SELECT * FROM ssh_targets WHERE id=?', jumpId);
    assert.equal(bastionRow.route, 'tunnel');
    assert.equal(bastionRow.jump_id, null);
    assert.equal(bastionRow.verified, 0, 'legacy direct key row must start unverified until re-tested');
    assert.equal(bastionRow.verified_at, null);

    const behindRow = first.get('SELECT * FROM ssh_targets WHERE id=?', behindId);
    assert.equal(behindRow.route, 'tunnel');
    assert.equal(behindRow.jump_id, null);
    assert.equal(behindRow.jump_host, '127.0.0.1');
    assert.equal(behindRow.jump_port, jumpSrv.port);
    assert.equal(behindRow.jump_username, 'ops');
    assert.equal(behindRow.jump_host_key_sha256, jumpSrv.fingerprint);
    assert.equal(behindRow.verified, 0, 'legacy proxy_jump key row must start unverified until re-tested');
    const behindCred = first.secrets.open(behindRow.sealed, 'ssh-target:' + behindId);
    assert.equal(behindCred.private_key, behindKey);
    assert.equal(behindCred.jump_private_key, jumpKey);

    const pwRow = first.get('SELECT * FROM ssh_targets WHERE id=?', pwId);
    assert.equal(pwRow.auth, 'password');
    assert.equal(pwRow.route, 'tunnel');
    assert.equal(pwRow.verified, 0);
    assert.equal(pwRow.verified_at, null);

    // SshAccess must issue null because ALL legacy rows default to verified=0.
    assert.equal(sshAccess.issue({ store: first, repository: '101', task: 't1', role: 'dev', trusted: true, live: () => true }), null);

    // Option A: legacy key rows re-verify in place using control-plane sealed keys (no need to re-paste private keys).
    const reVerified = await testSshTarget(first, 'admin', behindId, '101');
    assert.equal(reVerified.ok, true, JSON.stringify(reVerified));
    assert.equal(reVerified.verified, true);
    const grantAfter = sshAccess.issue({ store: first, repository: '101', task: 't2', role: 'qa', trusted: true, live: () => true });
    assert.ok(grantAfter);
    assert.deepEqual(grantAfter.payload.allowed, [behindId], 'only re-verified legacy key row becomes usable');
    grantAfter.close();

    // Legacy password row cannot be re-verified via testSshTarget.
    assert.deepEqual(await testSshTarget(first, 'admin', pwId, null), { ok: false, error: 'ssh_password_not_supported' });
  } finally {
    first.close();
  }

  // 3. Reopen Store a SECOND time to prove migration idempotence (verified rows stay verified; unverified/password rows stay disabled).
  const reopened = new Store(dbPath, masterKey);
  t.after(() => reopened.close());
  const bastionAgain = reopened.get('SELECT * FROM ssh_targets WHERE id=?', jumpId);
  const behindAgain = reopened.get('SELECT * FROM ssh_targets WHERE id=?', behindId);
  const pwAgain = reopened.get('SELECT * FROM ssh_targets WHERE id=?', pwId);
  assert.equal(bastionAgain.verified, 0);
  assert.equal(behindAgain.verified, 1, 'second startup must preserve already re-verified key target');
  assert.ok(typeof behindAgain.verified_at === 'string' && behindAgain.verified_at.length > 0);
  assert.equal(behindAgain.jump_host, '127.0.0.1');
  assert.equal(behindAgain.jump_port, jumpSrv.port);
  assert.equal(reopened.secrets.open(behindAgain.sealed, 'ssh-target:' + behindId).jump_private_key, jumpKey);
  assert.equal(pwAgain.verified, 0);
  assert.equal(pwAgain.verified_at, null);

  // Mid-test state mutation (e.g. relay_node or verified changed while testSshTarget is in flight) is caught by current().
  const origCheckAuth = reopened.checkAuthorization.bind(reopened);
  let mutatedOnce = false;
  reopened.checkAuthorization = () => {
    origCheckAuth();
    if (!mutatedOnce) {
      mutatedOnce = true;
      reopened.run("UPDATE ssh_targets SET relay_node='edge-1' WHERE id=?", behindId);
    }
  };
  const midTestChanged = await testSshTarget(reopened, 'admin', behindId, '101');
  reopened.checkAuthorization = origCheckAuth;
  assert.deepEqual(midTestChanged, { ok: false, error: 'ssh_target_changed' });

  // Binding a legacy password / unverified global host is refused via API.
  const h = await harness(t), { admin } = await setup(h), acc = await account(admin);
  await repository(admin, acc.id, '101');
  h.store.run(`INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,host_key_sha256,auth,sealed,route,jump_id,allowed_roles,allow_untrusted_pr,public_key,verified)
    VALUES(?,NULL,'legacy-pw','10.0.0.9',22,'root',?,'password',?,'tunnel',NULL,'[]',0,NULL,0)`,
    pwId, 'SHA256:' + 'P'.repeat(43), h.store.secrets.seal({ password: 'secret-pw' }, 'ssh-target:' + pwId));
  assert.equal((await admin(`/api/repositories/101/ssh-targets/${pwId}/binding`, 'PUT', {})).value.error, 'ssh_target_unverified');
  assert.deepEqual((await admin(`/api/ssh-targets/${pwId}/test`, 'POST', {})).value, { ok: false, error: 'ssh_password_not_supported' });
});

test('custom uploaded private keys support OpenSSH/PKCS#8/encrypted passphrases, jump keys, key replacement, ssh_key_reused invariant, and full redaction', async t => {
  const h = await harness(t), { admin } = await setup(h), acc = await account(admin);
  await repository(admin, acc.id, '101');

  const targetHostKey = genKey('ed25519');
  const jumpHostKey = genKey('rsa');

  // Generate diverse user-supplied private keys:
  // 1) Passphrase-encrypted OpenSSH Ed25519 key
  const encEdPair = (() => {
    for (;;) {
      const p = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'ed-secret-passphrase', cipher: 'aes256-ctr' });
      if (!(ssh2.utils.parseKey(p.private, 'ed-secret-passphrase') instanceof Error) && !(ssh2.utils.parseKey(p.public) instanceof Error)) return p;
    }
  })();
  // 2) PKCS#8 Ed25519 key (unencrypted)
  const pkcs8Ed = generateKeyPairSync('ed25519');
  const pkcs8EdPem = pkcs8Ed.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  // 3) Passphrase-encrypted PKCS#8 RSA key (for separate jump host key)
  const pkcs8Rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pkcs8RsaEncPem = pkcs8Rsa.privateKey.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: 'jump-rsa-passphrase' }).toString();
  const pkcs1RsaPlain = pkcs8Rsa.privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
  // 4) Encrypted SEC1 ECDSA P-256 key (for edit key replacement)
  const ec256 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ec256EncPem = ec256.privateKey.export({ format: 'pem', type: 'sec1', cipher: 'aes-256-cbc', passphrase: 'ec-replace-pass' }).toString();
  const ec256Plain = ec256.privateKey.export({ format: 'pem', type: 'sec1' }).toString();

  const targetUsers = {
    tester: [
      ssh2.utils.parseKey(encEdPair.public),
      ssh2.utils.parseKey(ec256Plain),
    ],
    deploy: [],
  };
  const jumpUsers = {
    bastion: [ssh2.utils.parseKey(pkcs1RsaPlain)],
  };

  const targetSrv = await startMockSshServer(t, { hostKey: targetHostKey, users: targetUsers });
  const jumpSrv = await startMockSshServer(t, { hostKey: jumpHostKey, users: jumpUsers, allowTcpip: true });
  const pool = '/api/ssh-targets';
  const project = '/api/repositories/101/ssh-targets';
  const targetAddr = `tester@127.0.0.1:${targetSrv.port}`;
  const jumpAddr = `bastion@127.0.0.1:${jumpSrv.port}`;

  // 1. Encrypted private key without passphrase -> 400 ssh_private_key_passphrase_required; wrong passphrase -> 400 ssh_private_key_passphrase_invalid.
  const noPassProbe = await admin(`${pool}/probe`, 'POST', { address: targetAddr, private_key: encEdPair.private });
  assert.equal(noPassProbe.status, 400);
  assert.equal(noPassProbe.value.error, 'ssh_private_key_passphrase_required');
  assert.equal(noPassProbe.value.field, 'private_key');
  assert.equal(JSON.stringify(noPassProbe.value).includes('PRIVATE KEY'), false);

  const badPassProbe = await admin(`${pool}/probe`, 'POST', {
    address: targetAddr,
    private_key: encEdPair.private,
    private_key_passphrase: 'wrong-passphrase-value',
  });
  assert.equal(badPassProbe.status, 400);
  assert.equal(badPassProbe.value.error, 'ssh_private_key_passphrase_invalid');
  assert.equal(badPassProbe.value.field, 'private_key');
  assert.equal(JSON.stringify(badPassProbe.value).includes('wrong-passphrase-value'), false);

  // Orphan passphrase without private_key is rejected.
  const orphanPass = await admin(`${pool}/probe`, 'POST', { address: targetAddr, private_key_passphrase: 'orphan' });
  assert.equal(orphanPass.status, 400);
  assert.equal(orphanPass.value.error, 'invalid_ssh_credential');

  // Encrypted jump key without / with wrong jump passphrase returns field: 'jump_private_key'.
  const jumpNoPass = await admin(`${pool}/probe`, 'POST', {
    address: targetAddr,
    private_key: encEdPair.private,
    private_key_passphrase: 'ed-secret-passphrase',
    jump_address: jumpAddr,
    reuse_target_key_for_jump: false,
    jump_private_key: pkcs8RsaEncPem,
  });
  assert.equal(jumpNoPass.status, 400);
  assert.equal(jumpNoPass.value.error, 'ssh_private_key_passphrase_required');
  assert.equal(jumpNoPass.value.field, 'jump_private_key');

  const jumpBadPass = await admin(`${pool}/probe`, 'POST', {
    address: targetAddr,
    private_key: encEdPair.private,
    private_key_passphrase: 'ed-secret-passphrase',
    jump_address: jumpAddr,
    reuse_target_key_for_jump: false,
    jump_private_key: pkcs8RsaEncPem,
    jump_private_key_passphrase: 'bad-jump-pass',
  });
  assert.equal(jumpBadPass.status, 400);
  assert.equal(jumpBadPass.value.error, 'ssh_private_key_passphrase_invalid');
  assert.equal(jumpBadPass.value.field, 'jump_private_key');

  // 2. Valid probe with encrypted OpenSSH Ed25519 target key + separate encrypted PKCS#8 RSA jump key!
  const okProbe = await admin(`${pool}/probe`, 'POST', {
    address: targetAddr,
    private_key: encEdPair.private,
    private_key_passphrase: 'ed-secret-passphrase',
    jump_address: jumpAddr,
    reuse_target_key_for_jump: false,
    jump_private_key: pkcs8RsaEncPem,
    jump_private_key_passphrase: 'jump-rsa-passphrase',
  });
  assert.equal(okProbe.status, 201, JSON.stringify(okProbe.value));
  assert.equal(okProbe.value.ok, true);
  assert.equal(okProbe.value.target.host_key_sha256, targetSrv.fingerprint);
  assert.equal(okProbe.value.jump.host_key_sha256, jumpSrv.fingerprint);

  // One-step verified save using probe_token + encrypted keys: seals unencrypted keys on control plane, NEVER persists passphrases!
  const saved = await admin(pool, 'POST', {
    alias: 'custom-jump-host',
    address: targetAddr,
    private_key: encEdPair.private,
    private_key_passphrase: 'ed-secret-passphrase',
    jump_address: jumpAddr,
    reuse_target_key_for_jump: false,
    jump_private_key: pkcs8RsaEncPem,
    jump_private_key_passphrase: 'jump-rsa-passphrase',
    probe_token: okProbe.value.probe_token,
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.value));
  assert.equal(saved.value.verified, true);
  assert.equal(saved.value.key_source, 'custom');
  assert.equal(JSON.stringify(saved.value).includes('PRIVATE KEY'), false);
  assert.equal(JSON.stringify(saved.value).includes('ed-secret-passphrase'), false);
  assert.equal(JSON.stringify(saved.value).includes('jump-rsa-passphrase'), false);

  const savedId = saved.value.id;
  const sealedRow = h.store.get('SELECT sealed FROM ssh_targets WHERE id=?', savedId);
  const opened = h.store.secrets.open(sealedRow.sealed, 'ssh-target:' + savedId);
  assert.equal(opened.key_source, 'custom');
  assert.equal('private_key_passphrase' in opened, false, 'passphrase must never be stored in sealed payload');
  assert.equal('jump_private_key_passphrase' in opened, false, 'jump passphrase must never be stored in sealed payload');
  assert.equal(JSON.stringify(opened).includes('ed-secret-passphrase'), false);
  assert.equal(JSON.stringify(opened).includes('jump-rsa-passphrase'), false);

  // Subsequent POST /:id/test works with sealed decrypted keys (no passphrase needed again)!
  const retest = await admin(`${pool}/${savedId}/test`, 'POST', {});
  assert.equal(retest.value.ok, true);
  assert.equal(retest.value.verified, true);

  // GET /api/ssh-targets returns key_source='custom' and has_jump_private_key=true for super_admin, NEVER keys/passphrases.
  const listed = (await admin(pool)).value.targets.find(r => r.id === savedId);
  assert.equal(listed.key_source, 'custom');
  assert.equal(listed.has_jump_private_key, true);
  assert.equal(JSON.stringify(listed).includes('PRIVATE KEY'), false);
  assert.equal(JSON.stringify(listed).includes('passphrase'), false);

  // 3. ssh_key_reused (409) is strictly enforced on both /probe and POST when reusing the same key for a different target!
  const reuseProbe = await admin(`${pool}/probe`, 'POST', {
    address: targetAddr,
    private_key: encEdPair.private,
    private_key_passphrase: 'ed-secret-passphrase',
  });
  assert.equal(reuseProbe.status, 409);
  assert.equal(reuseProbe.value.error, 'ssh_key_reused');

  const reusePost = await admin(pool, 'POST', {
    alias: 'dup-key-host',
    address: targetAddr,
    private_key: encEdPair.private,
    private_key_passphrase: 'ed-secret-passphrase',
  });
  assert.equal(reusePost.status, 409);
  assert.equal(reusePost.value.error, 'ssh_key_reused');

  // 4. Direct save (without probe_token) with unencrypted PKCS#8 Ed25519 key saves as verified=false, key_source='custom',
  // then POST /:id/test + TOFU confirmation verifies & enables it cleanly!
  const pkcs8Save = await admin(project, 'POST', {
    alias: 'proj-pkcs8',
    address: `deploy@127.0.0.1:${targetSrv.port}`,
    private_key: pkcs8EdPem,
  });
  assert.equal(pkcs8Save.status, 201, JSON.stringify(pkcs8Save.value));
  assert.equal(pkcs8Save.value.verified, false);
  assert.equal(pkcs8Save.value.key_source, 'custom');
  assert.match(pkcs8Save.value.authorized_key, /^ssh-ed25519 /);
  targetUsers.deploy.push(ssh2.utils.parseKey(pkcs8Save.value.authorized_key));

  const pkcs8Test = await admin(`${project}/${pkcs8Save.value.id}/test`, 'POST', {});
  assert.equal(pkcs8Test.value.ok, true);
  assert.equal(pkcs8Test.value.needs_fingerprint_confirmation, true);
  const pkcs8Confirm = await admin(`${project}/${pkcs8Save.value.id}/test`, 'POST', { probe_token: pkcs8Test.value.probe_token });
  assert.equal(pkcs8Confirm.value.verified, true);

  // 5. Editing existing verified host to replace private key with encrypted SEC1 ECDSA P-256 (without probe_token)
  // resets verified=false while preserving pinned host key, and testing with the new key re-enables directly!
  const replaced = await admin(`${pool}/${savedId}`, 'PUT', {
    private_key: ec256EncPem,
    private_key_passphrase: 'ec-replace-pass',
  });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.value));
  assert.equal(replaced.value.verified, false);
  assert.equal(replaced.value.key_source, 'custom');
  assert.equal(replaced.value.host_key_sha256, targetSrv.fingerprint);
  assert.match(replaced.value.authorized_key, /^ecdsa-sha2-nistp256 /);

  const retestAfterReplace = await admin(`${pool}/${savedId}/test`, 'POST', {});
  assert.equal(retestAfterReplace.value.ok, true);
  assert.equal(retestAfterReplace.value.verified, true);

  // Rotating a custom-key host via regenerate_key=true switches key_source back to 'generated'!
  const rotatedBack = await admin(`${pool}/${savedId}`, 'PUT', { regenerate_key: true });
  assert.equal(rotatedBack.status, 200);
  assert.equal(rotatedBack.value.key_source, 'generated');
  assert.equal(rotatedBack.value.verified, false);

  // 6. Redaction & permission boundaries:
  // - project_admin never sees key_source, authorized_key, real address, or private keys.
  await admin('/api/users', 'POST', { username: 'pa-custom', password: 'ProjectAdminPassword123!', role: 'project_admin', repository_ids: ['101'] });
  const pa = h.client();
  await pa('/api/auth/login', 'POST', { username: 'pa-custom', password: 'ProjectAdminPassword123!' });
  const paTargets = await pa(project);
  assert.equal(paTargets.status, 200);
  assert.equal(paTargets.value.targets.length, 1);
  assert.equal(Object.hasOwn(paTargets.value.targets[0], 'key_source'), false);
  assert.equal(Object.hasOwn(paTargets.value.targets[0], 'authorized_key'), false);

  // - configuredRedactor redacts custom uploaded private key on project 101.
  const projSealed = h.store.get('SELECT sealed FROM ssh_targets WHERE id=?', pkcs8Save.value.id);
  const projPriv = h.store.secrets.open(projSealed.sealed, 'ssh-target:' + pkcs8Save.value.id).private_key;
  assert.equal(configuredRedactor(h.store, '101').text(`out ${projPriv} end`), 'out [REDACTED] end');

  // - redactEgress redacts passphrase keys at every depth.
  assert.deepEqual(redactEgress({
    private_key: 'k1',
    private_key_passphrase: 'p1',
    jump_private_key: 'k2',
    jump_private_key_passphrase: 'p2',
    alias: 'ok',
  }), {
    private_key: '[redacted]',
    private_key_passphrase: '[redacted]',
    jump_private_key: '[redacted]',
    jump_private_key_passphrase: '[redacted]',
    alias: 'ok',
  });

  // - audit records never contain key material or passphrases.
  const auditDump = JSON.stringify(h.store.all('SELECT * FROM audit'));
  assert.equal(auditDump.includes('PRIVATE KEY'), false);
  assert.equal(auditDump.includes('ed-secret-passphrase'), false);
  assert.equal(auditDump.includes('jump-rsa-passphrase'), false);
});
