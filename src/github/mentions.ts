import type { Store } from '../storage/database.js';

export const DEFAULT_BOT_MENTION_NAMES = 'bot,agent-ci-infra-bot';

export interface ResolvedMentionSpec {
  /** Deduplicated canonical mention names (without leading @). */
  names: string[];
  /** GitHub App slug (without [bot] suffix) for the repository's bound account, which also matches @<slug>[bot]. */
  appSlug: string | null;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Strips a trailing `[bot]` suffix (case-insensitive) from a GitHub App bot login to obtain the App slug. */
export function stripBotSuffix(login: string): string {
  return login.trim().replace(/\[bot\]$/i, '').trim();
}

/**
 * Persists an account's GitHub login (and optional numeric actor ID) into `github_actors` as early as possible
 * (during onboarding, App permission check, installation sync, or live GitHub client identification).
 * Never overwrites an existing non-empty numeric `actor_id` with an empty string.
 */
export function recordAccountActor(store: Store, accountId: string, login: string, actorId = ''): void {
  const id = String(accountId || '').trim();
  const cleanLogin = String(login || '').trim();
  const cleanActorId = String(actorId || '').trim();
  if (!id || !cleanLogin || !store.hasTable('github_actors')) return;
  const now = new Date().toISOString();
  store.run(
    `INSERT INTO github_actors(account_id,actor_id,login,updated_at) VALUES(?,?,?,?)
     ON CONFLICT(account_id) DO UPDATE SET
       actor_id=CASE WHEN excluded.actor_id<>'' THEN excluded.actor_id ELSE github_actors.actor_id END,
       login=excluded.login,
       updated_at=excluded.updated_at
     WHERE (excluded.actor_id<>'' AND github_actors.actor_id<>excluded.actor_id)
       OR github_actors.login<>excluded.login`,
    id,
    cleanActorId,
    cleanLogin,
    now,
  );
}

/** Resolves the persisted GitHub login and App slug for a single account. */
export function accountActorSummary(store: Store, accountId: string, accountType?: string): { actor_login: string | null; app_slug: string | null } {
  const id = String(accountId || '').trim();
  if (!id) return { actor_login: null, app_slug: null };
  const type = accountType ?? (store.hasTable('accounts') ? String(store.get('SELECT type FROM accounts WHERE id=?', id)?.type || '') : '');
  const actorRow = store.hasTable('github_actors')
    ? store.get('SELECT login FROM github_actors WHERE account_id=?', id)
    : undefined;
  let actorLogin = typeof actorRow?.login === 'string' && actorRow.login.trim() ? actorRow.login.trim() : null;
  let appSlug: string | null = null;
  if (type === 'github_app') {
    if (actorLogin) {
      const stripped = stripBotSuffix(actorLogin);
      if (stripped) appSlug = stripped;
    }
    if (!appSlug && store.hasTable('settings')) {
      const raw = store.get("SELECT value FROM settings WHERE key='onboarding.app'")?.value;
      if (typeof raw === 'string' && raw) {
        try {
          const parsed = JSON.parse(raw) as { account_id?: unknown; slug?: unknown };
          if (String(parsed?.account_id || '') === id && typeof parsed?.slug === 'string' && parsed.slug.trim()) {
            appSlug = stripBotSuffix(parsed.slug);
            actorLogin ??= `${appSlug}[bot]`;
          }
        } catch {
          /* Ignore malformed onboarding.app setting. */
        }
      }
    }
  }
  return { actor_login: actorLogin, app_slug: appSlug };
}

/**
 * Resolves the effective `@` mention specification for a repository (or global default when no repository is supplied):
 * - `BOT_MENTION_NAMES=off` disables all mention triggers (including adaptive App slug).
 * - Otherwise preserves configured global mention names (default `bot,agent-ci-infra-bot`) and merges the repository's
 *   bound GitHub account handle (GitHub App slug without `[bot]`, or bot_account login), deduplicated case-insensitively.
 */
export function resolveMentionSpec(store?: Store, repositoryId?: string): ResolvedMentionSpec {
  const configured = process.env.BOT_MENTION_NAMES ?? DEFAULT_BOT_MENTION_NAMES;
  if (configured.trim().toLowerCase() === 'off') return { names: [], appSlug: null };
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | null | undefined) => {
    const clean = String(value ?? '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    names.push(clean);
  };
  for (const part of configured.split(',')) add(part);

  let appSlug: string | null = null;
  if (store && repositoryId && store.hasTable('repositories') && store.hasTable('accounts')) {
    const bound = store.get(
      `SELECT r.account_id, a.type
       FROM repositories r
       JOIN accounts a ON a.id = r.account_id
       WHERE r.id = ?`,
      repositoryId,
    );
    if (bound?.account_id) {
      const summary = accountActorSummary(store, String(bound.account_id), String(bound.type || ''));
      if (String(bound.type) === 'github_app') {
        if (summary.app_slug) {
          appSlug = summary.app_slug;
          add(summary.app_slug);
        }
      } else if (summary.actor_login) {
        add(summary.actor_login);
      }
    }
  }
  return { names, appSlug };
}

/** Canonical list of `@` mention names active for a repository (shared by webhook matching and Manager UI). */
export function resolveMentionNames(store?: Store, repositoryId?: string): string[] {
  return resolveMentionSpec(store, repositoryId).names;
}

/**
 * Checks whether comment text mentions the bot using literal, case-insensitive, boundary-safe matching.
 * For the bound GitHub App's slug, matches both `@<slug>` and `@<slug>[bot]` without matching `@<slug>[bot]extra`.
 */
export function bodyMentionsBot(body: string, spec: ResolvedMentionSpec): boolean {
  if (!spec.names.length) return false;
  const appSlugLower = spec.appSlug ? spec.appSlug.toLowerCase() : null;
  return spec.names.some(name => {
    const escaped = escapeRegex(name);
    if (appSlugLower && name.toLowerCase() === appSlugLower) {
      return new RegExp(`(^|[^a-z0-9])@${escaped}(?:\\[bot\\](?![a-z0-9-])|(?![a-z0-9-]|\\[bot\\]))`, 'i').test(body);
    }
    return new RegExp(`(^|[^a-z0-9])@${escaped}(?![a-z0-9-])`, 'i').test(body);
  });
}
