import { taskCheckoutContext } from '../roles/run.js';
import type { Row, Store } from '../storage/database.js';

/** Role, start-time trust and liveness of a task's current claim: the run of a legacy single-executor entry (#1379). */
export function taskSsh(store: Store, task: Row, role: string): { role: string; trusted: boolean; live: () => boolean } | null {
  const start = store.get('SELECT claim_token,attempt FROM tasks WHERE id=?', task.id);
  if (!start) return null;
  return { role, trusted: taskCheckoutContext(store, task).trustedCheckout, live: () => {
    const now = store.get('SELECT status,claim_token,attempt FROM tasks WHERE id=?', task.id);
    return now?.status === 'running' && now.claim_token === start.claim_token && now.attempt === start.attempt;
  } };
}
