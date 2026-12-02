import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropOtherSessions, dropStaleSessionDirectories, markSessionDirectory, piSessionDirectory, prepareSessionDirectory, sessionRetentionMs } from '../../../runner/session-store.mjs';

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

// Turns of one owner may run at the same time on one computer: a turn marks its own directory before it cleans up and
// opens its session, so another turn's cleanup keeps a session that comes back after a week.
test('a session directory a turn marked in use is kept by the cleanup of another turn', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sessions-')), now = Date.now(), old = (now - sessionRetentionMs - 60_000) / 1000;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reopened = join(root, 'reopened'), session = join(reopened, 'idle-for-a-week.jsonl');
  mkdirSync(reopened); writeFileSync(session, '{}\n'); utimesSync(session, old, old); utimesSync(reopened, old, old);
  markSessionDirectory(reopened, new Date(now));
  assert.deepEqual(dropStaleSessionDirectories(root, join(root, 'other-turn'), sessionRetentionMs, now), [], 'the marked directory counts as used now');
  assert.deepEqual(readdirSync(reopened).sort(), ['.in-use', 'idle-for-a-week.jsonl']);
  assert.deepEqual(dropOtherSessions(reopened, session), [], 'the marker is no session file');
  markSessionDirectory(join(root, 'new', 'key'));
  assert.deepEqual(readdirSync(join(root, 'new', 'key')), ['.in-use'], 'a directory not created yet is created with its marker');
});

// The second read before removing: a turn that marks a directory after the cleanup judged it stale keeps it.
test('a directory marked in use after the cleanup judged it stale is kept; unmarked it is removed', t => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sessions-')), now = Date.now(), old = (now - sessionRetentionMs - 60_000) / 1000;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['reopened', 'abandoned']) {
    const dir = join(root, name), file = join(dir, 's.jsonl');
    mkdirSync(dir); writeFileSync(file, '{}\n'); utimesSync(file, old, old); utimesSync(dir, old, old);
  }
  // Another turn of the owner marks 'reopened' right after this cleanup judged it stale.
  const judged = dir => { if (dir.endsWith('reopened')) markSessionDirectory(dir, new Date(now + 1000)); };
  assert.deepEqual(dropStaleSessionDirectories(root, join(root, 'current'), sessionRetentionMs, now, { judged }), ['abandoned']);
  assert.deepEqual(readdirSync(join(root, 'reopened')).sort(), ['.in-use', 's.jsonl']);
});

// What the runner does for a turn whose sessions are in HOME (runner/pi-entry.mjs): mark its own directory, then clean.
test('preparing a turn\'s session directory marks it and removes only other directories unused for a week', t => {
  const base = mkdtempSync(join(tmpdir(), 'pi-sessions-')), root = join(base, 'pi-sessions'), now = Date.now(), old = (now - sessionRetentionMs - 60_000) / 1000;
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(root);
  for (const [name, age] of [['own', old], ['stale', old], ['recent', now / 1000]]) {
    const dir = join(root, name), file = join(dir, 's.jsonl');
    mkdirSync(dir); writeFileSync(file, '{}\n'); utimesSync(file, age, age); utimesSync(dir, age, age);
  }
  assert.deepEqual(prepareSessionDirectory(join(root, 'own'), now), ['stale']);
  assert.deepEqual(readdirSync(root).sort(), ['own', 'recent']);
  assert.deepEqual(readdirSync(join(root, 'own')).sort(), ['.in-use', 's.jsonl'], 'its own session, idle for a week, stays and is marked');
  // Outside ~/.bot/pi-sessions (a project computer keeps its sessions next to other Pi state) nothing is marked or removed.
  const state = join(base, 'cli-state', 'pi', 'key'), sessions = join(state, 'sessions'), skills = join(state, 'skills');
  mkdirSync(sessions, { recursive: true }); mkdirSync(skills); utimesSync(skills, old, old);
  assert.deepEqual(prepareSessionDirectory(sessions, now), []);
  assert.deepEqual([readdirSync(state).sort(), readdirSync(sessions)], [['sessions', 'skills'], []]);
  // The runner calls it for its session directory: only an executable call counts, not how the line is written or a comment.
  const code = readFileSync(new URL('../../../runner/pi-entry.mjs', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
  assert.match(code, /prepareSessionDirectory\(sessionDir\)/, 'pi-entry prepares its HOME session directory');
});
