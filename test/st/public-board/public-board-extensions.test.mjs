import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicBoardFixture } from '../../fixtures/public-board-fixtures.mjs';
import { account, repository, testPassword } from '../../fixtures/helpers.mjs';
import { createModelGatewayHub } from '../../../dist/harness/model-gateway.js';
import { configuredRedactor, configuredRedactorFingerprint } from '../../../dist/core/redaction.js';
import { sshAccess } from '../../../dist/projects/ssh-access.js';
import { createProjectSecretEnvironment } from '../../../dist/projects/secrets.js';
import { RunnerClient } from '../../../manager/runner-client.mjs';
import { validateCall } from '../../../manager/project-runner-calls.mjs';

const botSecretBin = fileURLToPath(new URL('../../../runner/bot-secret.mjs', import.meta.url));
const daemonModulePath = fileURLToPath(new URL('../../../runner/daemon.mjs', import.meta.url));

/**
 * Starts a real child-process `runner/daemon.mjs` (in `BOT_LOCAL_EXECUTION=true` with isolated temp workspace)
 * wired to a real `createModelGatewayHub` (serving `secretAccess` & `sshAccess`) and exposes a `Manager`-compatible
 * `call()` interface over `POST /v1/projects/:id/execute`.
 */
async function realRunnerManagerFixture(t, repositoryId) {
  const root = mkdtempSync(join(tmpdir(), 'board-ext-runner-'));
  const sockDir = mkdtempSync('/tmp/bext-');
  const runnerSock = join(sockDir, 'runner.sock');
  const secretSock = join(sockDir, 'secret-agent.sock');
  const daemonToken = 'a'.repeat(64);

  const gw = createModelGatewayHub();
  const gwServer = http.createServer((req, res) => gw.handleIncoming(req, res));
  gwServer.on('upgrade', (req, socket, head) => gw.handleUpgrade(req, socket, head));
  gwServer.listen(0, '127.0.0.1');
  await once(gwServer, 'listening');
  const gwPort = gwServer.address().port;

  const bootScript = `
    import { startRunnerDaemon } from ${JSON.stringify(daemonModulePath)};
    const d = await startRunnerDaemon({
      socketPath: process.env.TEST_RUNNER_SOCK,
      token: process.env.TEST_DAEMON_TOKEN,
      ssh: false,
      secrets: {
        socketPath: process.env.TEST_SECRET_SOCK,
        upstream: { url: process.env.TEST_UPSTREAM_URL },
      },
    });
    process.stdout.write('READY\\n');
    const stop = async () => { await d.close(); process.exit(0); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  `;
  const daemonProc = spawn(process.execPath, ['--input-type=module', '-e', bootScript], {
    env: {
      PATH: process.env.PATH,
      BOT_LOCAL_EXECUTION: 'true',
      BOT_LOCAL_WORKSPACE: root,
      TEST_RUNNER_SOCK: runnerSock,
      TEST_SECRET_SOCK: secretSock,
      TEST_DAEMON_TOKEN: daemonToken,
      TEST_UPSTREAM_URL: `http://127.0.0.1:${gwPort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let daemonErr = '';
  daemonProc.stderr.on('data', chunk => { daemonErr += chunk.toString('utf8'); });
  await new Promise((resolveReady, rejectReady) => {
    let out = '';
    const onData = chunk => {
      out += chunk.toString('utf8');
      if (out.includes('READY')) {
        daemonProc.stdout.off('data', onData);
        resolveReady();
      }
    };
    daemonProc.stdout.on('data', onData);
    daemonProc.once('exit', code => rejectReady(new Error(`daemon exited early (${code}): ${daemonErr}`)));
    daemonProc.once('error', rejectReady);
  });

  t.after(async () => {
    if (daemonProc.exitCode === null) {
      daemonProc.kill('SIGTERM');
      await Promise.race([once(daemonProc, 'exit'), new Promise(r => setTimeout(r, 3000))]);
      if (daemonProc.exitCode === null) daemonProc.kill('SIGKILL');
    }
    await new Promise(resolve => { gwServer.close(resolve); gwServer.closeAllConnections?.(); });
    rmSync(sockDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  const client = new RunnerClient({ socketPath: runnerSock, token: daemonToken });
  const recordedCommands = [];
  const control = {
    computerState: 'ready',
    onWorkspaceCommand: null,
  };
  const manager = {
    async call(method, path, input) {
      if (method === 'GET' && path === `/v1/projects/${repositoryId}`) {
        return { repository_id: repositoryId, state: control.computerState, generation: 1, revision: 1 };
      }
      if (method === 'POST' && path === `/v1/projects/${repositoryId}/execute`) {
        // Enforce the real manager request schema validator on every runner call from extension-runner.ts.
        validateCall(input.request);
        if (input?.request?.type === 'workspace_command') {
          recordedCommands.push({
            command: input.request.command,
            hasSecrets: Boolean(input.secrets),
            hasSsh: Boolean(input.ssh),
          });
          if (typeof control.onWorkspaceCommand === 'function') {
            await control.onWorkspaceCommand(input);
          }
        }
        const rawReq = {
          ...input.request,
          operation_id: input.operation_id,
          ...(input.ssh ? { ssh: input.ssh } : {}),
          ...(input.secrets ? { secrets: input.secrets } : {}),
        };
        return await client.execute(rawReq, { timeoutMs: (rawReq.timeout_ms || 30_000) + 30_000 });
      }
      throw new Error(`unexpected manager call ${method} ${path}`);
    },
  };
  return { root, manager, recordedCommands, control };
}

async function stubBuiltInCollector(input) {
  mkdirSync(join(input.directory, 'board/data'), { recursive: true });
  mkdirSync(join(input.directory, 'public/data', String(input.repository.full_name)), { recursive: true });
  writeFileSync(
    join(input.directory, 'board/data/snapshot.json'),
    JSON.stringify({ repository: { name: input.repository.full_name }, generated_at: '2026-12-03T12:00:00Z' }),
  );
  writeFileSync(
    join(input.directory, 'board/data/manifest.json'),
    JSON.stringify({ schema: 'launchpad.board-manifest/v1', repository: input.repository.full_name, extensions: [] }),
  );
  writeFileSync(join(input.directory, 'summary.json'), JSON.stringify({ repo: input.repository.full_name }));
  writeFileSync(join(input.directory, 'config.json'), JSON.stringify({ bots: [], longOpenIssueDays: 30, internalContributors: {} }));
}

test('board extensions full lifecycle: CRUD, RBAC, narrow single-env read-only secrets, ephemeral GitHub token, dry_run, publish, fail-closed presigned URL rejection, built-in preservation, and delete', async t => {
  const runnerEnv = await realRunnerManagerFixture(t, '101');
  const f = await publicBoardFixture(t, stubBuiltInCollector, {
    manager: runnerEnv.manager,
    cooldownMs: 0,
  });
  const { h, boards, admin, owner, state } = f;
  await repository(admin, owner.id, '101');

  // Seed initial built-in board snapshot so active_path exists.
  await f.hook('seed-builtin');
  await boards.drain();
  const initialManifest = await f.get('/boards/octo/hello/data/manifest.json');
  assert.equal(initialManifest.status, 200);
  assert.deepEqual(initialManifest.data.extensions, []);

  // Create TWO project secret environments: 'board-obs' (bound) and 'prod-deploy' (forbidden to extension).
  const obsSecretVal = 'obs_secret_key_alpha_991122';
  const prodSecretVal = 'prod_deploy_secret_forbidden_887766';
  createProjectSecretEnvironment(h.store, '101', {
    name: 'board-obs',
    variables: [
      { name: 'OBS_BUCKET', is_secret: false, value: 'dm-e2e-reports' },
      { name: 'OBS_SK', is_secret: true, value: obsSecretVal },
    ],
  }, 'admin');
  createProjectSecretEnvironment(h.store, '101', {
    name: 'prod-deploy',
    variables: [
      { name: 'DEPLOY_KEY', is_secret: true, value: prodSecretVal },
    ],
  }, 'admin');

  // Verify neither declarative nor custom_app extensions can be enabled without an independent public board origin.
  const savedOriginRow = h.store.get("SELECT value FROM settings WHERE key='public_board.origin'");
  h.store.run("DELETE FROM settings WHERE key='public_board.origin'");
  const blockedCustom = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'prod-metrics',
    title: 'Production Metrics',
    render_mode: 'custom_app',
    enabled: true,
    entry_command: 'node collect.mjs',
    files: [
      { path: 'collect.mjs', content: 'console.log("ok")', encoding: 'utf8' },
      { path: 'app/index.html', content: '<h1>Metrics</h1>', encoding: 'utf8' },
    ],
  });
  assert.equal(blockedCustom.status, 409);
  assert.equal(blockedCustom.value.error, 'board_origin_required');
  const blockedDeclarative = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'blocked-decl',
    title: 'Blocked Declarative',
    render_mode: 'declarative',
    enabled: true,
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', content: 'console.log("ok")', encoding: 'utf8' }],
  });
  assert.equal(blockedDeclarative.status, 409);
  assert.equal(blockedDeclarative.value.error, 'board_origin_required');
  // Restore independent board origin for the rest of the lifecycle test.
  h.store.run("INSERT OR REPLACE INTO settings(key,value) VALUES('public_board.origin',?)", savedOriginRow.value);

  // Verify write-time secret plaintext rejection on creation.
  const leakedSource = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'leaky',
    title: 'Leaky',
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', content: `const k = ${JSON.stringify(obsSecretVal)};`, encoding: 'utf8' }],
  });
  assert.equal(leakedSource.status, 400);
  assert.equal(leakedSource.value.error, 'board_extension_secret_in_source');

  // Collection script that:
  // 1) Verifies bot-secret list only sees 'board-obs' (not 'prod-deploy', not '__board_github').
  // 2) Verifies bot-secret get 'board-obs' OBS_BUCKET & OBS_SK succeed.
  // 3) Verifies bot-secret get 'prod-deploy' DEPLOY_KEY fails with secret_environment_forbidden.
  // 4) Verifies bot-secret add 'board-obs' HACK --plain --value 1 fails with secret_write_forbidden.
  // 5) Verifies GITHUB_TOKEN works in-memory against BOT_GITHUB_API_URL.
  // 6) Verifies $BOARD_PREV_DIR is read-only and $BOARD_STATE_DIR persists an incrementing run counter.
  // 7) Writes valid launchpad.board-tab/v1 output to $BOARD_OUT_DIR/tab.json.
  const collectScript = `
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cli = ${JSON.stringify(botSecretBin)};
function runCli(args) {
  try {
    const out = execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, stdout: out, stderr: '' };
  } catch (err) {
    return { ok: false, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

const listed = runCli(['list', '--json']);
if (!listed.ok) throw new Error('list failed: ' + listed.stderr);
const envNames = JSON.parse(listed.stdout).environments.map(e => e.name);
if (JSON.stringify(envNames) !== JSON.stringify(['board-obs'])) {
  throw new Error('unexpected visible environments: ' + JSON.stringify(envNames));
}

const bucket = runCli(['get', 'board-obs', 'OBS_BUCKET']);
if (!bucket.ok || bucket.stdout !== 'dm-e2e-reports') throw new Error('OBS_BUCKET read failed');

const sk = runCli(['get', 'board-obs', 'OBS_SK']);
if (!sk.ok || sk.stdout.length < 10) throw new Error('OBS_SK read failed');

const crossEnv = runCli(['get', 'prod-deploy', 'DEPLOY_KEY']);
if (crossEnv.ok || !crossEnv.stderr.includes('secret_environment_forbidden')) {
  throw new Error('cross-env access was NOT denied: ' + JSON.stringify(crossEnv));
}

const writeAttempt = runCli(['add', 'board-obs', 'NEW_VAR', '--plain', '--value', '1']);
if (writeAttempt.ok || !writeAttempt.stderr.includes('secret_write_forbidden')) {
  throw new Error('write attempt was NOT denied: ' + JSON.stringify(writeAttempt));
}

// Verify ephemeral GITHUB_TOKEN works against mock GitHub API.
const ghRes = await fetch(process.env.BOT_GITHUB_API_URL + '/repos/octo/hello', {
  headers: { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN },
});
if (!ghRes.ok) throw new Error('GitHub API failed: ' + ghRes.status);
const ghMeta = await ghRes.json();

// Check $BOARD_PREV_DIR read-only and read prior run count from $BOARD_STATE_DIR.
let prevCount = 0;
const stateFile = join(process.env.BOARD_STATE_DIR, 'counter.json');
if (existsSync(stateFile)) {
  prevCount = JSON.parse(readFileSync(stateFile, 'utf8')).count || 0;
}
let prevTabSeen = false;
const prevTab = join(process.env.BOARD_PREV_DIR, 'tab.json');
if (existsSync(prevTab)) {
  prevTabSeen = true;
  let wrotePrev = false;
  try { writeFileSync(prevTab, 'mutated'); wrotePrev = true; } catch {}
  if (wrotePrev) throw new Error('BOARD_PREV_DIR was writable!');
}
const nextCount = prevCount + 1;
writeFileSync(stateFile, JSON.stringify({ count: nextCount }));

const tab = {
  schema: 'launchpad.board-tab/v1',
  generated_at: '2026-12-03T13:00:00Z',
  summary: 'E2E run #' + nextCount + ' for ' + ghMeta.full_name + ' (bucket=' + bucket.stdout + ', prev=' + prevTabSeen + ')',
  sections: [
    {
      id: 'kpi',
      type: 'kpi_strip',
      title: 'Overview',
      items: [
        { label: 'Run Count', value: nextCount, tone: 'good' },
        { label: 'Saw Prev', value: prevTabSeen ? 'yes' : 'no', tone: 'neutral' },
      ],
    },
  ],
};
writeFileSync(join(process.env.BOARD_OUT_DIR, 'tab.json'), JSON.stringify(tab, null, 2));
console.log('collected run #' + nextCount + ' mode=' + process.env.BOARD_RUN_MODE);
`;

  // Create declarative extension via HTTP API.
  const created = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'e2e',
    title: 'UI E2E 回归',
    sort_order: 10,
    entry_command: 'node collect.mjs',
    summary: 'Initial E2E collector',
    files: [{ path: 'collect.mjs', content: collectScript, encoding: 'utf8' }],
    triggers: {
      webhooks: [{ event: 'workflow_run', action: 'completed', workflow: 'ui-e2e-full-nightly.yml', branch: 'main' }],
      schedule: null,
      cooldown_ms: 0,
    },
    runtime: {
      timeout_seconds: 60,
      secret_environment: 'board-obs',
      ssh_target_aliases: [],
      github_read: true,
      checkout_default_branch: false,
      max_output_bytes: 5 * 1024 * 1024,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  assert.equal(created.value.extension.active_version, 1);
  assert.equal(created.value.extension.revision, 1);

  // Non-mutating dry_run runs the real script on the project computer and returns preview without changing live board or state.
  const tokensBefore = state.tokens;
  const revokedBefore = state.revoked;
  const dryRun = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'dry_run' });
  assert.equal(dryRun.status, 201, JSON.stringify(dryRun.value));
  assert.equal(dryRun.value.run.status, 'succeeded', JSON.stringify(dryRun.value.run));
  assert.equal(dryRun.value.run.mode, 'dry_run');
  assert.equal(dryRun.value.run.preview.schema_valid, true);
  assert.match(dryRun.value.run.preview.tab_preview.summary, /E2E run #1 for octo\/hello \(bucket=dm-e2e-reports, prev=false\)/);
  assert.ok(state.tokens > tokensBefore, 'ephemeral GitHub read token should have been minted');
  assert.ok(state.revoked > revokedBefore, 'ephemeral GitHub read token should have been revoked immediately');
  // Ensure GitHub token NEVER entered manager request.command.
  assert.ok(runnerEnv.recordedCommands.every(c => !c.command.includes('ghs_fixture_read')));
  // Dry-run must NOT have published tab.json!
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/e2e/tab.json')).status, 404);

  // First publish: state counter starts at #1 (proving dry_run did NOT pollute $BOARD_STATE_DIR!), publishes tab.json & manifest.json.
  const pub1 = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'publish' });
  assert.equal(pub1.status, 201, JSON.stringify(pub1.value));
  assert.equal(pub1.value.run.status, 'succeeded', JSON.stringify(pub1.value.run));
  const servedTab1 = await f.get('/boards/octo/hello/data/ext/e2e/tab.json');
  assert.equal(servedTab1.status, 200);
  assert.match(servedTab1.data.summary, /E2E run #1 .* prev=false/);

  const manifestAfterPub1 = await f.get('/boards/octo/hello/data/manifest.json');
  assert.equal(manifestAfterPub1.status, 200);
  assert.equal(manifestAfterPub1.data.extensions.length, 1);
  assert.equal(manifestAfterPub1.data.extensions[0].slug, 'e2e');
  assert.equal(manifestAfterPub1.data.extensions[0].published, true);
  assert.equal(manifestAfterPub1.data.extensions[0].data_path, './data/ext/e2e/tab.json');

  // Second publish: sees prior $BOARD_STATE_DIR (count=2) AND read-only $BOARD_PREV_DIR (prev=true)!
  const pub2 = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'publish' });
  assert.equal(pub2.status, 201);
  assert.equal(pub2.value.run.status, 'succeeded', JSON.stringify(pub2.value.run));
  const servedTab2 = await f.get('/boards/octo/hello/data/ext/e2e/tab.json');
  assert.equal(servedTab2.status, 200);
  assert.match(servedTab2.data.summary, /E2E run #2 .* prev=true/);

  // Draft dry-run writing active HTML under $BOARD_OUT_DIR root is blocked fail-closed (no stored XSS under /data/*).
  const activeHtmlDraft = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', {
    mode: 'dry_run',
    draft: {
      entry_command: 'node collect.mjs',
      files: [{
        path: 'collect.mjs',
        encoding: 'utf8',
        content: `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
writeFileSync(join(process.env.BOARD_OUT_DIR, 'evil.html'), '<script>alert(1)</script>');
writeFileSync(join(process.env.BOARD_OUT_DIR, 'tab.json'), JSON.stringify({
  schema: 'launchpad.board-tab/v1',
  generated_at: '2026-12-03T14:00:00Z',
  sections: [],
}));`,
      }],
    },
  });
  assert.equal(activeHtmlDraft.status, 201);
  assert.equal(activeHtmlDraft.value.run.status, 'rejected');
  assert.equal(activeHtmlDraft.value.run.error_code, 'board_output_active_content_blocked');

  // Draft dry-run dynamically generating a presigned URL at runtime (e.g. from an OBS SDK) is rejected fail-closed!
  const presignedDraft = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', {
    mode: 'dry_run',
    draft: {
      entry_command: 'node collect.mjs',
      files: [{
        path: 'collect.mjs',
        encoding: 'utf8',
        content: `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const qs = [['AccessKeyId', 'HPUA999'], ['Expires', '1800000000'], ['Signature', 'SIG_RUNTIME']].map(p => p.join('=')).join('&');
writeFileSync(join(process.env.BOARD_OUT_DIR, 'tab.json'), JSON.stringify({
  schema: 'launchpad.board-tab/v1',
  generated_at: '2026-12-03T14:00:00Z',
  summary: 'https://obs.example.com/report.html?' + qs,
  sections: [],
}));`,
      }],
    },
  });
  assert.equal(presignedDraft.status, 201);
  assert.equal(presignedDraft.value.run.status, 'rejected');
  assert.equal(presignedDraft.value.run.error_code, 'board_output_presigned_url_blocked');

  // Update extension to v2 that leaks the registered OBS_SK secret at runtime -> publish MUST be rejected fail-closed,
  // keeping prior healthy v1 tab.json (run #2) intact on HTTP!
  const updV2 = await admin('/api/repositories/101/board/extensions/e2e', 'PUT', {
    expected_revision: 1,
    summary: 'Broken v2 that prints OBS_SK into tab.json',
    files: [{
      path: 'collect.mjs',
      encoding: 'utf8',
      content: `
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const sk = execFileSync(process.execPath, [${JSON.stringify(botSecretBin)}, 'get', 'board-obs', 'OBS_SK'], { encoding: 'utf8' });
writeFileSync(join(process.env.BOARD_OUT_DIR, 'tab.json'), JSON.stringify({
  schema: 'launchpad.board-tab/v1',
  generated_at: '2026-12-03T14:05:00Z',
  summary: 'leaked: ' + sk,
  sections: [],
}));`,
    }],
  });
  assert.equal(updV2.status, 200);
  assert.equal(updV2.value.version_created, true);
  assert.equal(updV2.value.extension.active_version, 2);
  assert.equal(updV2.value.extension.revision, 2);

  // Stale expected_revision conflicts with 409.
  const staleUpd = await admin('/api/repositories/101/board/extensions/e2e', 'PUT', {
    expected_revision: 1,
    title: 'Stale',
  });
  assert.equal(staleUpd.status, 409);
  assert.equal(staleUpd.value.error, 'board_extension_revision_conflict');

  const pubRejected = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'publish' });
  assert.equal(pubRejected.status, 201);
  assert.equal(pubRejected.value.run.status, 'rejected');
  assert.equal(pubRejected.value.run.error_code, 'board_output_secret_blocked');
  assert.ok(!JSON.stringify(pubRejected.value).includes(obsSecretVal), 'secret plaintext must never leak in run response');

  // Previous healthy published tab.json is still served untouched!
  const stillHealthy = await f.get('/boards/octo/hello/data/ext/e2e/tab.json');
  assert.equal(stillHealthy.status, 200);
  assert.match(stillHealthy.data.summary, /E2E run #2/);

  // Rollback back to v1 and verify built-in board re-collect preserves published extension data & manifest!
  const rolled = await admin('/api/repositories/101/board/extensions/e2e/rollback', 'POST', {
    expected_revision: 2,
    version: 1,
  });
  assert.equal(rolled.status, 201);
  assert.equal(rolled.value.extension.active_version, 1);

  await f.hook('recollect-builtin');
  await boards.drain();
  const afterBuiltinTab = await f.get('/boards/octo/hello/data/ext/e2e/tab.json');
  assert.equal(afterBuiltinTab.status, 200);
  assert.match(afterBuiltinTab.data.summary, /E2E run #2/);
  const afterBuiltinManifest = await f.get('/boards/octo/hello/data/manifest.json');
  assert.equal(afterBuiltinManifest.data.extensions.length, 1);
  assert.equal(afterBuiltinManifest.data.extensions[0].slug, 'e2e');

  // Webhook workflow_run.completed triggers active collection via boards.drainExtensions() -> increments counter to #3!
  await h.hook(owner.path, owner.secret, 'wf-e2e-nightly', {
    action: 'completed',
    repository: { id: 101, full_name: 'octo/hello', private: false },
    workflow: { name: 'UI E2E', path: '.github/workflows/ui-e2e-full-nightly.yml' },
    workflow_run: { id: 99901, head_branch: 'main', conclusion: 'success', head_sha: 'c'.repeat(40) },
  }, { 'X-GitHub-Event': 'workflow_run' });
  await boards.drainExtensions();
  // Wait for active background extension run to finish.
  await Promise.all(boards.workingForProject('101'));
  const servedTab3 = await f.get('/boards/octo/hello/data/ext/e2e/tab.json');
  assert.equal(servedTab3.status, 200);
  assert.match(servedTab3.data.summary, /E2E run #3/);

  // Check ephemeral task directories on the project computer were cleaned up (zero residue!).
  const tasksDir = join(runnerEnv.root, 'tasks');
  if (existsSync(tasksDir)) {
    const { readdirSync } = await import('node:fs');
    assert.deepEqual(readdirSync(tasksDir), [], 'board collection must remove its ephemeral workspace dir on completion');
  }

  // Verify project admin (config.write) can manage extensions up to 20 MiB but cannot exceed 20 MiB output limit,
  // while a user without access to repo 101 is denied with 403!
  const otherPw = testPassword();
  await admin('/api/users', 'POST', { username: 'outsider', password: otherPw, repository_ids: [] });
  const outsider = h.client();
  assert.equal((await outsider('/api/auth/login', 'POST', { username: 'outsider', password: otherPw })).status, 200);
  assert.equal((await outsider('/api/repositories/101/board/extensions')).status, 403);
  assert.equal((await outsider('/api/repositories/101/board/extensions', 'POST', {
    slug: 'nope', title: 'Nope', entry_command: 'echo 1', files: [{ path: 'a.sh', content: 'echo 1', encoding: 'utf8' }],
  })).status, 403);

  const projAdminPw = testPassword();
  await admin('/api/users', 'POST', { username: 'projadmin', password: projAdminPw, repository_ids: ['101'] });
  const projAdmin = h.client();
  assert.equal((await projAdmin('/api/auth/login', 'POST', { username: 'projadmin', password: projAdminPw })).status, 200);
  const tooBigOutput = await projAdmin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'huge',
    title: 'Huge',
    entry_command: 'echo 1',
    files: [{ path: 'a.sh', content: 'echo 1', encoding: 'utf8' }],
    runtime: { max_output_bytes: 50 * 1024 * 1024 },
  });
  assert.equal(tooBigOutput.status, 403);
  assert.equal(tooBigOutput.value.error, 'board_extension_output_limit_super_admin_only');

  // Reject version override when mode is 'publish' (must rollback first).
  const versionOnPublish = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'publish', version: 1 });
  assert.equal(versionOnPublish.status, 400);
  assert.equal(versionOnPublish.value.error, 'board_extension_version_dry_run_only');

  // Draft dry-run writing an unsupported archive (.zip) under $BOARD_OUT_DIR is rejected fail-closed.
  const zipDraft = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', {
    mode: 'dry_run',
    draft: {
      entry_command: 'node collect.mjs',
      files: [{
        path: 'collect.mjs',
        encoding: 'utf8',
        content: `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
writeFileSync(join(process.env.BOARD_OUT_DIR, 'bundle.zip'), Buffer.from('PK\\x03\\x04fake-archive'));
writeFileSync(join(process.env.BOARD_OUT_DIR, 'tab.json'), JSON.stringify({
  schema: 'launchpad.board-tab/v1',
  generated_at: '2026-12-03T14:00:00Z',
  sections: [],
}));`,
      }],
    },
  });
  assert.equal(zipDraft.status, 201);
  assert.equal(zipDraft.value.run.status, 'rejected');
  assert.equal(zipDraft.value.run.error_code, 'board_output_unsupported_file_type');

  // Draft dry-run writing a NUL-prefixed binary PNG containing a presigned URL is rejected fail-closed.
  const binaryPresignedDraft = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', {
    mode: 'dry_run',
    draft: {
      entry_command: 'node collect.mjs',
      files: [{
        path: 'collect.mjs',
        encoding: 'utf8',
        content: `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const qs = [['X-Amz-Signature', 'deadbeef9999']].map(p => p.join('=')).join('&');
writeFileSync(join(process.env.BOARD_OUT_DIR, 'chart.png'), Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]),
  Buffer.from('https://s3.example.com/chart.png?' + qs),
]));
writeFileSync(join(process.env.BOARD_OUT_DIR, 'tab.json'), JSON.stringify({
  schema: 'launchpad.board-tab/v1',
  generated_at: '2026-12-03T14:00:00Z',
  sections: [],
}));`,
      }],
    },
  });
  assert.equal(binaryPresignedDraft.status, 201);
  assert.equal(binaryPresignedDraft.value.run.status, 'rejected');
  assert.equal(binaryPresignedDraft.value.run.error_code, 'board_output_presigned_url_blocked');

  // Disable -> tab.json immediately 404s and publish is rejected -> re-enable immediately restores HTTP 200 & manifest!
  const currentRev = rolled.value.extension.revision;
  const disabled = await admin('/api/repositories/101/board/extensions/e2e', 'PUT', {
    expected_revision: currentRev,
    enabled: false,
  });
  assert.equal(disabled.status, 200);
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/e2e/tab.json')).status, 404);
  const manifestDisabled = await f.get('/boards/octo/hello/data/manifest.json');
  assert.deepEqual(manifestDisabled.data.extensions, []);
  const publishDisabled = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'publish' });
  assert.equal(publishDisabled.status, 409);
  assert.equal(publishDisabled.value.error, 'board_extension_disabled');

  const reenabled = await admin('/api/repositories/101/board/extensions/e2e', 'PUT', {
    expected_revision: disabled.value.extension.revision,
    enabled: true,
  });
  assert.equal(reenabled.status, 200);
  const restoredTab = await f.get('/boards/octo/hello/data/ext/e2e/tab.json');
  assert.equal(restoredTab.status, 200);
  assert.match(restoredTab.data.summary, /E2E run #3/);
  const restoredManifest = await f.get('/boards/octo/hello/data/manifest.json');
  assert.equal(restoredManifest.data.extensions.length, 1);
  assert.equal(restoredManifest.data.extensions[0].published, true);

  // Verify project computer in 'busy' state is still accepted for concurrent board collection!
  runnerEnv.control.computerState = 'busy';
  const busyDryRun = await admin('/api/repositories/101/board/extensions/e2e/runs', 'POST', { mode: 'dry_run' });
  assert.equal(busyDryRun.status, 201);
  assert.equal(busyDryRun.value.run.status, 'succeeded', JSON.stringify(busyDryRun.value.run));
  runnerEnv.control.computerState = 'ready';

  // Delete extension -> purges DB, private state dir, and removes ext from live manifest & HTTP!
  const deleted = await admin('/api/repositories/101/board/extensions/e2e', 'DELETE', {});
  assert.equal(deleted.status, 200);
  assert.equal(deleted.value.deleted, true);
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/e2e/tab.json')).status, 404);
  const manifestAfterDelete = await f.get('/boards/octo/hello/data/manifest.json');
  assert.deepEqual(manifestAfterDelete.data.extensions, []);
});

test('narrow SshAccess allowedAliases only grants explicitly checked verified targets', t => {
  // Direct unit/integration check against sshAccess with a real SQLite Store.
  const dir = mkdtempSync(join(tmpdir(), 'ssh-narrow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return import('../../../dist/storage/database.js').then(({ Store }) => {
    const store = new Store(join(dir, 'test.sqlite'), Buffer.alloc(32, 9));
    t.after(() => store.close());
    const now = new Date().toISOString();
    store.run(`INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('a1','App','github_app','{}',?)`, now);
    store.run(`INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','octo/hello','10','a1')`);
    for (const [id, alias, pubKey] of [
      ['1'.repeat(48), 'obs-jump', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIObsJumpKey111111111111111111111111'],
      ['2'.repeat(48), 'prod-db', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIProdDbKey2222222222222222222222222'],
    ]) {
      store.run(
        `INSERT INTO ssh_targets(id,owner_project,alias,host,port,username,auth,sealed,host_key_sha256,public_key,verified,verified_at,allow_untrusted_pr)
         VALUES(?,'101',?,'10.0.0.1',22,'bot','key','{}','SHA256:abc',?,1,?,0)`,
        id, alias, pubKey, now,
      );
    }
    const narrow = sshAccess.issue({
      store,
      repository: '101',
      task: 'board-ext:test',
      trusted: true,
      live: () => true,
      allowedAliases: ['obs-jump'],
    });
    assert.ok(narrow);
    try {
      assert.deepEqual(narrow.payload.targets.map(t => t.alias), ['obs-jump']);
      assert.deepEqual(narrow.payload.allowed, ['1'.repeat(48)]);
    } finally {
      narrow.close();
    }
    // Empty alias list grants nothing (null).
    const none = sshAccess.issue({
      store,
      repository: '101',
      task: 'board-ext:none',
      trusted: true,
      live: () => true,
      allowedAliases: [],
    });
    assert.equal(none, null);
  });
});

test('board extension supports checkout_default_branch without actor identity, rejects github_read on bot_account, and aborts in-flight publish when deleted or disabled', async t => {
  const runnerEnv = await realRunnerManagerFixture(t, '101');
  const f = await publicBoardFixture(t, stubBuiltInCollector, {
    manager: runnerEnv.manager,
    cooldownMs: 0,
  });
  const { h, boards, admin, owner, state } = f;
  await repository(admin, owner.id, '101');
  await f.hook('seed-builtin-2');
  await boards.drain();

  // Configure fake GitHub git tree so prepareDefaultBranchCheckout populates $BOARD_REPO_DIR without github.authorEmail().
  const commitSha = '1'.repeat(40);
  const treeSha = '2'.repeat(40);
  const blobContent = 'checked-out-default-branch-ok';
  const blobBytes = Buffer.from(blobContent, 'utf8');
  const blobSha = createHash('sha1').update(`blob ${blobBytes.length}\0`).update(blobBytes).digest('hex');
  state.git = {
    commitSha,
    treeSha,
    tree: [{ path: 'metrics/source.txt', mode: '100644', type: 'blob', sha: blobSha }],
    blobs: { [blobSha]: blobContent },
  };

  const checkoutExt = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'repo-read',
    title: 'Repo Checkout',
    entry_command: 'node collect.mjs',
    files: [{
      path: 'collect.mjs',
      encoding: 'utf8',
      content: `
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const content = readFileSync(join(process.env.BOARD_REPO_DIR, 'metrics/source.txt'), 'utf8').trim();
writeFileSync(join(process.env.BOARD_OUT_DIR, 'tab.json'), JSON.stringify({
  schema: 'launchpad.board-tab/v1',
  generated_at: '2026-12-04T00:00:00Z',
  summary: 'repo:' + content,
  sections: [],
}));`,
    }],
    runtime: {
      checkout_default_branch: true,
      github_read: false,
    },
  });
  assert.equal(checkoutExt.status, 201, JSON.stringify(checkoutExt.value));
  const checkoutRun = await admin('/api/repositories/101/board/extensions/repo-read/runs', 'POST', { mode: 'publish' });
  assert.equal(checkoutRun.status, 201, JSON.stringify(checkoutRun.value));
  assert.equal(checkoutRun.value.run.status, 'succeeded', JSON.stringify(checkoutRun.value.run));
  const servedCheckout = await f.get('/boards/octo/hello/data/ext/repo-read/tab.json');
  assert.equal(servedCheckout.status, 200);
  assert.equal(servedCheckout.data.summary, 'repo:checked-out-default-branch-ok');

  // Race test 1: disable extension while publish is paused in-flight -> publish MUST abort without resurrecting files!
  let releaseDisablePause;
  let reachedDisablePause;
  const disablePaused = new Promise(resolve => { reachedDisablePause = resolve; });
  runnerEnv.control.onWorkspaceCommand = async () => {
    reachedDisablePause();
    await new Promise(resolve => { releaseDisablePause = resolve; });
  };
  const inFlightDisablePub = admin('/api/repositories/101/board/extensions/repo-read/runs', 'POST', { mode: 'publish' });
  await disablePaused;
  const disableResp = await admin('/api/repositories/101/board/extensions/repo-read', 'PUT', {
    expected_revision: checkoutExt.value.extension.revision,
    enabled: false,
  });
  assert.equal(disableResp.status, 200);
  // Immediately 404 even while the publish run is still paused in flight.
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/repo-read/tab.json')).status, 404);
  runnerEnv.control.onWorkspaceCommand = null;
  releaseDisablePause();
  const abortedDisablePub = await inFlightDisablePub;
  assert.equal(abortedDisablePub.status, 201);
  assert.equal(abortedDisablePub.value.run.status, 'failed');
  assert.equal(abortedDisablePub.value.run.error_code, 'board_extension_publish_aborted');
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/repo-read/tab.json')).status, 404);

  // Re-enable, then Race test 2: DELETE extension while publish is paused in-flight -> publish MUST abort cleanly
  // (no crash on finishRun, no resurrected data/ext/ or state/published-ext/ directories!).
  const reEnabled = await admin('/api/repositories/101/board/extensions/repo-read', 'PUT', {
    expected_revision: disableResp.value.extension.revision,
    enabled: true,
  });
  assert.equal(reEnabled.status, 200);
  let releaseDeletePause;
  let reachedDeletePause;
  const deletePaused = new Promise(resolve => { reachedDeletePause = resolve; });
  runnerEnv.control.onWorkspaceCommand = async () => {
    reachedDeletePause();
    await new Promise(resolve => { releaseDeletePause = resolve; });
  };
  const inFlightDeletePub = admin('/api/repositories/101/board/extensions/repo-read/runs', 'POST', { mode: 'publish' });
  await deletePaused;
  const deleteResp = await admin('/api/repositories/101/board/extensions/repo-read', 'DELETE', {});
  assert.equal(deleteResp.status, 200);
  runnerEnv.control.onWorkspaceCommand = null;
  releaseDeletePause();
  const abortedDeletePub = await inFlightDeletePub;
  assert.equal(abortedDeletePub.status, 201);
  assert.equal(abortedDeletePub.value.run.status, 'failed');
  assert.equal(abortedDeletePub.value.run.error_code, 'board_extension_publish_aborted');
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/repo-read/tab.json')).status, 404);
  const boardRoot = join(boards.directory, owner.id, '101');
  assert.equal(existsSync(join(boardRoot, 'state/extensions/repo-read')), false);
  assert.equal(existsSync(join(boardRoot, 'state/published-ext/repo-read')), false);

  // Bot-account repository MUST refuse runtime.github_read=true both at config write time and at runtime fail-closed!
  const botAcc = await account(admin, { name: 'PAT Bot', type: 'bot_account', token: 'ghp_longlivedpat12345678901234567890' });
  await repository(admin, botAcc.id, '202');
  const blockedPatCreate = await admin('/api/repositories/202/board/extensions', 'POST', {
    slug: 'pat-test',
    title: 'PAT Test',
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', content: 'console.log(1)', encoding: 'utf8' }],
    runtime: { github_read: true },
  });
  assert.equal(blockedPatCreate.status, 400);
  assert.equal(blockedPatCreate.value.error, 'board_github_read_requires_github_app');

  // Even if stored runtime_json has github_read=true (e.g. account switched to bot_account later), runtime fails closed!
  const patSafeExt = await admin('/api/repositories/202/board/extensions', 'POST', {
    slug: 'pat-safe',
    title: 'PAT Safe',
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', content: 'console.log(1)', encoding: 'utf8' }],
    runtime: { github_read: false },
  });
  assert.equal(patSafeExt.status, 201);
  h.store.run(
    `UPDATE public_board_extensions SET runtime_json=? WHERE id=?`,
    JSON.stringify({ ...patSafeExt.value.extension.runtime, github_read: true }),
    patSafeExt.value.extension.id,
  );
  const patRuntimeRun = await admin('/api/repositories/202/board/extensions/pat-safe/runs', 'POST', { mode: 'dry_run' });
  assert.equal(patRuntimeRun.status, 201);
  assert.equal(patRuntimeRun.value.run.status, 'rejected');
  assert.equal(patRuntimeRun.value.run.error_code, 'board_github_read_requires_github_app');
});

test('custom_app assets and generated pages/ are served on an independent public board origin and return 404 when disabled, deleted, or on shared host', async t => {
  const runnerEnv = await realRunnerManagerFixture(t, '101');
  const f = await publicBoardFixture(t, stubBuiltInCollector, {
    manager: runnerEnv.manager,
    cooldownMs: 0,
  });
  const { h, boards, admin, owner } = f;
  await repository(admin, owner.id, '101');
  await f.hook('seed-builtin-custom-app');
  await boards.drain();

  // Configure an independent public board origin (distinct host from console/webhook).
  const boardOrigin = 'https://boards.example.test';
  h.store.run(
    "INSERT OR REPLACE INTO settings(key,value) VALUES('public_board.origin',?)",
    JSON.stringify({ origin: boardOrigin, checked_at: new Date().toISOString() }),
  );

  const created = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'prod-metrics',
    title: 'Production Metrics App',
    render_mode: 'custom_app',
    enabled: true,
    entry_command: 'node collect.mjs',
    files: [
      {
        path: 'collect.mjs',
        encoding: 'utf8',
        content: `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
writeFileSync(join(process.env.BOARD_OUT_DIR, 'metrics.json'), JSON.stringify({ latency_ms: 42 }));
writeFileSync(join(process.env.BOARD_OUT_DIR, 'notes.txt'), 'lower=late%2fadded%2bsecret%3d778899 mixed=late%2Fadded%2bsecret%3D778899 pre=pre%2fenc%2bval%3d9900\\n');
mkdirSync(join(process.env.BOARD_OUT_DIR, 'pages'), { recursive: true });
writeFileSync(join(process.env.BOARD_OUT_DIR, 'pages/detail.html'), '<!doctype html><title>Detail</title><p>ok-detail</p>');
`,
      },
      { path: 'app/index.html', encoding: 'utf8', content: '<!doctype html><h1>Prod Metrics</h1><script src="./app.js"></script>' },
      { path: 'app/app.js', encoding: 'utf8', content: 'console.log("prod-metrics-ready", "late/added+secret=778899", "late%2fadded%2bsecret%3d778899", "late%2Fadded%2bsecret%3D778899", "pre%2fenc%2bval%3d9900");' },
    ],
    runtime: {
      github_read: true,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));

  // Register a secret with non-alphanumeric characters to test lowercase/mixed-case percent-encoded leak blocking in pages/leak.js and data/leak.txt.
  const specialSecretVal = 'obs/secret+token=424242';
  const preEncodedSecretVal = 'tok%2Falready%2Bencoded%3D77';
  createProjectSecretEnvironment(h.store, '101', {
    name: 'pct-secret-env',
    variables: [
      { name: 'SPECIAL_SK', is_secret: true, value: specialSecretVal },
      { name: 'PRE_ENCODED_SK', is_secret: true, value: preEncodedSecretVal },
    ],
  }, 'admin');

  for (const [label, writeStmt] of [
    ['base64 GITHUB_TOKEN in pages/leak.js', `
      mkdirSync(join(process.env.BOARD_OUT_DIR, 'pages'), { recursive: true });
      const b64 = Buffer.from(process.env.GITHUB_TOKEN || '', 'utf8').toString('base64');
      writeFileSync(join(process.env.BOARD_OUT_DIR, 'pages/leak.js'), 'window.x = "' + b64 + '";\\n');
    `],
    ['lowercase percent-encoded project secret in pages/leak.js', `
      mkdirSync(join(process.env.BOARD_OUT_DIR, 'pages'), { recursive: true });
      const val = execFileSync(process.execPath, [${JSON.stringify(botSecretBin)}, 'get', 'pct-secret-env', 'SPECIAL_SK'], { encoding: 'utf8' });
      const lowerPct = encodeURIComponent(val).replace(/%[0-9A-F]{2}/g, m => m.toLowerCase());
      writeFileSync(join(process.env.BOARD_OUT_DIR, 'pages/leak.js'), 'window.y = "' + lowerPct + '";\\n');
    `],
    ['mixed-case percent-encoded project secret in data/leak.txt', `
      const val = execFileSync(process.execPath, [${JSON.stringify(botSecretBin)}, 'get', 'pct-secret-env', 'SPECIAL_SK'], { encoding: 'utf8' });
      const mixedPct = encodeURIComponent(val).replace(/%2B/g, '%2b').replace(/%3D/g, '%3d');
      writeFileSync(join(process.env.BOARD_OUT_DIR, 'leak.txt'), 'k=' + mixedPct + '\\n');
    `],
    ['lowercase hex of pre-encoded %XX secret in pages/leak.js', `
      mkdirSync(join(process.env.BOARD_OUT_DIR, 'pages'), { recursive: true });
      const val = execFileSync(process.execPath, [${JSON.stringify(botSecretBin)}, 'get', 'pct-secret-env', 'PRE_ENCODED_SK'], { encoding: 'utf8' });
      const lowerHex = val.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase());
      writeFileSync(join(process.env.BOARD_OUT_DIR, 'pages/leak.js'), 'window.z = "' + lowerHex + '";\\n');
    `],
  ]) {
    const encodedLeakDraft = await admin('/api/repositories/101/board/extensions/prod-metrics/runs', 'POST', {
      mode: 'dry_run',
      draft: {
        entry_command: 'node collect.mjs',
        files: [
          {
            path: 'collect.mjs',
            encoding: 'utf8',
            content: `
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
${writeStmt}
`,
          },
          { path: 'app/index.html', encoding: 'utf8', content: '<!doctype html><h1>Prod Metrics</h1>' },
        ],
        runtime: { github_read: true, secret_environment: 'pct-secret-env' },
      },
    });
    assert.equal(encodedLeakDraft.status, 201, `${label}: ${JSON.stringify(encodedLeakDraft.value)}`);
    assert.equal(encodedLeakDraft.value.run.status, 'rejected', label);
    assert.equal(encodedLeakDraft.value.run.error_code, 'board_output_secret_blocked', label);
  }

  const pub = await admin('/api/repositories/101/board/extensions/prod-metrics/runs', 'POST', { mode: 'publish' });
  assert.equal(pub.status, 201, JSON.stringify(pub.value));
  assert.equal(pub.value.run.status, 'succeeded', JSON.stringify(pub.value.run));

  // Helper to send raw HTTP requests with Host: boards.example.test against the webhook/public listener.
  const boardHostUrl = new URL(h.webhook);
  const fetchBoardHost = (path) => new Promise((resolveReq, rejectReq) => {
    const req = http.request({
      host: boardHostUrl.hostname,
      port: boardHostUrl.port,
      path,
      method: 'GET',
      headers: { Host: 'boards.example.test' },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolveReq({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', rejectReq);
    req.end();
  });

  // Manifest advertises app_path and independent_origin: true for custom_app on independent host.
  const manifestRes = await fetchBoardHost('/boards/octo/hello/data/manifest.json');
  assert.equal(manifestRes.status, 200);
  const manifestData = JSON.parse(manifestRes.text);
  assert.equal(manifestData.independent_origin, true);
  assert.equal(manifestData.extensions[0].slug, 'prod-metrics');
  assert.equal(manifestData.extensions[0].published, true);
  assert.equal(manifestData.extensions[0].app_path, './apps/prod-metrics/index.html');

  // Positive independent-host serving: /apps/<slug> redirects 308 -> /apps/<slug>/; index.html, app.js, pages/detail.html, and data/ext metrics.json all return 200!
  const bareRedirect = await fetchBoardHost('/boards/octo/hello/apps/prod-metrics');
  assert.equal(bareRedirect.status, 308);
  assert.equal(bareRedirect.headers.location, '/boards/octo/hello/apps/prod-metrics/');

  const indexSlash = await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/');
  assert.equal(indexSlash.status, 200);
  assert.match(indexSlash.text, /Prod Metrics/);
  assert.match(String(indexSlash.headers['content-type']), /^text\/html/);
  assert.equal(indexSlash.headers['x-content-type-options'], 'nosniff');

  const indexExplicit = await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/index.html');
  assert.equal(indexExplicit.status, 200);
  assert.match(indexExplicit.text, /Prod Metrics/);

  const scriptAsset = await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/app.js');
  assert.equal(scriptAsset.status, 200);
  assert.match(scriptAsset.text, /prod-metrics-ready/);
  assert.match(String(scriptAsset.headers['content-type']), /^text\/javascript/);

  const detailPage = await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/pages/detail.html');
  assert.equal(detailPage.status, 200);
  assert.match(detailPage.text, /ok-detail/);

  const dataJson = await fetchBoardHost('/boards/octo/hello/data/ext/prod-metrics/metrics.json');
  assert.equal(dataJson.status, 200);
  assert.equal(JSON.parse(dataJson.text).latency_ms, 42);

  // Path traversal & disallowed extension under /apps/ return 404.
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/..%2F..%2Fdata%2Fsnapshot.json')).status, 404);
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/archive.zip')).status, 404);

  // Console host redirects /boards/.../apps/... to independent origin (307) rather than serving on console origin.
  const consoleReq = await fetch(h.webhook + '/boards/octo/hello/apps/prod-metrics/index.html', { redirect: 'manual' });
  assert.equal(consoleReq.status, 307);
  assert.equal(consoleReq.headers.get('location'), `${boardOrigin}/boards/octo/hello/apps/prod-metrics/index.html`);

  // Disabling the extension immediately makes /apps/ return 404; re-enabling clean cached outputs immediately restores 200!
  const disabled = await admin('/api/repositories/101/board/extensions/prod-metrics', 'PUT', {
    expected_revision: created.value.extension.revision,
    enabled: false,
  });
  assert.equal(disabled.status, 200);
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/index.html')).status, 404);

  const reenabled = await admin('/api/repositories/101/board/extensions/prod-metrics', 'PUT', {
    expected_revision: disabled.value.extension.revision,
    enabled: true,
  });
  assert.equal(reenabled.status, 200);
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/index.html')).status, 200);

  // Removing the independent public board origin immediately blocks ALL board paths (no shared-host fallback).
  h.store.run("DELETE FROM settings WHERE key='public_board.origin'");
  assert.equal((await fetch(h.webhook + '/boards/octo/hello/apps/prod-metrics/index.html')).status, 404);
  assert.equal((await fetch(h.webhook + '/boards/octo/hello/data/manifest.json')).status, 404);
  assert.equal((await fetch(h.webhook + '/boards/octo/hello/')).status, 404);
  const pubWithoutOrigin = await admin('/api/repositories/101/board/extensions/prod-metrics/runs', 'POST', { mode: 'publish' });
  assert.equal(pubWithoutOrigin.status, 409);
  assert.equal(pubWithoutOrigin.value.error, 'board_origin_required');
  h.store.run(
    "INSERT OR REPLACE INTO settings(key,value) VALUES('public_board.origin',?)",
    JSON.stringify({ origin: boardOrigin, checked_at: new Date().toISOString() }),
  );
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/index.html')).status, 200);

  // Registering a secret AFTER publish still redacts raw, lowercase, mixed-case, and pre-encoded %XX forms
  // across BOTH /apps/* and /data/ext/* even via percent-encoded %61pps/... and %64ata/... URLs!
  const lateSecretVal = 'late/added+secret=778899';
  const latePreEncodedSecretVal = 'pre%2Fenc%2Bval%3D9900';
  createProjectSecretEnvironment(h.store, '101', {
    name: 'late-secret-env',
    variables: [
      { name: 'LATE_SECRET', is_secret: true, value: lateSecretVal },
      { name: 'LATE_PRE_ENCODED', is_secret: true, value: latePreEncodedSecretVal },
    ],
  }, 'admin');
  for (const servedUrl of [
    '/boards/octo/hello/apps/prod-metrics/app.js',
    '/boards/octo/hello/%61pps/prod-metrics/app.js',
    '/boards/octo/hello/data/ext/prod-metrics/notes.txt',
    '/boards/octo/hello/%64ata/ext/prod-metrics/notes.txt',
  ]) {
    const res = await fetchBoardHost(servedUrl);
    assert.equal(res.status, 200, servedUrl);
    assert.ok(!res.text.includes(lateSecretVal), `raw secret must be redacted on ${servedUrl}: ${res.text}`);
    assert.ok(!res.text.includes('late%2fadded%2bsecret%3d778899'), `lowercase pct secret must be redacted on ${servedUrl}: ${res.text}`);
    assert.ok(!res.text.includes('late%2Fadded%2bsecret%3D778899'), `mixed-case pct secret must be redacted on ${servedUrl}: ${res.text}`);
    assert.ok(!res.text.includes('pre%2fenc%2bval%3d9900'), `lowercase hex of pre-encoded %XX secret must be redacted on ${servedUrl}: ${res.text}`);
    assert.ok(res.text.includes('[REDACTED]'), `expected [REDACTED] marker on ${servedUrl}`);
  }

  // Switching custom_app -> declarative immediately prunes old /apps/<slug>/* & state/published-apps/<slug>,
  // omits app_path from manifest, and stays 404 after disable/re-enable AND built-in re-collect!
  const switchedToDeclarative = await admin('/api/repositories/101/board/extensions/prod-metrics', 'PUT', {
    expected_revision: reenabled.value.extension.revision,
    render_mode: 'declarative',
  });
  assert.equal(switchedToDeclarative.status, 200, JSON.stringify(switchedToDeclarative.value));
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics')).status, 404);
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/index.html')).status, 404);
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/app.js')).status, 404);
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/pages/detail.html')).status, 404);
  assert.equal(existsSync(join(boards.directory, owner.id, '101', 'state/published-apps/prod-metrics')), false);
  const manifestAfterSwitch = JSON.parse((await fetchBoardHost('/boards/octo/hello/data/manifest.json')).text);
  assert.equal(manifestAfterSwitch.extensions[0].render_mode, 'declarative');
  assert.equal(manifestAfterSwitch.extensions[0].app_path, null);
  assert.equal(manifestAfterSwitch.extensions[0].published, false);

  const disAfterSwitch = await admin('/api/repositories/101/board/extensions/prod-metrics', 'PUT', {
    expected_revision: switchedToDeclarative.value.extension.revision,
    enabled: false,
  });
  assert.equal(disAfterSwitch.status, 200);
  const reenAfterSwitch = await admin('/api/repositories/101/board/extensions/prod-metrics', 'PUT', {
    expected_revision: disAfterSwitch.value.extension.revision,
    enabled: true,
  });
  assert.equal(reenAfterSwitch.status, 200);
  await f.hook('recollect-after-mode-switch');
  await boards.drain();
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/index.html')).status, 404);
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/pages/detail.html')).status, 404);

  // Deleting the extension removes on-disk app files and returns 404.
  const deleted = await admin('/api/repositories/101/board/extensions/prod-metrics', 'DELETE', {});
  assert.equal(deleted.status, 200);
  assert.equal((await fetchBoardHost('/boards/octo/hello/apps/prod-metrics/index.html')).status, 404);
  assert.equal(existsSync(join(boards.directory, owner.id, '101', 'state/published-apps/prod-metrics')), false);
});

test('bumping redactionFingerprintVersion invalidates v1 snapshots: serve redacts JSON / blocks tainted binaries, and fullRedaction rebuild rejects reused tainted binaries', async t => {
  const runnerEnv = await realRunnerManagerFixture(t, '101');
  const f = await publicBoardFixture(t, stubBuiltInCollector, {
    manager: runnerEnv.manager,
    cooldownMs: 0,
  });
  const { h, boards, admin, owner } = f;
  await repository(admin, owner.id, '101');
  await f.hook('seed-v1-upgrade');
  await boards.drain();

  const preEncodedSecret = 'abcd%2FefghTAIL';
  createProjectSecretEnvironment(h.store, '101', {
    name: 'v1-upgrade-env',
    variables: [{ name: 'LEGACY_PCT_SECRET', is_secret: true, value: preEncodedSecret }],
  }, 'admin');

  // Create an enabled declarative extension so /data/ext/legacy/* is routable.
  const ext = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'legacy',
    title: 'Legacy Extension',
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', encoding: 'utf8', content: 'console.log(1)' }],
  });
  assert.equal(ext.status, 201);

  // Compute the exact legacy v1 fingerprint for the current registered credential set and confirm v2 invalidated it!
  const v1Hash = createHash('sha256').update('public-board-redaction:v1');
  for (const value of [...configuredRedactor(h.store).values].sort()) v1Hash.update('\0').update(value);
  const v1Fingerprint = v1Hash.digest('hex');
  const v2Fingerprint = configuredRedactorFingerprint(h.store);
  assert.notEqual(v2Fingerprint, v1Fingerprint, 'v2 fingerprint must differ from v1 fingerprint for identical credentials');

  // Simulate an existing snapshot written under v1 containing BOTH a tainted `legacy` extension
  // (lowercase %2f leak in JSON and PNG) and a healthy sibling `healthy` extension + large 2 MiB CSV with %20.
  const healthyExt = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'healthy',
    title: 'Healthy Extension',
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', encoding: 'utf8', content: 'console.log(1)' }],
  });
  assert.equal(healthyExt.status, 201);
  const job = h.store.get('SELECT active_path FROM public_board_jobs WHERE account_id=? AND repository_id=?', owner.id, '101');
  assert.ok(job?.active_path);
  mkdirSync(join(job.active_path, 'board/data/ext/legacy'), { recursive: true });
  writeFileSync(
    join(job.active_path, 'board/data/ext/legacy/leak.json'),
    JSON.stringify({ leaked: 'abcd%2fefghTAIL', ok: true }),
  );
  writeFileSync(
    join(job.active_path, 'board/data/ext/legacy/chart.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('k=abcd%2fefghTAIL')]),
  );
  const largeRow = '2026-12-04,suite,case%20name,pass,10.5,https://example.com/run/1\n';
  const longUnicodeSecret = 'é'.repeat(2000) + 'a';
  const straddlingUnicode = 'x'.repeat(65436) + '%C3%A9'.repeat(2000) + '%61';
  const largeCsv = straddlingUnicode + '\n' + largeRow.repeat(Math.ceil((2 * 1024 * 1024) / largeRow.length)) + 'tail,later%2fsecret%2bval%3d4455\n';
  mkdirSync(join(job.active_path, 'board/data/ext/healthy'), { recursive: true });
  writeFileSync(
    join(job.active_path, 'board/data/ext/healthy/tab.json'),
    JSON.stringify({ schema: 'launchpad.board-tab/v1', generated_at: '2026-12-04T00:00:00Z', sections: [] }),
  );
  writeFileSync(join(job.active_path, 'board/data/ext/healthy/large.csv'), largeCsv);
  h.store.run(
    'UPDATE public_board_jobs SET redaction_fingerprint=? WHERE account_id=? AND repository_id=?',
    v1Fingerprint,
    owner.id,
    '101',
  );

  // 1. Before any rebuild runs, serve-time JSON falls through to live publicContent (redacting abcd%2fefghTAIL)
  //    and serve-time binary fails closed with 404 on fingerprint mismatch!
  const servedJson = await f.get('/boards/octo/hello/data/ext/legacy/leak.json');
  assert.equal(servedJson.status, 200);
  assert.equal(servedJson.data.leaked, '[REDACTED]');
  const servedBin = await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/legacy/chart.png');
  assert.equal(servedBin.status, 404);

  // 2. Full-redaction rebuild triggered by the v1 -> v2 mismatch isolates and drops ONLY the tainted `legacy` extension,
  //    allowing built-in tabs and the healthy sibling extension to advance cleanly to v2 without wedging the board!
  await f.hook('rebuild-with-tainted-v1');
  await boards.drain();
  const jobAfterRebuild = h.store.get(
    'SELECT last_error, redaction_fingerprint FROM public_board_jobs WHERE account_id=? AND repository_id=?',
    owner.id,
    '101',
  );
  assert.equal(jobAfterRebuild.last_error, null);
  assert.equal(jobAfterRebuild.redaction_fingerprint, v2Fingerprint);
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/legacy/chart.png')).status, 404);
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/legacy/leak.json')).status, 404);
  const manifestAfterIsolate = await f.get('/boards/octo/hello/data/manifest.json');
  assert.equal(manifestAfterIsolate.data.extensions.find(e => e.slug === 'legacy')?.published, false);
  assert.equal(manifestAfterIsolate.data.extensions.find(e => e.slug === 'healthy')?.published, true);

  // 3. Large (~2 MiB) text asset with %20 on every row:
  //    (a) under matching v2 fingerprint, serve uses the fast path without main-thread publicText overhead;
  //    (b) after registering a new secret (fingerprint mismatch), fallback redaction stays bounded & masks the tail secret.
  const tFast0 = performance.now();
  const fastCsvRes = await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/healthy/large.csv');
  assert.equal(fastCsvRes.status, 200);
  const fastCsvText = await fastCsvRes.text();
  const fastMs = performance.now() - tFast0;
  assert.equal(fastCsvText.length, largeCsv.length);
  assert.ok(fastCsvText.endsWith('tail,later%2fsecret%2bval%3d4455\n'));
  assert.ok(fastMs < 1500, `fast-path 2 MiB CSV serve unexpectedly slow: ${fastMs.toFixed(1)} ms`);

  createProjectSecretEnvironment(h.store, '101', {
    name: 'large-csv-late-secret',
    variables: [
      { name: 'TAIL_SECRET', is_secret: true, value: 'later/secret+val=4455' },
      { name: 'LONG_UNICODE_SECRET', is_secret: true, value: longUnicodeSecret },
    ],
  }, 'admin');
  const v2AfterLateSecret = configuredRedactorFingerprint(h.store);
  assert.notEqual(v2AfterLateSecret, v2Fingerprint);
  const tFallback0 = performance.now();
  const fallbackCsvRes = await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/healthy/large.csv');
  assert.equal(fallbackCsvRes.status, 200);
  const fallbackCsvText = await fallbackCsvRes.text();
  const fallbackMs = performance.now() - tFallback0;
  assert.ok(!fallbackCsvText.includes('later%2fsecret%2bval%3d4455'), 'fallback serve must redact tail secret in 2 MiB CSV');
  assert.ok(!fallbackCsvText.includes('%C3%A9'.repeat(2000) + '%61'), 'fallback serve must redact long over-encoded non-ASCII secret across 64 KiB boundary');
  assert.ok(fallbackCsvText.startsWith('x'.repeat(65436) + '[REDACTED]\n'));
  assert.ok(fallbackCsvText.endsWith('tail,[REDACTED]\n'));
  assert.ok(fallbackMs < 3000, `fallback 2 MiB CSV redaction unexpectedly slow: ${fallbackMs.toFixed(1)} ms`);

  // And a full rebuild while LONG_UNICODE_SECRET is registered MUST isolate & drop healthy/large.csv (fail-closed)
  // rather than serving the straddling non-ASCII secret under the new fingerprint!
  await f.hook('rebuild-with-long-unicode-secret');
  await boards.drain();
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/healthy/large.csv')).status, 404);

  // Clean up late secret env and advance back to v2Fingerprint cleanly for Step 4.
  h.store.run("DELETE FROM project_secret_environments WHERE repository_id='101' AND name='large-csv-late-secret'");
  assert.equal(configuredRedactorFingerprint(h.store), v2Fingerprint);
  await f.hook('rebuild-after-cleanup-for-step4');
  await boards.drain();

  // 4. Stale tainted binary cache under state/published-ext/<slug> (and state/published-apps/<slug>) MUST NOT bypass v2
  //    when disabled -> v2 fingerprint advances -> re-enabled!
  const cachedExt = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'cached-leak',
    title: 'Cached Leak',
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', encoding: 'utf8', content: 'console.log(1)' }],
  });
  assert.equal(cachedExt.status, 201);
  // Seed a stale v1-era published-ext cache containing a tainted PNG, then disable the extension.
  const boardRoot = join(boards.directory, owner.id, '101');
  mkdirSync(join(boardRoot, 'state/published-ext/cached-leak'), { recursive: true });
  writeFileSync(
    join(boardRoot, 'state/published-ext/cached-leak/tab.json'),
    JSON.stringify({ schema: 'launchpad.board-tab/v1', generated_at: '2026-12-04T00:00:00Z', sections: [] }),
  );
  writeFileSync(
    join(boardRoot, 'state/published-ext/cached-leak/chart.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('k=abcd%2fefghTAIL')]),
  );
  const disCached = await admin('/api/repositories/101/board/extensions/cached-leak', 'PUT', {
    expected_revision: cachedExt.value.extension.revision,
    enabled: false,
  });
  assert.equal(disCached.status, 200);
  // While disabled, full rebuild succeeds and maintains the v2 fingerprint.
  await f.hook('rebuild-while-cached-disabled');
  await boards.drain();
  const jobAtV2 = h.store.get('SELECT redaction_fingerprint FROM public_board_jobs WHERE account_id=? AND repository_id=?', owner.id, '101');
  assert.equal(jobAtV2.redaction_fingerprint, v2Fingerprint);

  // Re-enabling triggers syncManifestAndPruneExtension: the tainted cache MUST be rejected (not copied into the v2 snapshot)
  // so /data/ext/cached-leak/chart.png returns 404 and manifest reports published: false!
  const reenCached = await admin('/api/repositories/101/board/extensions/cached-leak', 'PUT', {
    expected_revision: disCached.value.extension.revision,
    enabled: true,
  });
  assert.equal(reenCached.status, 200);
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/cached-leak/chart.png')).status, 404);
  assert.equal((await fetch(f.boardOrigin + '/boards/octo/hello/data/ext/cached-leak/tab.json')).status, 404);
  assert.equal(existsSync(join(boardRoot, 'state/published-ext/cached-leak')), false);
  const manifestAfterReenable = await f.get('/boards/octo/hello/data/manifest.json');
  const cachedEntry = manifestAfterReenable.data.extensions.find(e => e.slug === 'cached-leak');
  assert.ok(cachedEntry);
  assert.equal(cachedEntry.published, false);

  // Also verify tainted state/published-apps/<slug> cache is rejected on re-enable under an independent board origin.
  const boardOrigin = 'https://boards.cached-v2.example.test';
  h.store.run(
    "INSERT OR REPLACE INTO settings(key,value) VALUES('public_board.origin',?)",
    JSON.stringify({ origin: boardOrigin, checked_at: new Date().toISOString() }),
  );
  const cachedAppExt = await admin('/api/repositories/101/board/extensions', 'POST', {
    slug: 'cached-app-leak',
    title: 'Cached App Leak',
    render_mode: 'custom_app',
    entry_command: 'node collect.mjs',
    files: [{ path: 'collect.mjs', encoding: 'utf8', content: 'console.log(1)' }],
  });
  assert.equal(cachedAppExt.status, 201);
  mkdirSync(join(boardRoot, 'state/published-apps/cached-app-leak'), { recursive: true });
  writeFileSync(join(boardRoot, 'state/published-apps/cached-app-leak/index.html'), '<h1>App</h1>');
  writeFileSync(
    join(boardRoot, 'state/published-apps/cached-app-leak/logo.png'),
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]), Buffer.from('k=abcd%2fefghTAIL')]),
  );
  const disCachedApp = await admin('/api/repositories/101/board/extensions/cached-app-leak', 'PUT', {
    expected_revision: cachedAppExt.value.extension.revision,
    enabled: false,
  });
  assert.equal(disCachedApp.status, 200);
  const reenCachedApp = await admin('/api/repositories/101/board/extensions/cached-app-leak', 'PUT', {
    expected_revision: disCachedApp.value.extension.revision,
    enabled: true,
  });
  assert.equal(reenCachedApp.status, 200);
  assert.equal(existsSync(join(boardRoot, 'state/published-apps/cached-app-leak')), false);
  const activeSnapAfterAppReenable = h.store.get(
    'SELECT active_path FROM public_board_jobs WHERE account_id=? AND repository_id=?',
    owner.id,
    '101',
  ).active_path;
  assert.equal(existsSync(join(activeSnapAfterAppReenable, 'board/apps/cached-app-leak/logo.png')), false);
  assert.equal(existsSync(join(activeSnapAfterAppReenable, 'board/apps/cached-app-leak/index.html')), false);
});
