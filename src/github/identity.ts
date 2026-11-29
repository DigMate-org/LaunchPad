import type { Store } from '../storage/database.js';

export interface BotIdentity {
  bot_login: string | null;
  bot_actor_id: string | null;
}

/**
 * Resolves the configured GitHub bot identity (`bot_login` and numeric `bot_actor_id`) for a repository
 * from `github_actors`, preferring live client facts when supplied.
 */
export function resolveBotIdentity(
  store: Store,
  repositoryId: string,
  fallback?: { login?: string | null; actorId?: string | number | null },
): BotIdentity {
  let login = typeof fallback?.login === 'string' && fallback.login.trim() ? fallback.login.trim() : null;
  let actorId = fallback?.actorId != null && String(fallback.actorId).trim() ? String(fallback.actorId).trim() : null;
  if ((!login || !actorId) && store.hasTable('github_actors')) {
    const row = store.get(
      `SELECT a.login, a.actor_id
       FROM repositories r
       JOIN github_actors a ON a.account_id = r.account_id
       WHERE r.id = ?`,
      repositoryId,
    );
    if (!login && typeof row?.login === 'string' && row.login.trim()) login = row.login.trim();
    if (!actorId && row?.actor_id != null && String(row.actor_id).trim()) actorId = String(row.actor_id).trim();
  }
  return { bot_login: login, bot_actor_id: actorId };
}

/**
 * Determines whether a pull request belongs to this repository's configured bot account using
 * `bot_pull_requests` ownership or an exact `actor_id` match against `bot_actor_id`.
 * Never guesses ownership from display names or comment wording.
 */
export function isBotPullRequest(
  store: Store,
  repositoryId: string,
  prNumber: number | null | undefined,
  options?: { prAuthorId?: string | number | null; botActorId?: string | null },
): boolean {
  const num = Number(prNumber);
  if (Number.isSafeInteger(num) && num > 0 && store.hasTable('bot_pull_requests')) {
    const owned = store.get(
      'SELECT 1 FROM bot_pull_requests WHERE repository_id=? AND number=?',
      repositoryId,
      num,
    );
    if (owned) return true;
  }
  const prAuthor = options?.prAuthorId != null && String(options.prAuthorId).trim() ? String(options.prAuthorId).trim() : null;
  const botId = options?.botActorId != null && String(options.botActorId).trim()
    ? String(options.botActorId).trim()
    : resolveBotIdentity(store, repositoryId).bot_actor_id;
  return Boolean(prAuthor && botId && prAuthor === botId);
}
