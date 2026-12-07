import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalManager } from '../../../dist/projects/local-manager.js';
import { LocalRunnerWorker } from '../../../dist/projects/local-runner-worker.js';

const opId = () => randomBytes(24).toString('hex');

function alive(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '')[0] !== 'Z'; } catch { return true; }
}

async function waitGone(pid, timeoutMs = 5000) {
  for (const deadline = Date.now() + timeoutMs; alive(pid); await new Promise(r => setTimeout(r, 25))) {
    if (Date.now() > deadline) return false;
  }
  return true;
}

test('LocalRunnerWorker reuses one resident --loop process, runs concurrent requests, strips env/grants, and exits cleanly on close', async t => {
  const root = mkdtempSync(join(tmpdir(), 'local-runner-worker-'));
  const prevSecret = process.env.TEST_CONTROL_PLANE_SECRET_SHOULD_NOT_LEAK;
  const prevTools = process.env.BOT_AGENT_TOOLS_DIR;
  process.env.TEST_CONTROL_PLANE_SECRET_SHOULD_NOT_LEAK = 'top-secret-value';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.TEST_CONTROL_PLANE_SECRET_SHOULD_NOT_LEAK;
    else process.env.TEST_CONTROL_PLANE_SECRET_SHOULD_NOT_LEAK = prevSecret;
    if (prevTools === undefined) delete process.env.BOT_AGENT_TOOLS_DIR;
    else process.env.BOT_AGENT_TOOLS_DIR = prevTools;
    rmSync(root, { recursive: true, force: true });
  });

  const worker = new LocalRunnerWorker({ root });
  t.after(() => worker.close());

  const h1 = await worker.execute({ operation_id: opId(), type: 'health' });
  assert.equal(h1.ok, true);
  assert.equal(h1.result.ready, true);
  const firstPid = worker.pid;
  assert.ok(Number.isInteger(firstPid) && firstPid > 1);

  const h2 = await worker.execute({ operation_id: opId(), type: 'health' });
  assert.equal(h2.ok, true);
  assert.equal(worker.pid, firstPid, 'resident worker must reuse the same runner process across calls');

  // Verify stripped env and stripped ssh/secrets grants.
  const envCheck = await worker.execute({
    operation_id: opId(),
    type: 'command',
    command: 'printf "%s|%s|%s" "${TEST_CONTROL_PLANE_SECRET_SHOULD_NOT_LEAK:-}" "${SSH_AUTH_SOCK:-}" "${BOT_SECRET_SOCK:-}"',
    ssh: { grant: 'rsg_should_be_dropped' },
    secrets: { grant: 'rsec_should_be_dropped' },
  });
  assert.equal(envCheck.ok, true);
  assert.equal(envCheck.result.output, '||');

  // Verify concurrent calls do not head-of-line block each other.
  const started = Date.now();
  const slow = worker.execute({ operation_id: opId(), type: 'command', command: 'sleep 0.25 && echo slow', timeout_ms: 5000 });
  const fast = worker.execute({ operation_id: opId(), type: 'health' });
  const fastRes = await fast;
  assert.equal(fastRes.ok, true);
  assert.ok(Date.now() - started < 200, 'fast health request must complete while a slow command is in flight');
  const slowRes = await slow;
  assert.equal(slowRes.ok, true);
  assert.equal(slowRes.result.output.trim(), 'slow');

  // Changing an allowlisted env var respawns cleanly with a new worker PID.
  process.env.BOT_AGENT_TOOLS_DIR = join(root, 'tools-v2');
  const h3 = await worker.execute({ operation_id: opId(), type: 'health' });
  assert.equal(h3.ok, true);
  const secondPid = worker.pid;
  assert.ok(secondPid && secondPid !== firstPid, 'changing allowlisted env must recycle the worker');
  assert.equal(await waitGone(firstPid), true, 'previous worker process must exit after env recycle');

  worker.close();
  assert.equal(await waitGone(secondPid), true, 'resident worker must exit promptly on close()');
});

test('LocalManager preserves one-shot runner.mjs --stdin cold-start mode via options.oneshot and BOT_LOCAL_RUNNER_ONESHOT=1', async t => {
  const root = mkdtempSync(join(tmpdir(), 'local-runner-oneshot-'));
  const prev = process.env.BOT_LOCAL_RUNNER_ONESHOT;
  t.after(() => {
    if (prev === undefined) delete process.env.BOT_LOCAL_RUNNER_ONESHOT;
    else process.env.BOT_LOCAL_RUNNER_ONESHOT = prev;
    rmSync(root, { recursive: true, force: true });
  });

  const oneshotManager = new LocalManager('101', root, { oneshot: true });
  t.after(() => oneshotManager.close());
  const r1 = await oneshotManager.execute({ operation_id: opId(), type: 'health' });
  assert.equal(r1.ok, true);
  assert.equal(r1.result.ready, true);

  process.env.BOT_LOCAL_RUNNER_ONESHOT = '1';
  const envOneshot = new LocalManager('101', root);
  t.after(() => envOneshot.close());
  const r2 = await envOneshot.execute({ operation_id: opId(), type: 'health' });
  assert.equal(r2.ok, true);
  assert.equal(r2.result.ready, true);
});
