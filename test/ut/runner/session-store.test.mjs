import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { piSessionDirectory } from '../../../runner/session-store.mjs';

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
