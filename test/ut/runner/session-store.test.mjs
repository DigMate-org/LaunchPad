import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropOtherSessions, dropStaleSessionDirectories, piSessionDirectory, sessionRetentionMs } from '../../../runner/session-store.mjs';

// #1463: an assistant computer keeps a conversation's Pi sessions in its persistent HOME, so a turn paused for an update
// reopens its session on the next computer; a read-only HOME and every project computer keep them with the session state.
test('Pi session files live in an assistant computer\'s writable HOME, otherwise next to the session state', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sessions-')), home = join(root, 'home'), readOnly = join(root, 'ro');
  t.after(() => { chmodSync(readOnly, 0o700); rmSync(root, { recursive: true, force: true }); });
  const { mkdirSync } = await import('node:fs');
  mkdirSync(home); mkdirSync(readOnly); chmodSync(readOnly, 0o500);
  const nativeDir = join(root, 'cli-state', 'pi', 'binding');
  assert.equal(await piSessionDirectory({ assistant: true, home, nativeDir, key: 'binding' }), join(home, '.bot', 'pi-sessions', 'binding'));
  assert.equal(await piSessionDirectory({ assistant: false, home, nativeDir, key: 'binding' }), join(nativeDir, 'sessions'), 'a project computer');
  // A process running as root can write anywhere; only an unprivileged one sees the read-only HOME.
  if (process.getuid?.() !== 0) assert.equal(await piSessionDirectory({ assistant: true, home: readOnly, nativeDir, key: 'binding' }), join(nativeDir, 'sessions'), 'a read-only HOME');
});

// HOME is not removed with the turn: a conversation's directory keeps only the session the turn opens, other files stay.
test('a conversation\'s session directory in HOME keeps only the session the turn uses', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-sessions-')), keep = join(dir, 'current.jsonl');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['old-1.jsonl', 'old-2.jsonl', 'current.jsonl', 'notes.txt']) writeFileSync(join(dir, name), '{}\n');
  mkdirSync(join(dir, 'nested.jsonl'));
  assert.deepEqual(dropOtherSessions(dir, keep).sort(), ['old-1.jsonl', 'old-2.jsonl']);
  assert.deepEqual(readdirSync(dir).sort(), ['current.jsonl', 'nested.jsonl', 'notes.txt'], 'the kept session, other files and directories stay');
  assert.deepEqual(dropOtherSessions(dir).sort(), ['current.jsonl'], 'a new session starts in an empty directory');
  assert.deepEqual(dropOtherSessions(join(dir, 'missing')), [], 'a directory not created yet');
});

// Keys change with fences and own tasks, so HOME also drops the directories no turn used for the retention period.
test('session directories in HOME that no turn used for a week are removed, the current one and recent ones stay', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sessions-')), now = Date.now(), old = (now - sessionRetentionMs - 60_000) / 1000;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (name, fileAge) => {
    const path = join(root, name); mkdirSync(path);
    if (fileAge !== undefined) { writeFileSync(join(path, 's.jsonl'), '{}\n'); utimesSync(join(path, 's.jsonl'), fileAge, fileAge); }
    utimesSync(path, old, old);
    return path;
  };
  const current = dir('current', old);
  dir('stale', old); dir('stale-empty');
  dir('recent-file', now / 1000);
  writeFileSync(join(root, 'not-a-directory'), '');
  assert.equal(sessionRetentionMs, 7 * 24 * 3600_000);
  assert.deepEqual(dropStaleSessionDirectories(root, current, sessionRetentionMs, now).sort(), ['stale', 'stale-empty']);
  assert.deepEqual(readdirSync(root).sort(), ['current', 'not-a-directory', 'recent-file'], 'the turn\'s own directory and one appended to recently stay');
  assert.deepEqual(dropStaleSessionDirectories(join(root, 'missing'), current), [], 'no session directory yet');
});
