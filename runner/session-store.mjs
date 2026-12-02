import { constants } from 'node:fs';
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
