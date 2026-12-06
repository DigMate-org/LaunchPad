import { randomBytes } from 'node:crypto';
import type { Store, Row } from '../storage/database.js';
import { addColumns } from '../storage/trajectories.js';
import type { Actor } from '../app/auth.js';
import { digest, fail, fields, randomId, text, type Json } from '../core/security.js';
import {
  assertCurrent,
  effectiveRepositories,
  narrowActor,
  resolvePrincipalActor,
  restrictActor,
  type ActorContext,
} from '../identity/authorization.js';

export const AGENT_API_SCOPES = ['read', 'tasks', 'knowledge', 'board', 'config'] as const;
export type AgentApiScope = (typeof AGENT_API_SCOPES)[number];

export interface AgentApiScopeInfo {
  id: AgentApiScope;
  capabilities: readonly string[];
  summary: string;
}

/**
 * Curated scope groups for Personal Agent API Tokens.
 * Platform-level capabilities (`platform.manage`, `grants.manage`) are deliberately never mapped here,
 * even when the token owner is a super administrator, keeping external agent blast radius bounded to
 * governed project operations.
 */
export const AGENT_API_SCOPE_CATALOG: readonly AgentApiScopeInfo[] = [
  {
    id: 'read',
    capabilities: ['tasks.read', 'knowledge.read', 'audit.read'],
    summary: 'Read projects, effective configs, tasks/logs, knowledge, skills, overview goals/findings, project computer status, schedules, usage, and audit history.',
  },
  {
    id: 'tasks',
    capabilities: ['tasks.write', 'tasks.manage_own'],
    summary: 'Create and control tasks (pause, cancel, retry, priority, instructions, contract) and manage overview goals, findings, and caretaking evaluations.',
  },
  {
    id: 'knowledge',
    capabilities: ['knowledge.write'],
    summary: 'Create, update, delete, and restore versioned project knowledge files.',
  },
  {
    id: 'board',
    capabilities: ['config.write'],
    summary: 'Inspect and update public board settings, manage board scripts/data ($BOARD_SCRIPTS_DIR / $BOARD_DATA_DIR), configure GitHub Actions OIDC upload rules, and configure/dry-run/publish/delete custom static-site tabs.',
  },
  {
    id: 'config',
    capabilities: ['config.write', 'roles.edit', 'schedules.manage'],
    summary: 'Update project policy, Manager rules, roles/skills, project computer environments, schedules/subscriptions, and list/add-only project secrets (never reads or overwrites existing secrets).',
  },
] as const;

const SCOPE_MAP = new Map<AgentApiScope, AgentApiScopeInfo>(AGENT_API_SCOPE_CATALOG.map(entry => [entry.id, entry]));

export const AGENT_TOKEN_LIMITS = {
  max_active_per_user: 20,
  min_expires_days: 1,
  max_expires_days: 365,
  default_expires_days: 30,
  max_name_length: 80,
  max_project_ids: 100,
} as const;

const AGENT_TOKEN_RE = /^bpat_[a-f0-9]{12}\.[a-f0-9]{48}$/;
const LAST_USED_TOUCH_INTERVAL_MS = 60_000;

export interface AgentTokenRecord {
  id: string;
  principal_id: string;
  user_id: string;
  name: string;
  token_prefix: string;
  scopes: AgentApiScope[];
  project_ids: string[] | null;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
  status: 'active' | 'expired' | 'revoked';
  viewable: boolean;
}

export interface AuthenticatedAgentToken {
  actor: ActorContext;
  token: AgentTokenRecord;
  user: { id: string; username: string; role: 'super_admin' | 'project_admin' };
}

export function agentTokenStorage(store: Store): void {
  store.db.exec(`CREATE TABLE IF NOT EXISTS agent_api_tokens(
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_prefix TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_encrypted TEXT,
    scopes TEXT NOT NULL,
    project_ids TEXT,
    expires_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_api_tokens_user ON agent_api_tokens(user_id, created_at DESC);`);
  addColumns(store.db, 'agent_api_tokens', { token_encrypted: 'TEXT' });
  store.db.exec('DELETE FROM agent_api_tokens WHERE revoked_at IS NOT NULL');
}

function parseScopes(raw: unknown): AgentApiScope[] {
  if (raw === undefined || raw === null) return [...AGENT_API_SCOPES];
  if (!Array.isArray(raw) || !raw.length) return fail(400, 'invalid_token_scopes', 'scopes');
  const seen = new Set<AgentApiScope>();
  for (const item of raw) {
    if (typeof item !== 'string' || !SCOPE_MAP.has(item as AgentApiScope)) {
      return fail(400, 'invalid_token_scopes', 'scopes');
    }
    seen.add(item as AgentApiScope);
  }
  return AGENT_API_SCOPES.filter(scope => seen.has(scope));
}

function parseProjectIds(store: Store, user: Actor, raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return fail(400, 'invalid_project_ids', 'project_ids');
  if (!raw.length) return null;
  if (raw.length > AGENT_TOKEN_LIMITS.max_project_ids) return fail(400, 'invalid_project_ids', 'project_ids');
  const accessible = new Set(effectiveRepositories(store, user.context!));
  const unique = new Set<string>();
  for (const item of raw) {
    const id = text(item, 64);
    if (!/^[1-9]\d{0,19}$/.test(id)) return fail(400, 'invalid_project_ids', 'project_ids');
    if (!accessible.has(id)) return fail(403, 'repository_forbidden', 'project_ids');
    unique.add(id);
  }
  return [...unique].sort();
}

function parseExpiresDays(raw: unknown): number {
  if (raw === undefined || raw === null) return AGENT_TOKEN_LIMITS.default_expires_days;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)
    || raw < AGENT_TOKEN_LIMITS.min_expires_days || raw > AGENT_TOKEN_LIMITS.max_expires_days) {
    return fail(400, 'invalid_expires_in_days', 'expires_in_days');
  }
  return raw;
}

function toRecord(row: Row, now = Date.now()): AgentTokenRecord {
  const scopes = (JSON.parse(String(row.scopes || '[]')) as string[]).filter((s): s is AgentApiScope => SCOPE_MAP.has(s as AgentApiScope));
  const projectIds = row.project_ids ? (JSON.parse(String(row.project_ids)) as string[]) : null;
  const expiresAt = Number(row.expires_at);
  const revokedAt = row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at);
  const lastUsedAt = row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at);
  const status: AgentTokenRecord['status'] = revokedAt ? 'revoked' : expiresAt <= now ? 'expired' : 'active';
  return {
    id: String(row.id),
    principal_id: String(row.principal_id),
    user_id: String(row.user_id),
    name: String(row.name),
    token_prefix: String(row.token_prefix),
    scopes,
    project_ids: projectIds,
    expires_at: new Date(expiresAt).toISOString(),
    last_used_at: lastUsedAt ? new Date(lastUsedAt).toISOString() : null,
    revoked_at: revokedAt ? new Date(revokedAt).toISOString() : null,
    created_at: new Date(Number(row.created_at)).toISOString(),
    status,
    viewable: Boolean(row.token_encrypted) && !revokedAt,
  };
}

export function extractBearerToken(authorization: string | undefined): string | null {
  if (typeof authorization !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1]! : null;
}

export function createAgentToken(
  store: Store,
  user: Actor,
  input: Json,
): { token: string; record: AgentTokenRecord } {
  const context = user.context;
  if (!context) return fail(401, 'login_required');
  assertCurrent(context);
  if (context.channel !== 'web') return fail(403, 'web_session_required');

  fields(input, ['name', 'scopes', 'project_ids', 'expires_in_days']);
  const name = text(input.name, AGENT_TOKEN_LIMITS.max_name_length);
  const scopes = parseScopes(input.scopes);
  const projectIds = parseProjectIds(store, user, input.project_ids);
  const expiresDays = parseExpiresDays(input.expires_in_days);

  const now = Date.now();
  const activeCount = Number(
    store.get(
      'SELECT count(*) AS n FROM agent_api_tokens WHERE user_id=? AND revoked_at IS NULL AND expires_at>?',
      user.id,
      now,
    )?.n ?? 0,
  );
  if (activeCount >= AGENT_TOKEN_LIMITS.max_active_per_user) {
    fail(409, 'agent_token_limit_reached');
  }

  const prefixHex = randomBytes(6).toString('hex');
  const secretHex = randomBytes(24).toString('hex');
  const tokenPrefix = `bpat_${prefixHex}`;
  const rawToken = `${tokenPrefix}.${secretHex}`;
  const tokenHash = digest(rawToken);
  const id = randomId();
  const tokenEncrypted = store.secrets.seal({ token: rawToken }, 'agent-token:' + id);
  const expiresAt = now + expiresDays * 24 * 3600_000;

  store.transaction(() => {
    store.run(
      `INSERT INTO agent_api_tokens(id,principal_id,user_id,name,token_prefix,token_hash,token_encrypted,scopes,project_ids,expires_at,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      id,
      context.principal_id,
      user.id,
      name,
      tokenPrefix,
      tokenHash,
      tokenEncrypted,
      JSON.stringify(scopes),
      projectIds ? JSON.stringify(projectIds) : null,
      expiresAt,
      now,
    );
    store.audit(user.id, 'agent_token.created', id, projectIds?.length === 1 ? projectIds[0]! : null);
  });

  const row = store.get('SELECT * FROM agent_api_tokens WHERE id=?', id)!;
  return { token: rawToken, record: toRecord(row, now) };
}

export function listAgentTokens(store: Store, user: Actor): AgentTokenRecord[] {
  const context = user.context;
  if (!context) return fail(401, 'login_required');
  assertCurrent(context);
  const now = Date.now();
  return store
    .all('SELECT * FROM agent_api_tokens WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC', user.id)
    .map(row => toRecord(row, now));
}

export function readAgentTokenSecret(
  store: Store,
  user: Actor,
  tokenId: string,
): { ok: true; token: string; record: AgentTokenRecord } {
  const context = user.context;
  if (!context) return fail(401, 'login_required');
  assertCurrent(context);
  if (context.channel !== 'web') return fail(403, 'web_session_required');
  const row = store.get('SELECT * FROM agent_api_tokens WHERE id=? AND user_id=?', tokenId, user.id);
  if (!row) return fail(404, 'agent_token_not_found');
  if (row.revoked_at) return fail(410, 'agent_token_revoked');
  if (!row.token_encrypted) return fail(404, 'agent_token_secret_unavailable');
  let unsealed: Json;
  try {
    unsealed = store.secrets.open(String(row.token_encrypted), 'agent-token:' + tokenId);
  } catch {
    return fail(404, 'agent_token_secret_unavailable');
  }
  const rawToken = typeof unsealed.token === 'string' ? unsealed.token : '';
  if (!AGENT_TOKEN_RE.test(rawToken)) return fail(404, 'agent_token_secret_unavailable');
  return { ok: true, token: rawToken, record: toRecord(row) };
}

export function revokeAgentToken(
  store: Store,
  user: Actor,
  tokenId: string,
): { ok: true; deleted: true; id: string; record: AgentTokenRecord } {
  const context = user.context;
  if (!context) return fail(401, 'login_required');
  assertCurrent(context);
  if (context.channel !== 'web') return fail(403, 'web_session_required');
  const row = store.get('SELECT * FROM agent_api_tokens WHERE id=? AND user_id=?', tokenId, user.id);
  if (!row) return fail(404, 'agent_token_not_found');
  const now = Date.now();
  const record: AgentTokenRecord = {
    ...toRecord(row, now),
    status: 'revoked',
    revoked_at: new Date(now).toISOString(),
    viewable: false,
  };
  store.transaction(() => {
    store.run('DELETE FROM agent_api_tokens WHERE id=? AND user_id=?', tokenId, user.id);
    store.audit(user.id, 'agent_token.revoked', tokenId);
  });
  return { ok: true, deleted: true, id: tokenId, record };
}

/**
 * Authenticates a `Bearer bpat_<12hex>.<48hex>` Agent API Token and resolves a live,
 * capability-attenuated `ActorContext` bound to the token owner's current grants.
 *
 * Security invariants:
 * - Never trusts cached permissions: re-projects identity & installation grants live on every request.
 * - Attenuates `ActorContext` strictly to the token's granted scope capabilities (`platform.manage`
 *   and `grants.manage` are never included, even for `super_admin` owners).
 * - Attaches a live revocation/expiry guard so mid-flight revocations abort immediately.
 */
export function authenticateAgentToken(store: Store, authorization: string | undefined): AuthenticatedAgentToken {
  const rawToken = extractBearerToken(authorization);
  if (!rawToken) return fail(401, 'agent_token_required');
  if (!AGENT_TOKEN_RE.test(rawToken)) return fail(401, 'invalid_agent_token');

  const now = Date.now();
  const hash = digest(rawToken);
  const row = store.get(
    `SELECT t.*, u.username AS user_username, u.role AS user_role
     FROM agent_api_tokens t
     JOIN users u ON u.id = t.user_id
     JOIN principals p ON p.id = t.principal_id
     WHERE t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > ?
       AND u.active = 1 AND p.active = 1 AND p.kind = 'human'`,
    hash,
    now,
  );
  if (!row) return fail(401, 'invalid_agent_token');

  const record = toRecord(row, now);
  const allowedCapabilities = new Set<string>();
  for (const scope of record.scopes) {
    for (const cap of SCOPE_MAP.get(scope)?.capabilities ?? []) {
      allowedCapabilities.add(cap);
    }
  }
  // Write-only tokens still need project lookup visibility inside ManagementService.scope(); read tools
  // separately enforce `record.scopes.includes('read')`, so this never unlocks read-only tools.
  if (record.scopes.length > 0) {
    allowedCapabilities.add('tasks.read');
  }

  let baseActor: ActorContext;
  try {
    baseActor = resolvePrincipalActor(store, record.principal_id, null, undefined, 'api');
  } catch {
    return fail(401, 'invalid_agent_token');
  }
  const narrowed = narrowActor(baseActor, [...allowedCapabilities]);
  const guarded = restrictActor(narrowed, () => {
    const live = store.get(
      'SELECT 1 FROM agent_api_tokens WHERE id=? AND revoked_at IS NULL AND expires_at>?',
      record.id,
      Date.now(),
    );
    if (!live) fail(401, 'invalid_agent_token');
  });

  const lastUsed = row.last_used_at === null || row.last_used_at === undefined ? 0 : Number(row.last_used_at);
  if (now - lastUsed >= LAST_USED_TOUCH_INTERVAL_MS) {
    try {
      store.run('UPDATE agent_api_tokens SET last_used_at=? WHERE id=?', now, record.id);
      record.last_used_at = new Date(now).toISOString();
    } catch {
      // Best-effort touch; never fail an authorized request on contention.
    }
  }

  return {
    actor: guarded,
    token: record,
    user: {
      id: String(row.user_id),
      username: String(row.user_username),
      role: row.user_role === 'super_admin' ? 'super_admin' : 'project_admin',
    },
  };
}

/**
 * Console session-only REST API for users to self-manage their own Personal Agent API Tokens:
 * - `GET /api/identity/tokens`
 * - `POST /api/identity/tokens`
 * - `GET /api/identity/tokens/:id/secret`
 * - `DELETE /api/identity/tokens/:id`
 */
export function agentTokensConsoleApi(
  store: Store,
  user: Actor,
  method: string,
  url: URL,
  body: Json,
  publicOrigin?: string,
): { status: number; body: Json; headers?: Record<string, string> } | undefined {
  const path = url.pathname;
  if (path === '/api/identity/tokens') {
    if (method === 'GET') {
      const origin = (publicOrigin || '').replace(/\/+$/, '');
      const visibleProjects = effectiveRepositories(store, user.context!);
      const projects = visibleProjects.length
        ? store
            .all(
              `SELECT id, full_name FROM repositories WHERE id IN (${visibleProjects.map(() => '?').join(',')}) ORDER BY full_name`,
              ...visibleProjects,
            )
            .map(row => ({ id: String(row.id), full_name: String(row.full_name) }))
        : [];
      return {
        status: 200,
        body: {
          tokens: listAgentTokens(store, user) as unknown as Json,
          scopes: AGENT_API_SCOPE_CATALOG as unknown as Json,
          limits: AGENT_TOKEN_LIMITS as unknown as Json,
          projects: projects as unknown as Json,
          endpoints: {
            base_url: origin ? `${origin}/api/agent/v1` : '/api/agent/v1',
            mcp_url: origin ? `${origin}/api/agent/v1/mcp` : '/api/agent/v1/mcp',
            tools_url: origin ? `${origin}/api/agent/v1/tools` : '/api/agent/v1/tools',
            bootstrap_url: origin ? `${origin}/docs/agent-bootstrap.md` : '/docs/agent-bootstrap.md',
            docs_url: origin ? `${origin}/docs/agent-api.md` : '/docs/agent-api.md',
            skill_url: origin ? `${origin}/docs/agent-skill/SKILL.md` : '/docs/agent-skill/SKILL.md',
            skill_manifest_url: origin ? `${origin}/docs/agent-skill/manifest.json` : '/docs/agent-skill/manifest.json',
            tools_reference_url: origin ? `${origin}/docs/agent-skill/references/tools.md` : '/docs/agent-skill/references/tools.md',
            workflows_reference_url: origin ? `${origin}/docs/agent-skill/references/workflows.md` : '/docs/agent-skill/references/workflows.md',
            board_ingest_url: origin ? `${origin}/api/board-ingest/v1` : '/api/board-ingest/v1',
          },
        },
        headers: { 'Cache-Control': 'no-store' },
      };
    }
    if (method === 'POST') {
      const created = createAgentToken(store, user, body);
      return {
        status: 201,
        body: {
          token: created.token,
          record: created.record as unknown as Json,
        },
        headers: { 'Cache-Control': 'no-store' },
      };
    }
    return fail(405, 'method_not_allowed');
  }
  const secretMatch = /^\/api\/identity\/tokens\/([a-f0-9]+)\/secret$/.exec(path);
  if (secretMatch) {
    if (method === 'GET') {
      return {
        status: 200,
        body: readAgentTokenSecret(store, user, secretMatch[1]!) as unknown as Json,
        headers: { 'Cache-Control': 'no-store' },
      };
    }
    return fail(405, 'method_not_allowed');
  }
  const match = /^\/api\/identity\/tokens\/([a-f0-9]+)$/.exec(path);
  if (match) {
    if (method === 'DELETE') {
      fields(body, []);
      const revoked = revokeAgentToken(store, user, match[1]!);
      return {
        status: 200,
        body: revoked as unknown as Json,
        headers: { 'Cache-Control': 'no-store' },
      };
    }
    return fail(405, 'method_not_allowed');
  }
  return undefined;
}
