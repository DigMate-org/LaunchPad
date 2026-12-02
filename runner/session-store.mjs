import { constants, mkdirSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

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

/** How long a conversation's session directory in HOME stays after its last use (#1463). */
export const sessionRetentionMs = 7 * 24 * 3600_000;

/**
 * Removes the session directories in HOME that no turn used for `maxAgeMs`. Their keys belong to conversations, fences or
 * own tasks of the owner that no longer run, and HOME, with its soft size limit, is never cleared by a turn. A later turn
 * of such a conversation finds no session and starts from the full prompt, as it did when sessions lived in /workspace.
 */
export function dropStaleSessionDirectories(root, current, maxAgeMs = sessionRetentionMs, now = Date.now(), { judged } = {}) {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const removed = [];
  for (const entry of entries) {
    const dir = join(root, entry.name);
    if (!entry.isDirectory() || dir === current) continue;
    const used = lastUse(dir);
    if (used === null || now - used < maxAgeMs) continue;
    judged?.(dir);
    // A turn of the same owner may have marked the directory in use since (markSessionDirectory): read it again right
    // before removing, so a session reopened after a week is not removed under that turn. This is best effort: a mark
    // that lands between this read and the removal still loses that turn's session, which then starts from the full
    // prompt like any turn whose session is gone (no crash, no wrong data), so no lock is taken for it.
    if (lastUse(dir) !== used) continue;
    try { rmSync(dir, { recursive: true, force: true }); removed.push(entry.name); } catch { /* The next turn tries again. */ }
  }
  return removed;
}

/** The last use of a session directory: Pi appends to a session file without touching its directory, so the newest entry. */
function lastUse(dir) {
  try { return Math.max(statSync(dir).mtimeMs, ...readdirSync(dir).map(name => statSync(join(dir, name)).mtimeMs)); } catch { return null; }
}

/**
 * Marks the turn's session directory in HOME as used now, before the turn cleans up and opens its session. Another turn
 * of the same owner (they may run at the same time on one computer) then sees the directory as recent and keeps it, even
 * when the session in it was idle for longer than the retention period.
 */
export function markSessionDirectory(dir, now = new Date()) {
  try { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, '.in-use'), now.toISOString() + '\n'); } catch { /* A full HOME: the session file decides. */ }
}

/**
 * Prepares the session directory of a turn whose sessions live in HOME: first marks it in use, then removes the other
 * directories no turn used for the retention period. The order matters: marked first, the directory counts as used for
 * a cleanup in a concurrent turn of the same owner before this turn opens its session.
 */
export function prepareSessionDirectory(dir, now = Date.now()) {
  // Only a conversation's directory in HOME (~/.bot/pi-sessions/<key>, piSessionDirectory) is prepared. Elsewhere, such as
  // the session state of a project computer, the neighbouring directories hold other Pi state that must stay.
  if (basename(dirname(dir)) !== 'pi-sessions') return [];
  markSessionDirectory(dir, new Date(now));
  return dropStaleSessionDirectories(dirname(dir), dir, sessionRetentionMs, now);
}
