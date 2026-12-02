// The Deploy step of .github/workflows/release.yml sends its remote script through a heredoc to `ssh … bash -s`, so the
// script is the stdin of the bash that runs it. A command in it that reads stdin takes the rest of the script, and bash
// ends at the EOF with status 0: the v0.4.17 deployment (run 46981552360) stopped after the safe shutdown, never recreated
// or waited for health, and still passed (#1525). Here the step runs the way Actions runs it (`bash -e`), taken from the
// workflow file itself, with `ssh` and `docker` replaced on PATH. ssh runs the remote command on this machine, reading
// from a pipe as sshd gives it. docker records every call and reads stdin where the real one does: `compose exec` forwards
// stdin into the container, and `compose up` reads the answers to its prompts from it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

const step = parse(readFileSync('.github/workflows/release.yml', 'utf8')).jobs.deploy.steps.find(entry => entry.name === 'Deploy');

// `ssh deploy-target <command>`: runs <command> with bash here.
const ssh = '#!/bin/sh\nshift\ncat | bash -c "$*"\n';
// One line per call in calls.log; a call that reads stdin also logs how many bytes it got. bot's container id changes
// once `compose up` succeeded, and the new bot is healthy at once. drain-exit and up-exit hold the exit codes of the safe
// shutdown and of the recreate.
const docker = `#!/bin/sh
fake=$(dirname "$0")
case "$*" in
  "compose exec "*|"compose up "*) printf '%s [stdin %s bytes]\\n' "$*" "$(wc -c | tr -d ' ')" >> "$fake/calls.log" ;;
  *) printf '%s\\n' "$*" >> "$fake/calls.log" ;;
esac
case "$*" in
  *"safe-shutdown.js --wait"*) exit "$(cat "$fake/drain-exit")" ;;
  "compose up "*) code=$(cat "$fake/up-exit"); [ "$code" != 0 ] || touch "$fake/recreated"; exit "$code" ;;
  "compose ps -q bot") if [ -e "$fake/recreated" ]; then echo new-bot; else echo old-bot; fi ;;
  "inspect --format {{.State.Health.Status}} "*) echo healthy ;;
  "inspect --format {{.State.Status}} "*) echo running ;;
esac
exit 0
`;

function deploy(t, { drain = 0, up = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'release-deploy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), server = join(root, 'server'), script = join(root, 'deploy.sh');
  mkdirSync(bin);
  for (const [name, body] of [['ssh', ssh], ['docker', docker]]) { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); }
  writeFileSync(join(bin, 'drain-exit'), String(drain)); writeFileSync(join(bin, 'up-exit'), String(up));
  writeFileSync(script, step.run);
  // Actions runs a step that names no shell as `bash -e {0}`, in the checkout: the step sends docker/compose.yaml first.
  const result = spawnSync('bash', ['-e', script], { encoding: 'utf8', timeout: 60_000,
    env: { PATH: `${bin}:${process.env.PATH}`, DEPLOY_PATH: server, TAG: 'v9.9.9' } });
  return { status: result.status, output: `${result.stdout}${result.stderr}`, server,
    calls: readFileSync(join(bin, 'calls.log'), 'utf8').trim().split('\n') };
}

// The safe shutdown succeeds (0), fails, as on a version without the command (1), or reaches its limit (3); none of them
// may end the script.
for (const drain of [0, 1, 3]) {
  test(`after a safe shutdown that exits ${drain}, the Deploy step still recreates and waits for health`, t => {
    const run = deploy(t, { drain });
    assert.equal(run.status, 0, run.output);
    assert.equal(readFileSync(join(run.server, '.env'), 'utf8'), 'BOT_IMAGE_TAG=v9.9.9\n', 'the version is pinned in .env');
    assert.deepEqual(run.calls.filter(call => /^compose (pull|exec|up)|^inspect --format \{\{\.State\.Health/.test(call)), [
      'compose pull',
      'compose exec -T bot node dist/safe-shutdown.js --wait 15m --annotate [stdin 0 bytes]',
      'compose up -d --force-recreate [stdin 0 bytes]',
      'inspect --format {{.State.Health.Status}} new-bot',
    ], 'pull, safe shutdown, recreate and health wait all run, and none of them reads the script');
    assert.equal(run.calls.at(-1), 'compose ps', 'a healthy bot ends the step with the containers of the release');
    if (drain === 0) assert.doesNotMatch(run.output, /::warning/);
    else assert.match(run.output, new RegExp(`::warning title=Safe shutdown incomplete::exit ${drain};`));
  });
}

test('a recreate that fails lifts the pause without reading the rest of the script, and fails the step', t => {
  const run = deploy(t, { up: 1 });
  assert.notEqual(run.status, 0, run.output);
  assert.match(run.output, /Lifting the safe shutdown of the bot container that was not replaced/);
  assert.ok(run.calls.includes('compose exec -T bot node dist/safe-shutdown.js --cancel [stdin 0 bytes]'), run.calls.join('\n'));
  assert.equal(run.calls.at(-1), 'compose ps -a', 'the failure trap still prints every container');
});
