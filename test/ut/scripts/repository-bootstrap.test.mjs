import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const script = fileURLToPath(new URL('../../../skills/repository-bootstrap/scripts/scaffold.mjs', import.meta.url));
const run = (name, output, ...flags) => spawnSync(process.execPath, [
  script, '--name', name, '--to', output, ...flags,
], { encoding: 'utf8' });

test('scaffold previews without writes and produces a complete Node.js project', t => {
  const root = mkdtempSync(join(tmpdir(), 'repository-bootstrap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, 'test project');

  const invalid = run('../invalid', output);
  assert.equal(invalid.status, 1);
  assert.equal(existsSync(output), false);

  const preview = run('test-project', output, '--dry-run');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Would create test-project/);
  assert.equal(existsSync(output), false);

  const generated = run('test-project', output);
  assert.equal(generated.status, 0, generated.stderr);
  const read = file => readFileSync(join(output, file), 'utf8');
  for (const path of [
    'AGENTS.md', 'CONTRIBUTING.md', 'docs/README.md', 'docs/design/greeting.md',
    'docs/verification/greeting.md', '.gitignore', '.github/pull_request_template.md',
    'src/cli.ts', 'test/greeting.test.mjs',
  ]) assert.notEqual(read(path).trim(), '', path);
  const agents = read('AGENTS.md');
  for (const name of ['development', 'bug-fix', 'verification', 'review', 'documentation', 'ci']) {
    const path = `docs/workflows/${name}.md`;
    assert.ok(agents.includes(`](${path})`), `AGENTS.md links to ${path}`);
    assert.notEqual(read(path).trim(), '', path);
  }
  assert.match(read('README.md'), /^# test-project\n/);
  assert.equal(JSON.parse(read('package.json')).name, 'test-project');
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.name, 'test-project');
  assert.equal(lock.packages[''].name, 'test-project');

  const workflow = parse(read('.github/workflows/checks.yml'));
  assert.deepEqual(workflow.on, { pull_request: null, push: { branches: ['main'] }, merge_group: null });
  const commands = workflow.jobs.checks.steps.flatMap(step => step.run ? [step.run] : []);
  const contributing = read('CONTRIBUTING.md');
  assert.deepEqual(commands, ['npm ci', 'npm run check', 'npm test']);
  for (const command of commands) assert.ok(contributing.includes(command));

  writeFileSync(join(output, 'README.md'), '# Maintainer changes\n');
  const repeat = run('test-project', output);
  assert.equal(repeat.status, 1);
  assert.match(repeat.stderr, /Destination already exists/);
  assert.equal(read('README.md'), '# Maintainer changes\n');
});
