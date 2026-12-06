import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fixtureStore } from '../../../fixtures/database-fixture.mjs';
import { hashPassword, randomId } from '../../../../dist/core/security.js';
import { session, actor as resolveSessionActor } from '../../../../dist/app/auth.js';
import { assertCurrent, authorize } from '../../../../dist/identity/authorization.js';
import {
  AGENT_TOKEN_LIMITS,
  authenticateAgentToken,
  createAgentToken,
  listAgentTokens,
  revokeAgentToken,
} from '../../../../dist/agent-api/tokens.js';
import { publicText } from '../../../../runner/credential-redaction.mjs';
import { scanPublicBoardText } from '../../../../dist/public-board/security-scan.js';

async function setupUser(store, { username = 'admin', role = 'super_admin' } = {}) {
  const id = randomId();
  const pw = await hashPassword('super-secret-password-123');
  store.run('INSERT INTO users(id,username,password_hash,role,active) VALUES(?,?,?,?,1)', id, username, pw, role);
  const sess = session(store, id);
  const req = { headers: { cookie: `bot_session=${sess.token}` } };
  const user = resolveSessionActor(store, req);
  return { id, user, sess };
}

function seedProject(store, id, fullName) {
  store.run("INSERT OR IGNORE INTO accounts(id,name,type,credentials,created_at) VALUES('acc1','Test','bot_account','{}','2026-12-05T00:00:00Z')");
  store.run('INSERT INTO repositories(id,account_id,full_name,owner_id) VALUES(?,?,?,?)', id, 'acc1', fullName, '10');
  store.run('INSERT INTO policies(repository_id) VALUES(?)', id);
  store.run("INSERT OR IGNORE INTO tenants(id,github_host,github_account_id,display_name) VALUES('github.com:10','github.com','10','owner')");
  store.run("INSERT OR REPLACE INTO identity_projects(project_id,tenant_id) VALUES(?,'github.com:10')", id);
}

test('Personal Agent API tokens store only hashes, attenuate capabilities, enforce revocation/expiry, and trigger redaction/scanners', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tokens-ut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());

  seedProject(store, '101', 'owner/alpha');
  seedProject(store, '102', 'owner/beta');
  const { id: userId, user } = await setupUser(store, { username: 'alice', role: 'super_admin' });

  // Create token with read + config pinned to repo 101
  const { token, record } = createAgentToken(store, user, {
    name: 'Local Claude Code',
    scopes: ['read', 'config'],
    project_ids: ['101'],
    expires_in_days: 30,
  });

  assert.match(token, /^bpat_[a-f0-9]{12}\.[a-f0-9]{48}$/);
  assert.equal(record.token_prefix, token.slice(0, 17));
  assert.deepEqual(record.scopes, ['read', 'config']);
  assert.deepEqual(record.project_ids, ['101']);
  assert.equal(record.status, 'active');

  // Database never stores raw token plaintext
  const dbRow = store.get('SELECT * FROM agent_api_tokens WHERE id=?', record.id);
  assert.ok(dbRow);
  assert.equal(JSON.stringify(dbRow).includes(token), false);

  // Listing returns metadata only (no raw token)
  const listed = listAgentTokens(store, user);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, record.id);
  assert.equal('token' in listed[0], false);

  // Self-identifying redactor & public board security scanner both catch bpat_ tokens
  const cleaned = publicText(`Authorization: Bearer ${token}`);
  assert.equal(cleaned.includes(token), false);
  assert.match(cleaned, /\[REDACTED\]/);
  const violation = scanPublicBoardText(`TOKEN = "${token}"\n`, 'builders/test.py');
  assert.equal(violation?.code, 'board_output_secret_blocked', 'board security scanner blocks bpat_ tokens');

  // Authenticating resolves a live ActorContext attenuated strictly below super_admin platform privileges
  const auth = authenticateAgentToken(store, `Bearer ${token}`);
  assert.equal(auth.user.id, userId);
  assert.equal(auth.actor.channel, 'api');
  // Allowed by token scopes ('read', 'config'):
  authorize(auth.actor, 'tasks.read', { project_id: '101' });
  authorize(auth.actor, 'config.write', { project_id: '101' });
  authorize(auth.actor, 'roles.edit', { project_id: '101' });
  authorize(auth.actor, 'schedules.manage', { project_id: '101' });
  // Denied even though owner is super_admin:
  assert.throws(() => authorize(auth.actor, 'platform.manage'), { code: 'capability_forbidden' });
  assert.throws(() => authorize(auth.actor, 'grants.manage'), { code: 'capability_forbidden' });
  assert.throws(() => authorize(auth.actor, 'tasks.write', { project_id: '101' }), { code: 'capability_forbidden' });
  assert.throws(() => authorize(auth.actor, 'knowledge.write', { project_id: '101' }), { code: 'capability_forbidden' });

  // Revoking hard-deletes the row, removes it from listAgentTokens, and fails both mid-flight and future auth
  const revoked = revokeAgentToken(store, user, record.id);
  assert.equal(revoked.deleted, true);
  assert.equal(store.get('SELECT * FROM agent_api_tokens WHERE id=?', record.id), undefined);
  assert.equal(listAgentTokens(store, user).length, 0);
  assert.throws(() => assertCurrent(auth.actor), { status: 401, code: 'invalid_agent_token' });
  assert.throws(() => authenticateAgentToken(store, `Bearer ${token}`), { status: 401, code: 'invalid_agent_token' });

  // Expired tokens fail authentication
  const { token: expToken, record: expRec } = createAgentToken(store, user, {
    name: 'Expiring',
    scopes: ['read'],
    expires_in_days: 1,
  });
  store.run('UPDATE agent_api_tokens SET expires_at=? WHERE id=?', Date.now() - 1000, expRec.id);
  assert.throws(() => authenticateAgentToken(store, `Bearer ${expToken}`), { status: 401, code: 'invalid_agent_token' });

  // Disabling the owner user immediately invalidates all active tokens
  const { token: activeToken } = createAgentToken(store, user, { name: 'Active', scopes: ['read'] });
  authenticateAgentToken(store, `Bearer ${activeToken}`);
  store.run('UPDATE users SET active=0 WHERE id=?', userId);
  assert.throws(() => authenticateAgentToken(store, `Bearer ${activeToken}`), { status: 401, code: 'invalid_agent_token' });
});

test('Agent token creation validates scopes, project access, TTL bounds, and active token cap', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-tokens-limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = fixtureStore(join(dir, 'control.sqlite'), randomBytes(32));
  t.after(() => store.closeAsync());

  seedProject(store, '201', 'owner/one');
  seedProject(store, '202', 'owner/two');
  const { user } = await setupUser(store, { username: 'bob', role: 'project_admin' });

  // project_admin without access to repo 201 cannot pin project_ids: ['201']
  assert.throws(() => createAgentToken(store, user, { name: 'Bad', scopes: ['read'], project_ids: ['201'] }), {
    status: 403,
    code: 'repository_forbidden',
  });
  assert.throws(() => createAgentToken(store, user, { name: 'Bad', scopes: [] }), {
    status: 400,
    code: 'invalid_token_scopes',
  });
  assert.throws(() => createAgentToken(store, user, { name: 'Bad', scopes: ['platform.manage'] }), {
    status: 400,
    code: 'invalid_token_scopes',
  });
  assert.throws(() => createAgentToken(store, user, { name: 'Bad', scopes: ['read'], expires_in_days: 999 }), {
    status: 400,
    code: 'invalid_expires_in_days',
  });

  // Active token cap
  for (let i = 0; i < AGENT_TOKEN_LIMITS.max_active_per_user; i++) {
    createAgentToken(store, user, { name: `Token ${i}`, scopes: ['read'] });
  }
  assert.throws(() => createAgentToken(store, user, { name: 'Overflow', scopes: ['read'] }), {
    status: 409,
    code: 'agent_token_limit_reached',
  });
});
