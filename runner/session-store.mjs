import { constants, readdirSync, unlinkSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Where a Pi session keeps its session files (#1040). An assistant computer's /workspace goes with the computer while its
 * HOME stays (#457), so there a conversation's sessions live in HOME and a turn paused for an update (#1463) reopens its
 * session on the next computer. A read-only HOME, and every project computer, keep them next to the session's other state.
 */
export async function piSessionDirectory({ assistant, home, nativeDir, key }) {
  const writable = assistant && await access(home, constants.W_OK).then(() => true, () => false);
  return writable ? join(home, '.bot', 'pi-sessions', key) : join(nativeDir, 'sessions');
}

/**
 * A conversation's session directory in HOME keeps only the session its turn uses. A file no binding names can never be
 * opened again (runner/pi-entry.mjs opens only the bound session), and HOME, unlike a task directory or /workspace, is
 * never removed with the turn, so every new session would otherwise stay there.
 */
export function dropOtherSessions(dir, keep = '') {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const removed = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (!entry.isFile() || !entry.name.endsWith('.jsonl') || path === keep) continue;
    try { unlinkSync(path); removed.push(entry.name); } catch { /* Another file stays; the next turn tries again. */ }
  }
  return removed;
}
