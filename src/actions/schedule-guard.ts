import type { Row, Store } from '../storage/database.js';
import { randomId } from '../core/security.js';
import { registeredRedactor } from '../core/redaction.js';
import { stop, TaskError } from '../agent/common.js';
import type { GitCache } from '../agent/git-cache.js';
import { GitHub, renewBeforeMs } from '../github/client.js';
import { installationExecutionDenied } from '../installations/archive.js';
import { covers, projectCeiling } from '../projects/ceiling.js';
import { recordBotWorkflowDispatch } from '../tasks/workflow-dispatch.js';
import {
  isWorkflowFilePath,
  parseEventBranchMismatchJobsJson,
  parseScheduledWorkflowYaml,
  resolveDueWorkflowCycle,
  type ParsedScheduledWorkflow,
} from './schedule-guard-parser.js';
import {
  ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING,
  ensureScheduleGuardState,
  getActionsScheduleGuardSettings,
  pruneScheduleGuardHistory,
  requestScheduleGuardScan,
  saveScannedScheduledWorkflows,
  type ActionsScheduleGuardSettings,
  type ActionsScheduleGuardStateRow,
  type GuardCancelDecision,
} from './schedule-guard-storage.js';

export const DEFAULT_SCHEDULE_GUARD_TICK_MS = 15_000;
export const DEFAULT_SCHEDULE_GUARD_SCAN_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_SCHEDULE_GUARD_LATE_CHECK_INTERVAL_MS = 5 * 60_000;
const MAX_WORKFLOW_FILES = 200;
const MAX_WORKFLOW_FILE_BYTES = 512 * 1024;
const LEASE_TTL_MS = 120_000;
const ACTIVE_RUN_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);

type Connected = {
  github: GitHub;
  scan: { lease: string };
  credentials: unknown;
  installation: unknown;
  repoPermissions: Record<string, unknown> | null;
};

const installationRevision = (store: Store, repo: Row) =>
  store.get(
    `SELECT i.revision FROM installed_repositories r
     JOIN github_installations i ON i.account_id=r.account_id AND i.installation_id=r.installation_id
     WHERE r.account_id=? AND r.repository_id=?`,
    repo.account_id,
    repo.id,
  )?.revision ?? null;

export interface ActionsScheduleGuardOptions {
  apiUrl?: string;
  gitCache?: GitCache;
  now?: () => number;
  tickIntervalMs?: number;
  scanIntervalMs?: number;
  lateCheckIntervalMs?: number;
  dispatchLookupDelayMs?: number;
  cancelSettleMs?: number;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Deterministic control-plane guard for delayed GitHub Actions `on.schedule` workflows.
 *
 * - Discovers scheduled workflows exclusively from the repository's trusted default branch (GitCache hit first,
 *   then GitHub REST Contents/Blob API fallback; never reads PRs or unmerged refs).
 * - Enabled by default for enabled projects when the project ceiling reaches `issue` and credentials grant
 *   `actions: write`, degrading quietly with structured preflight diagnostics when prerequisites are absent.
 * - Deterministically dispatches `workflow_dispatch` with zero LLM/task overhead after the configured grace period,
 *   confirming live on GitHub that the logical cycle has neither a `schedule` run nor an active/succeeded run.
 * - Safely cancels late duplicate `schedule` runs (`runB`) only after live-checking the fallback run (`runA`) on GitHub
 *   and confirming `runA` is still `queued`/`in_progress` or `completed` with `success` (preserving `runB` if `runA`
 *   was cancelled, failed, timed out, or unconfirmed to prevent double-kill).
 */
export class ActionsScheduleGuard {
  private timer?: ReturnType<typeof setInterval>;
  private active?: Promise<void>;
  private pendingWake = false;
  private closing = false;
  private readonly clients = new Map<string, Connected>();
  private readonly apiUrl: string;
  private readonly gitCache?: GitCache;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly scanIntervalMs: number;
  private readonly lateCheckIntervalMs: number;
  private readonly dispatchLookupDelayMs: number;
  private readonly cancelSettleMs: number;

  constructor(readonly store: Store, options: ActionsScheduleGuardOptions = {}) {
    this.apiUrl = options.apiUrl || 'https://api.github.com';
    this.gitCache = options.gitCache;
    this.now = options.now ?? (() => Date.now());
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_SCHEDULE_GUARD_TICK_MS;
    this.scanIntervalMs = options.scanIntervalMs ?? DEFAULT_SCHEDULE_GUARD_SCAN_INTERVAL_MS;
    this.lateCheckIntervalMs = options.lateCheckIntervalMs ?? DEFAULT_SCHEDULE_GUARD_LATE_CHECK_INTERVAL_MS;
    this.dispatchLookupDelayMs = options.dispatchLookupDelayMs ?? 1200;
    this.cancelSettleMs = options.cancelSettleMs ?? 2000;
  }

  start(): void {
    if (this.timer || this.closing) return;
    this.timer = setInterval(() => { void this.tick(); }, this.tickIntervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  wake(): void {
    if (this.closing) return;
    if (this.active) {
      this.pendingWake = true;
      return;
    }
    void this.tick();
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.active;
    await Promise.all([...this.clients.keys()].map(id => this.drop(id)));
  }

  async tick(): Promise<void> {
    if (this.closing) return;
    if (this.active) return this.active;
    const run = (async () => {
      do {
        this.pendingWake = false;
        await this.work();
      } while (this.pendingWake && !this.closing);
    })().finally(() => { this.active = undefined; });
    this.active = run;
    return run;
  }

  /** Immediately forces a trusted default-branch scan for a single repository (used by console/management API). */
  async scanRepository(repositoryId: string, options: { force?: boolean } = {}): Promise<{ scanned: boolean; error?: string | null }> {
    const repo = this.store.get(
      'SELECT r.* FROM repositories r JOIN policies p ON p.repository_id=r.id WHERE r.id=? AND p.enabled=1',
      repositoryId,
    );
    if (!repo) return { scanned: false, error: 'project_disabled' };
    const nowMs = this.now();
    ensureScheduleGuardState(this.store, repositoryId, nowMs);
    if (options.force !== false) requestScheduleGuardScan(this.store, repositoryId, nowMs, false);
    const lease = randomId();
    if (
      !this.store.run(
        'UPDATE actions_schedule_guard_state SET lease=?, lease_until=? WHERE repository_id=? AND lease_until<=?',
        lease,
        nowMs + LEASE_TTL_MS,
        repositoryId,
        nowMs,
      ).changes
    ) {
      return { scanned: false, error: 'schedule_guard_busy' };
    }
    try {
      const connected = await this.client(repo, lease, options.force !== false);
      await this.syncPreflightMetadata(repo, connected);
      await this.scanWorkflows(connected.github, repo, lease, options.force !== false);
      return { scanned: true, error: null };
    } catch (error) {
      await this.drop(repositoryId);
      const code = error instanceof TaskError ? error.code : 'schedule_guard_scan_failed';
      this.store.run(
        'UPDATE actions_schedule_guard_state SET last_error=?, next_scan_at_ms=?, scan_needed=0, updated_at=? WHERE repository_id=? AND lease=?',
        code,
        this.now() + this.scanIntervalMs,
        new Date(this.now()).toISOString(),
        repositoryId,
        lease,
      );
      return { scanned: false, error: code };
    } finally {
      this.store.run(
        'UPDATE actions_schedule_guard_state SET lease=NULL, lease_until=0 WHERE repository_id=? AND lease=?',
        repositoryId,
        lease,
      );
    }
  }

  private async work(): Promise<void> {
    if (!this.store.hasTable('actions_schedule_guard_state')) return;
    const repos = this.store.all(
      'SELECT r.* FROM repositories r JOIN policies p ON p.repository_id=r.id WHERE p.enabled=1',
    );
    const enabledIds = new Set(repos.map(r => String(r.id)));
    for (const id of [...this.clients.keys()]) {
      if (!enabledIds.has(id)) await this.drop(id);
    }

    for (const repo of repos) {
      if (this.closing) break;
      const repoId = String(repo.id);
      if (installationExecutionDenied(this.store, String(repo.account_id), repoId)) {
        await this.drop(repoId);
        continue;
      }
      const nowMs = this.now();
      const state = ensureScheduleGuardState(this.store, repoId, nowMs);
      const settings = getActionsScheduleGuardSettings(this.store, repoId);

      const needsScan = Boolean(state.scan_needed) || (settings.enabled && Number(state.next_scan_at_ms) <= nowMs);
      const hasPendingCancel = Boolean(
        this.store.get(
          "SELECT 1 FROM actions_schedule_guard_cancels WHERE repository_id=? AND decision='pending' LIMIT 1",
          repoId,
        ),
      );
      const hasDueDispatch = settings.enabled && this.hasLocalDueCandidate(repoId, settings, state, nowMs);
      const hasLateFallbackPoll = settings.enabled && settings.cancel_late_duplicate && this.hasActiveDispatchForLatePoll(repoId, nowMs);

      if (!needsScan && !hasPendingCancel && !hasDueDispatch && !hasLateFallbackPoll) continue;

      const lease = randomId();
      if (
        !this.store.run(
          'UPDATE actions_schedule_guard_state SET lease=?, lease_until=? WHERE repository_id=? AND lease_until<=?',
          lease,
          nowMs + LEASE_TTL_MS,
          repoId,
          nowMs,
        ).changes
      ) {
        continue;
      }

      try {
        await this.processRepository(repo, lease, { needsScan, hasPendingCancel, hasDueDispatch, hasLateFallbackPoll });
      } catch (error) {
        await this.drop(repoId);
        const code = error instanceof TaskError ? error.code : 'schedule_guard_failed';
        const backoffMs = error instanceof TaskError && error.code === 'github_rate_limited' && error.retryAfterMs
          ? Math.max(60_000, Math.min(error.retryAfterMs, this.scanIntervalMs))
          : this.scanIntervalMs;
        this.store.run(
          'UPDATE actions_schedule_guard_state SET last_error=?, next_scan_at_ms=?, scan_needed=0, updated_at=? WHERE repository_id=? AND lease=?',
          code,
          this.now() + backoffMs,
          new Date(this.now()).toISOString(),
          repoId,
          lease,
        );
      } finally {
        this.store.run(
          'UPDATE actions_schedule_guard_state SET lease=NULL, lease_until=0 WHERE repository_id=? AND lease=?',
          repoId,
          lease,
        );
      }
    }
  }

  private hasLocalDueCandidate(
    repoId: string,
    settings: ActionsScheduleGuardSettings,
    state: ActionsScheduleGuardStateRow,
    nowMs: number,
  ): boolean {
    const policy = this.store.get('SELECT * FROM policies WHERE repository_id=?', repoId);
    if (!policy?.enabled || !covers(projectCeiling(this.store, repoId, policy), ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING)) {
      return false;
    }
    if (state.actions_permission && !['write', 'admin'].includes(state.actions_permission)) return false;

    const rows = this.store.all(
      'SELECT workflow_path, crons_json, has_workflow_dispatch, required_inputs_missing_default_json, event_branch_mismatch_jobs_json, parse_error, first_seen_at_ms FROM actions_schedule_guard_workflows WHERE repository_id=?',
      repoId,
    );
    if (!rows.length) return false;
    const excluded = new Set(settings.excluded_workflows.map(w => w.toLowerCase()));
    const graceMs = settings.grace_minutes * 60_000;
    const maxStaleLagMs = Math.max(graceMs + 2 * 3600_000, 3 * 3600_000);

    for (const row of rows) {
      const wfPath = String(row.workflow_path);
      if (excluded.has(wfPath.toLowerCase())) continue;
      if (row.parse_error || !row.has_workflow_dispatch) continue;
      if (parseJsonStringArray(row.required_inputs_missing_default_json).length > 0) continue;
      if (parseEventBranchMismatchJobsJson(row.event_branch_mismatch_jobs_json).length > 0) continue;
      const crons = parseJsonStringArray(row.crons_json);
      if (!crons.length) continue;
      const baselineMs = Math.max(Number(state.activated_at_ms), Number(row.first_seen_at_ms));
      const due = resolveDueWorkflowCycle(crons, nowMs, graceMs, baselineMs, maxStaleLagMs);
      if (!due) continue;
      if (
        this.store.get(
          'SELECT 1 FROM actions_schedule_guard_dispatches WHERE repository_id=? AND workflow_path=? AND cycle_key=?',
          repoId,
          wfPath,
          due.cycleKey,
        )
      ) {
        continue;
      }
      if (
        due.subGrace
        && this.store.get(
          `SELECT 1 FROM actions_schedule_guard_dispatches
           WHERE repository_id=? AND workflow_path=? AND state IN ('inflight','dispatched','unknown') AND dispatched_at_ms > ?`,
          repoId,
          wfPath,
          nowMs - graceMs,
        )
      ) {
        continue;
      }
      return true;
    }
    return false;
  }

  private hasActiveDispatchForLatePoll(repoId: string, nowMs: number): boolean {
    const cutoff = nowMs - this.lateCheckIntervalMs;
    const minDispatched = nowMs - 6 * 3600_000;
    return Boolean(
      this.store.get(
        `SELECT 1 FROM actions_schedule_guard_dispatches
         WHERE repository_id=?
           AND state='dispatched'
           AND next_cycle_at_ms > ?
           AND dispatched_at_ms >= ?
           AND last_late_check_at_ms <= ?
         LIMIT 1`,
        repoId,
        nowMs,
        minDispatched,
        cutoff,
      ),
    );
  }

  private async client(repo: Row, lease: string, refresh = false): Promise<Connected> {
    const repoId = String(repo.id);
    const account = this.store.get('SELECT type, credentials FROM accounts WHERE id=?', repo.account_id);
    const installation = installationRevision(this.store, repo);
    const held = this.clients.get(repoId);
    if (held) {
      const known = held.github.repository;
      const permissionsIncomplete = held.github.isAppInstallation
        && (held.github.installationPermissions?.actions !== 'write' || !held.github.installationPermissions?.contents);
      if (
        !refresh
        && !permissionsIncomplete
        && known.account_id === repo.account_id
        && known.owner_id === repo.owner_id
        && known.full_name === repo.full_name
        && held.credentials === account?.credentials
        && held.installation === installation
        && (!held.github.expiresAt || Date.parse(held.github.expiresAt) - this.now() > renewBeforeMs)
      ) {
        held.scan.lease = lease;
        return held;
      }
      await this.drop(repoId);
    }
    if (!account) return stop('github_account_missing');
    const scan = { lease };
    const guard = async () => {
      if (this.closing) stop('schedule_guard_closing');
      const policy = this.store.get('SELECT enabled FROM policies WHERE repository_id=?', repoId);
      if (!policy?.enabled) stop('repository_policy_disabled');
      const nowMs = this.now();
      if (
        !this.store.run(
          'UPDATE actions_schedule_guard_state SET lease_until=? WHERE repository_id=? AND lease=? AND lease_until>?',
          nowMs + LEASE_TTL_MS,
          repoId,
          scan.lease,
          nowMs,
        ).changes
      ) {
        stop('schedule_guard_lease_lost');
      }
    };
    const github = new GitHub(this.store, repo, registeredRedactor(this.store), guard, this.apiUrl);
    github.purpose = 'actions_schedule_guard';
    const connected: Connected = {
      github,
      scan,
      credentials: account.credentials,
      installation,
      repoPermissions: null,
    };
    this.clients.set(repoId, connected);
    const liveRepo = await github.connect(false, undefined, { metadata: 'read', contents: 'read', actions: 'read' });
    connected.repoPermissions = liveRepo?.permissions && typeof liveRepo.permissions === 'object'
      ? liveRepo.permissions as Record<string, unknown>
      : null;
    return connected;
  }

  private async drop(repoId: string): Promise<void> {
    const held = this.clients.get(repoId);
    if (!held) return;
    this.clients.delete(repoId);
    await held.github.revokeTokens('actions_schedule_guard');
  }

  private async syncPreflightMetadata(repo: Row, connected: Connected): Promise<ActionsScheduleGuardStateRow> {
    const repoId = String(repo.id);
    const account = this.store.get('SELECT type FROM accounts WHERE id=?', repo.account_id);
    const accountType = account?.type ? String(account.type) : null;
    const github = connected.github;
    let actionsPermission: string | null = null;
    let contentsPermission: string | null = null;
    let hasWorkflowRunWebhook: number | null = null;
    let hasPushWebhook: number | null = null;

    if (accountType === 'github_app') {
      actionsPermission = github.installationPermissions?.actions ?? 'none';
      contentsPermission = github.installationPermissions?.contents ?? 'none';
      hasWorkflowRunWebhook = github.installationEvents ? Number(github.installationEvents.includes('workflow_run')) : null;
      hasPushWebhook = github.installationEvents ? Number(github.installationEvents.includes('push')) : null;
    } else if (accountType === 'bot_account') {
      const rp = connected.repoPermissions;
      if (rp) {
        const canWrite = rp.admin === true || rp.maintain === true || rp.push === true;
        const canRead = canWrite || rp.pull === true || rp.triage === true;
        actionsPermission = canWrite ? 'write' : canRead ? 'read' : 'none';
        contentsPermission = canWrite ? 'write' : canRead ? 'read' : 'none';
      }
    }

    this.store.run(
      `UPDATE actions_schedule_guard_state
       SET default_branch=?, account_type=?, actions_permission=?, contents_permission=?,
           has_workflow_run_webhook=?, has_push_webhook=?, updated_at=?
       WHERE repository_id=?`,
      github.defaultBranch,
      accountType,
      actionsPermission,
      contentsPermission,
      hasWorkflowRunWebhook,
      hasPushWebhook,
      new Date(this.now()).toISOString(),
      repoId,
    );
    return this.store.get('SELECT * FROM actions_schedule_guard_state WHERE repository_id=?', repoId) as unknown as ActionsScheduleGuardStateRow;
  }

  private canWriteActions(state: ActionsScheduleGuardStateRow): boolean {
    if (state.account_type === 'github_app') {
      return state.actions_permission === 'write' || state.actions_permission === 'admin';
    }
    if (state.actions_permission === null) return true;
    return state.actions_permission === 'write' || state.actions_permission === 'admin';
  }

  private canReadContents(state: ActionsScheduleGuardStateRow): boolean {
    if (state.contents_permission === null) return true;
    return ['read', 'write', 'admin'].includes(state.contents_permission);
  }

  private async processRepository(
    repo: Row,
    lease: string,
    work: { needsScan: boolean; hasPendingCancel: boolean; hasDueDispatch: boolean; hasLateFallbackPoll: boolean },
  ): Promise<void> {
    const repoId = String(repo.id);
    const connected = await this.client(repo, lease);
    const state = await this.syncPreflightMetadata(repo, connected);
    const github = connected.github;

    if (work.needsScan) {
      await this.scanWorkflows(github, repo, lease, Boolean(state.scan_needed));
    }

    const freshSettings = getActionsScheduleGuardSettings(this.store, repoId);
    const freshState = this.store.get('SELECT * FROM actions_schedule_guard_state WHERE repository_id=?', repoId) as unknown as ActionsScheduleGuardStateRow;

    if (freshSettings.enabled) {
      await this.checkDueWorkflows(github, repo, freshSettings, freshState);
    }
    if (freshSettings.enabled && freshSettings.cancel_late_duplicate && work.hasLateFallbackPoll) {
      await this.discoverMissedLateScheduleRuns(github, repo, freshSettings, freshState);
    }
    await this.processPendingCancels(github, repo, freshSettings, freshState);
  }

  private async scanWorkflows(github: GitHub, repo: Row, lease: string, force: boolean): Promise<void> {
    const repoId = String(repo.id);
    const nowMs = this.now();
    const state = this.store.get('SELECT * FROM actions_schedule_guard_state WHERE repository_id=?', repoId) as unknown as ActionsScheduleGuardStateRow;
    if (!this.canReadContents(state)) {
      this.store.run(
        'UPDATE actions_schedule_guard_state SET last_scanned_at_ms=?, next_scan_at_ms=?, scan_needed=0, last_error=NULL, updated_at=? WHERE repository_id=? AND lease=?',
        nowMs,
        nowMs + this.scanIntervalMs,
        new Date(nowMs).toISOString(),
        repoId,
        lease,
      );
      return;
    }

    const refObj = await github.ref(github.defaultBranch);
    const headSha = typeof refObj?.object?.sha === 'string' && /^[a-f0-9]{40}$/.test(refObj.object.sha)
      ? refObj.object.sha
      : null;

    if (!headSha) {
      saveScannedScheduledWorkflows(this.store, repoId, null, [], nowMs);
      this.store.run(
        'UPDATE actions_schedule_guard_state SET last_scanned_sha=NULL, last_scanned_at_ms=?, next_scan_at_ms=?, scan_needed=0, last_error=NULL, updated_at=? WHERE repository_id=? AND lease=?',
        nowMs,
        nowMs + this.scanIntervalMs,
        new Date(nowMs).toISOString(),
        repoId,
        lease,
      );
      return;
    }

    if (!force && state.last_scanned_sha === headSha && Number(state.last_scanned_at_ms) > 0) {
      this.store.run(
        'UPDATE actions_schedule_guard_state SET last_scanned_at_ms=?, next_scan_at_ms=?, scan_needed=0, last_error=NULL, updated_at=? WHERE repository_id=? AND lease=?',
        nowMs,
        nowMs + this.scanIntervalMs,
        new Date(nowMs).toISOString(),
        repoId,
        lease,
      );
      return;
    }

    const files = await this.readWorkflowFilesFromTrustedCommit(github, repoId, headSha);
    const parsed: ParsedScheduledWorkflow[] = [];
    for (const file of files) {
      const wf = parseScheduledWorkflowYaml(file.path, file.content);
      if (wf) parsed.push(wf);
    }
    parsed.sort((a, b) => a.workflow_path.localeCompare(b.workflow_path, 'en'));
    saveScannedScheduledWorkflows(this.store, repoId, headSha, parsed, nowMs);
    this.store.run(
      'UPDATE actions_schedule_guard_state SET last_scanned_sha=?, last_scanned_at_ms=?, next_scan_at_ms=?, scan_needed=0, last_error=NULL, updated_at=? WHERE repository_id=? AND lease=?',
      headSha,
      nowMs,
      nowMs + this.scanIntervalMs,
      new Date(nowMs).toISOString(),
      repoId,
      lease,
    );
  }

  private async readWorkflowFilesFromTrustedCommit(
    github: GitHub,
    repositoryId: string,
    commitSha: string,
  ): Promise<Array<{ path: string; content: string }>> {
    // 1. Prefer existing local GitCache commit (0 extra GitHub API calls).
    if (this.gitCache) {
      try {
        const listing = await this.gitCache.listing(repositoryId, commitSha);
        const candidates = listing.tree
          .filter(
            e => e.type === 'blob'
              && ['100644', '100755'].includes(e.mode)
              && isWorkflowFilePath(e.path)
              && (e.size ?? 0) <= MAX_WORKFLOW_FILE_BYTES,
          )
          .slice(0, MAX_WORKFLOW_FILES);
        const out: Array<{ path: string; content: string }> = [];
        let complete = true;
        for (const entry of candidates) {
          const blob = await this.gitCache.blob(repositoryId, entry.sha);
          if (!blob) { complete = false; break; }
          if (blob.length <= MAX_WORKFLOW_FILE_BYTES) {
            out.push({ path: entry.path, content: blob.toString('utf8') });
          }
        }
        if (complete) return out;
      } catch {
        // Cache miss or unavailable: fall back cleanly to GitHub REST API for `.github/workflows`.
      }
    }

    // 2. Fallback to GitHub Contents + immutable Blob API pinned to the trusted default-branch commit SHA.
    const dir = await github.request(
      'GET',
      github.path('/contents/.github/workflows?ref=' + encodeURIComponent(commitSha)),
      undefined,
      true,
    );
    if (!Array.isArray(dir)) return [];

    const out: Array<{ path: string; content: string }> = [];
    for (const item of dir) {
      if (out.length >= MAX_WORKFLOW_FILES) break;
      if (!item || item.type !== 'file') continue;
      const path = typeof item.path === 'string' ? item.path : '';
      if (!isWorkflowFilePath(path)) continue;
      if (Number(item.size || 0) > MAX_WORKFLOW_FILE_BYTES) continue;

      if (typeof item.content === 'string') {
        const buf = Buffer.from(item.content, item.encoding === 'base64' ? 'base64' : 'utf8');
        if (buf.length <= MAX_WORKFLOW_FILE_BYTES) out.push({ path, content: buf.toString('utf8') });
        continue;
      }
      const sha = typeof item.sha === 'string' ? item.sha : '';
      if (!/^[a-f0-9]{40}$/.test(sha)) continue;
      const blob = await github.snapshotBlob(sha);
      if (!blob || blob.skipped || typeof blob.content !== 'string') continue;
      const buf = Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8');
      if (buf.length <= MAX_WORKFLOW_FILE_BYTES) out.push({ path, content: buf.toString('utf8') });
    }
    return out;
  }

  private async checkDueWorkflows(
    github: GitHub,
    repo: Row,
    settings: ActionsScheduleGuardSettings,
    state: ActionsScheduleGuardStateRow,
  ): Promise<void> {
    const repoId = String(repo.id);
    const policy = this.store.get('SELECT * FROM policies WHERE repository_id=?', repoId);
    if (!policy?.enabled || !settings.enabled) return;
    if (!covers(projectCeiling(this.store, repoId, policy), ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING)) return;
    if (!this.canWriteActions(state)) return;

    const rows = this.store.all(
      'SELECT * FROM actions_schedule_guard_workflows WHERE repository_id=? ORDER BY workflow_path ASC',
      repoId,
    );
    const excluded = new Set(settings.excluded_workflows.map(w => w.toLowerCase()));
    const graceMs = settings.grace_minutes * 60_000;
    const maxStaleLagMs = Math.max(graceMs + 2 * 3600_000, 3 * 3600_000);
    const defaultBranch = github.defaultBranch;

    for (const row of rows) {
      if (this.closing) break;
      const wfPath = String(row.workflow_path);
      const wfBasename = String(row.workflow_basename);
      if (excluded.has(wfPath.toLowerCase())) continue;
      if (row.parse_error || !row.has_workflow_dispatch) continue;
      if (parseJsonStringArray(row.required_inputs_missing_default_json).length > 0) continue;
      if (parseEventBranchMismatchJobsJson(row.event_branch_mismatch_jobs_json).length > 0) continue;
      const crons = parseJsonStringArray(row.crons_json);
      if (!crons.length) continue;

      const nowMs = this.now();
      const baselineMs = Math.max(Number(state.activated_at_ms), Number(row.first_seen_at_ms));
      const due = resolveDueWorkflowCycle(crons, nowMs, graceMs, baselineMs, maxStaleLagMs);
      if (!due) continue;

      if (
        this.store.get(
          'SELECT 1 FROM actions_schedule_guard_dispatches WHERE repository_id=? AND workflow_path=? AND cycle_key=?',
          repoId,
          wfPath,
          due.cycleKey,
        )
      ) {
        continue;
      }
      if (
        due.subGrace
        && this.store.get(
          `SELECT 1 FROM actions_schedule_guard_dispatches
           WHERE repository_id=? AND workflow_path=? AND state IN ('inflight','dispatched','unknown') AND dispatched_at_ms > ?`,
          repoId,
          wfPath,
          nowMs - graceMs,
        )
      ) {
        continue;
      }

      // Confirm live on GitHub right before dispatching.
      const listing = await github.request(
        'GET',
        github.path(`/actions/workflows/${encodeURIComponent(wfBasename)}/runs?branch=${encodeURIComponent(defaultBranch)}&per_page=30`),
        undefined,
        true,
      );
      if (!listing) {
        // Workflow file not found on GitHub Actions API: schedule a fresh default-branch scan.
        requestScheduleGuardScan(this.store, repoId, nowMs, false);
        continue;
      }
      const runs = Array.isArray(listing.workflow_runs) ? listing.workflow_runs : [];
      const windowStartMs = due.cycleAtMs - 30_000;
      const windowEndMs = due.subGrace ? nowMs + 60_000 : due.nextCycleAtMs;
      const cycleRuns = runs.filter((r: any) => {
        if (String(r?.head_branch || '') !== defaultBranch) return false;
        const createdMs = typeof r?.created_at === 'string' ? Date.parse(r.created_at) : NaN;
        return Number.isFinite(createdMs) && createdMs >= windowStartMs && createdMs < windowEndMs;
      });

      const scheduleRun = cycleRuns.find((r: any) => String(r?.event || '').toLowerCase() === 'schedule');
      if (scheduleRun) {
        const nowIso = new Date(this.now()).toISOString();
        this.store.run(
          `INSERT OR IGNORE INTO actions_schedule_guard_dispatches
            (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
             cycle_at_ms, next_cycle_at_ms, grace_minutes, state, reason, observed_run_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', 'schedule_already_ran', ?, ?, ?)`,
          `asgd_${randomId().slice(0, 16)}`,
          repoId,
          wfPath,
          wfBasename,
          defaultBranch,
          due.cycleKey,
          due.cycleAtMs,
          due.nextCycleAtMs,
          settings.grace_minutes,
          Number(scheduleRun.id) || null,
          nowIso,
          nowIso,
        );
        pruneScheduleGuardHistory(this.store, repoId, this.now());
        continue;
      }

      const activeOrSuccess = cycleRuns.find((r: any) => {
        const st = String(r?.status || '').toLowerCase();
        const conc = String(r?.conclusion || '').toLowerCase();
        return ACTIVE_RUN_STATUSES.has(st) || (st === 'completed' && conc === 'success');
      });
      if (activeOrSuccess) {
        const st = String(activeOrSuccess.status || '').toLowerCase();
        const nowIso = new Date(this.now()).toISOString();
        this.store.run(
          `INSERT OR IGNORE INTO actions_schedule_guard_dispatches
            (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
             cycle_at_ms, next_cycle_at_ms, grace_minutes, state, reason, observed_run_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', ?, ?, ?, ?)`,
          `asgd_${randomId().slice(0, 16)}`,
          repoId,
          wfPath,
          wfBasename,
          defaultBranch,
          due.cycleKey,
          due.cycleAtMs,
          due.nextCycleAtMs,
          settings.grace_minutes,
          st === 'completed' ? 'cycle_already_succeeded' : 'cycle_run_active',
          Number(activeOrSuccess.id) || null,
          nowIso,
          nowIso,
        );
        pruneScheduleGuardHistory(this.store, repoId, this.now());
        continue;
      }

      // Re-verify live policy/settings immediately before sending workflow_dispatch.
      const recheckPolicy = this.store.get('SELECT * FROM policies WHERE repository_id=?', repoId);
      const recheckSettings = getActionsScheduleGuardSettings(this.store, repoId);
      if (
        !recheckPolicy?.enabled
        || !recheckSettings.enabled
        || !covers(projectCeiling(this.store, repoId, recheckPolicy), ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING)
        || recheckSettings.excluded_workflows.some(w => w.toLowerCase() === wfPath.toLowerCase())
      ) {
        continue;
      }

      await this.dispatchFallbackRun(github, repoId, wfPath, wfBasename, defaultBranch, due, recheckSettings.grace_minutes);
    }
  }

  private async dispatchFallbackRun(
    github: GitHub,
    repoId: string,
    wfPath: string,
    wfBasename: string,
    defaultBranch: string,
    due: { cycleAtMs: number; nextCycleAtMs: number; cycleKey: string },
    graceMinutes: number,
  ): Promise<void> {
    const dispatchId = `asgd_${randomId().slice(0, 16)}`;
    const dispatchedAtMs = this.now();
    const nowIso = new Date(dispatchedAtMs).toISOString();
    const dispatchKey = `schedule_guard:${wfPath}:${due.cycleKey}`;

    const inserted = this.store.run(
      `INSERT OR IGNORE INTO actions_schedule_guard_dispatches
        (id, repository_id, workflow_path, workflow_basename, default_branch, cycle_key,
         cycle_at_ms, next_cycle_at_ms, grace_minutes, state, dispatched_at_ms, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'inflight', ?, ?, ?)`,
      dispatchId,
      repoId,
      wfPath,
      wfBasename,
      defaultBranch,
      due.cycleKey,
      due.cycleAtMs,
      due.nextCycleAtMs,
      graceMinutes,
      dispatchedAtMs,
      nowIso,
      nowIso,
    );
    if (!inserted.changes) return;

    const botDispatchId = recordBotWorkflowDispatch(this.store, {
      repositoryId: repoId,
      taskId: null,
      triggerId: null,
      source: 'schedule_guard',
      dispatchKey,
      workflow: wfPath,
      ref: defaultBranch,
      state: 'inflight',
      dispatchedAtMs,
    });
    if (botDispatchId) {
      this.store.run('UPDATE actions_schedule_guard_dispatches SET bot_dispatch_id=? WHERE id=?', botDispatchId, dispatchId);
    }

    try {
      const response = await github.withPermissions({ actions: 'write' }, writeToken =>
        github.request(
          'POST',
          github.path(`/actions/workflows/${encodeURIComponent(wfBasename)}/dispatches`),
          { ref: defaultBranch, return_run_details: true },
          false,
          writeToken,
        ),
      );

      let runId: number | null = Number.isSafeInteger(Number(response?.workflow_run_id)) && Number(response.workflow_run_id) > 0
        ? Number(response.workflow_run_id)
        : null;
      let htmlUrl: string | null = typeof response?.html_url === 'string' && /^https:\/\//.test(response.html_url)
        ? response.html_url
        : typeof response?.run_url === 'string' && /^https:\/\//.test(response.run_url)
          ? response.run_url
          : null;

      if (runId === null) {
        const found = await this.lookupDispatchedRunBestEffort(github, repoId, wfBasename, defaultBranch, dispatchedAtMs);
        if (found) {
          runId = found.runId;
          htmlUrl = htmlUrl ?? found.htmlUrl;
        }
      }

      const doneMs = this.now();
      const doneIso = new Date(doneMs).toISOString();
      this.store.run(
        `UPDATE actions_schedule_guard_dispatches
         SET state='dispatched', reason='delayed_schedule_fallback', dispatch_run_id=?, dispatch_html_url=?,
             dispatched_at_ms=?, dispatched_at=?, updated_at=?
         WHERE id=?`,
        runId,
        htmlUrl,
        dispatchedAtMs,
        nowIso,
        doneIso,
        dispatchId,
      );
      if (botDispatchId && this.store.hasTable('bot_workflow_dispatches')) {
        this.store.run(
          "UPDATE bot_workflow_dispatches SET state='sent', run_id=?, html_url=?, updated_at=? WHERE id=?",
          runId,
          htmlUrl,
          doneIso,
          botDispatchId,
        );
      }
      this.store.audit(
        'system:actions_schedule_guard',
        'actions_schedule_guard.dispatched',
        `${wfPath}@${defaultBranch} cycle=${due.cycleKey}${runId ? ` #${runId}` : ''}`,
        repoId,
      );
      pruneScheduleGuardHistory(this.store, repoId, doneMs);
    } catch (error) {
      const errIso = new Date(this.now()).toISOString();
      if (error instanceof TaskError && error.code === 'github_rate_limited') {
        // Request was not sent when blocked by rate limiter; clear inflight so retry runs after backoff.
        this.store.run('DELETE FROM actions_schedule_guard_dispatches WHERE id=? AND state=?', dispatchId, 'inflight');
        if (botDispatchId && this.store.hasTable('bot_workflow_dispatches')) {
          this.store.run('DELETE FROM bot_workflow_dispatches WHERE id=? AND state=?', botDispatchId, 'inflight');
        }
        throw error;
      }
      const isUnknown = error instanceof TaskError && error.code === 'github_response_unknown';
      const code = error instanceof TaskError ? error.code : 'dispatch_failed';
      this.store.run(
        'UPDATE actions_schedule_guard_dispatches SET state=?, reason=?, updated_at=? WHERE id=?',
        isUnknown ? 'unknown' : 'failed',
        code,
        errIso,
        dispatchId,
      );
      if (botDispatchId && this.store.hasTable('bot_workflow_dispatches')) {
        this.store.run(
          'UPDATE bot_workflow_dispatches SET state=?, updated_at=? WHERE id=?',
          isUnknown ? 'unknown' : 'failed',
          errIso,
          botDispatchId,
        );
      }
      if (code === 'github_http_422' || code === 'github_permission_404') {
        requestScheduleGuardScan(this.store, repoId, this.now(), false);
      }
    }
  }

  private async lookupDispatchedRunBestEffort(
    github: GitHub,
    repoId: string,
    workflowBasename: string,
    defaultBranch: string,
    dispatchedAtMs: number,
  ): Promise<{ runId: number; htmlUrl: string | null } | null> {
    const claimedIds = new Set(
      this.store.all(
        'SELECT dispatch_run_id FROM actions_schedule_guard_dispatches WHERE repository_id=? AND dispatch_run_id IS NOT NULL',
        repoId,
      ).map(r => Number(r.dispatch_run_id)),
    );
    if (this.store.hasTable('bot_workflow_dispatches')) {
      for (const row of this.store.all(
        'SELECT run_id FROM bot_workflow_dispatches WHERE repository_id=? AND run_id IS NOT NULL',
        repoId,
      )) {
        claimedIds.add(Number(row.run_id));
      }
    }
    const attempts = this.dispatchLookupDelayMs > 0 ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0 && this.dispatchLookupDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, this.dispatchLookupDelayMs));
      }
      let listing: any;
      try {
        listing = await github.request(
          'GET',
          github.path(`/actions/workflows/${encodeURIComponent(workflowBasename)}/runs?event=workflow_dispatch&branch=${encodeURIComponent(defaultBranch)}&per_page=10`),
          undefined,
          true,
        );
      } catch {
        return null;
      }
      const runs = Array.isArray(listing?.workflow_runs) ? listing.workflow_runs : [];
      const matching = runs
        .filter((r: any) => {
          const id = Number(r?.id);
          if (!Number.isSafeInteger(id) || id < 1 || claimedIds.has(id)) return false;
          if (String(r?.head_branch || '') !== defaultBranch) return false;
          const createdMs = typeof r?.created_at === 'string' ? Date.parse(r.created_at) : NaN;
          if (!Number.isFinite(createdMs) || createdMs < dispatchedAtMs - 15_000 || createdMs > dispatchedAtMs + 10 * 60_000) {
            return false;
          }
          if (github.actorId && r?.triggering_actor?.id != null && String(r.triggering_actor.id) !== String(github.actorId)) {
            return false;
          }
          return true;
        })
        .sort((a: any, b: any) => Date.parse(String(b?.created_at || 0)) - Date.parse(String(a?.created_at || 0)));
      if (matching.length > 0) {
        const top = matching[0];
        return {
          runId: Number(top.id),
          htmlUrl: typeof top.html_url === 'string' && /^https:\/\//.test(top.html_url) ? top.html_url : null,
        };
      }
    }
    return null;
  }

  /**
   * Low-frequency fallback discovery of late duplicate `schedule` runs for active fallback cycles
   * (covers installations where `workflow_run` webhook delivery was dropped or not subscribed).
   */
  private async discoverMissedLateScheduleRuns(
    github: GitHub,
    repo: Row,
    settings: ActionsScheduleGuardSettings,
    state: ActionsScheduleGuardStateRow,
  ): Promise<void> {
    const repoId = String(repo.id);
    if (!this.canWriteActions(state)) return;
    const nowMs = this.now();
    const cutoff = nowMs - this.lateCheckIntervalMs;
    const minDispatched = nowMs - 6 * 3600_000;
    const activeDispatches = this.store.all(
      `SELECT * FROM actions_schedule_guard_dispatches
       WHERE repository_id=?
         AND state='dispatched'
         AND next_cycle_at_ms > ?
         AND dispatched_at_ms >= ?
         AND last_late_check_at_ms <= ?
       ORDER BY dispatched_at_ms DESC
       LIMIT 10`,
      repoId,
      nowMs,
      minDispatched,
      cutoff,
    );
    const excluded = new Set(settings.excluded_workflows.map(w => w.toLowerCase()));
    const nowIso = new Date(nowMs).toISOString();

    for (const d of activeDispatches) {
      if (this.closing) break;
      const wfPath = String(d.workflow_path);
      this.store.run(
        'UPDATE actions_schedule_guard_dispatches SET last_late_check_at_ms=?, updated_at=? WHERE id=?',
        nowMs,
        nowIso,
        d.id,
      );
      if (excluded.has(wfPath.toLowerCase())) continue;
      const wfMeta = this.store.get(
        'SELECT event_branch_mismatch_jobs_json FROM actions_schedule_guard_workflows WHERE repository_id=? AND lower(workflow_path)=lower(?)',
        repoId,
        wfPath,
      );
      if (wfMeta && parseEventBranchMismatchJobsJson(wfMeta.event_branch_mismatch_jobs_json).length > 0) continue;
      let listing: any;
      try {
        listing = await github.request(
          'GET',
          github.path(`/actions/workflows/${encodeURIComponent(String(d.workflow_basename))}/runs?event=schedule&branch=${encodeURIComponent(String(d.default_branch))}&per_page=10`),
          undefined,
          true,
        );
      } catch (error) {
        if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
        continue;
      }
      const runs = Array.isArray(listing?.workflow_runs) ? listing.workflow_runs : [];
      for (const r of runs) {
        const lateId = Number(r?.id);
        if (!Number.isSafeInteger(lateId) || lateId < 1 || lateId === Number(d.dispatch_run_id || 0)) continue;
        if (String(r?.event || '').toLowerCase() !== 'schedule') continue;
        if (String(r?.head_branch || '') !== String(d.default_branch)) continue;
        const createdMs = typeof r?.created_at === 'string' ? Date.parse(r.created_at) : NaN;
        if (!Number.isFinite(createdMs)) continue;
        if (createdMs < Number(d.cycle_at_ms) || createdMs >= Number(d.next_cycle_at_ms)) continue;
        const st = String(r?.status || '').toLowerCase();
        if (st === 'completed') continue;
        const htmlUrl = typeof r?.html_url === 'string' && /^https:\/\//.test(r.html_url) ? r.html_url : null;
        this.store.run(
          `INSERT OR IGNORE INTO actions_schedule_guard_cancels
            (id, repository_id, dispatch_id, workflow_path, cycle_key, late_run_id, late_run_created_at, late_run_html_url,
             dispatch_run_id, decision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          `asgc_${randomId().slice(0, 16)}`,
          repoId,
          d.id,
          wfPath,
          d.cycle_key,
          lateId,
          new Date(createdMs).toISOString(),
          htmlUrl,
          d.dispatch_run_id ?? null,
          nowIso,
          nowIso,
        );
      }
    }
  }

  /**
   * Processes queued late-duplicate `schedule` run candidates with strict fail-closed anti-double-kill verification:
   * 1. Confirms same repo, workflow, default branch, `event === 'schedule'`, `runB.id !== runA.id`, and
   *    `runB.created_at` strictly inside LaunchPad's dispatched logical cycle `[cycleAt, nextCycleAt)`.
   * 2. Re-fetches `runA`'s live GitHub status immediately before cancelling `runB`.
   * 3. Cancels `runB` ONLY when `runA` is confirmed `queued`/`in_progress` or `completed` with `conclusion === 'success'`;
   *    preserves `runB` whenever `runA` is `cancelled`, `failure`, `timed_out`, another non-success conclusion, or unconfirmed.
   */
  private async processPendingCancels(
    github: GitHub,
    repo: Row,
    settings: ActionsScheduleGuardSettings,
    state: ActionsScheduleGuardStateRow,
  ): Promise<void> {
    const repoId = String(repo.id);
    const pending = this.store.all(
      "SELECT * FROM actions_schedule_guard_cancels WHERE repository_id=? AND decision='pending' ORDER BY created_at ASC LIMIT 20",
      repoId,
    );
    if (!pending.length) return;

    const recordDecision = (
      cancelId: string,
      decision: GuardCancelDecision,
      detail: string,
      runAInfo?: { id?: number | null; status?: string | null; conclusion?: string | null },
    ) => {
      this.store.run(
        `UPDATE actions_schedule_guard_cancels
         SET decision=?, detail=?,
             dispatch_run_id=COALESCE(?, dispatch_run_id),
             dispatch_run_status=COALESCE(?, dispatch_run_status),
             dispatch_run_conclusion=COALESCE(?, dispatch_run_conclusion),
             updated_at=?
         WHERE id=?`,
        decision,
        detail,
        runAInfo?.id ?? null,
        runAInfo?.status ?? null,
        runAInfo?.conclusion ?? null,
        new Date(this.now()).toISOString(),
        cancelId,
      );
    };

    for (const item of pending) {
      if (this.closing) break;
      const cancelId = String(item.id);
      const lateRunId = Number(item.late_run_id);
      const dispatch = this.store.get('SELECT * FROM actions_schedule_guard_dispatches WHERE id=?', item.dispatch_id);
      if (!dispatch) {
        recordDecision(cancelId, 'preserved_run_a_unconfirmed', '未找到关联的补触发周期记录，已放行迟到运行。');
        continue;
      }

      const policy = this.store.get('SELECT * FROM policies WHERE repository_id=?', repoId);
      const latestSettings = getActionsScheduleGuardSettings(this.store, repoId);
      const excluded = latestSettings.excluded_workflows.some(w => w.toLowerCase() === String(dispatch.workflow_path).toLowerCase());
      if (!policy?.enabled || !latestSettings.enabled || !latestSettings.cancel_late_duplicate || excluded) {
        recordDecision(cancelId, 'preserved_cancel_disabled', '项目停用、已排除该工作流或已关闭迟到重复自动取消开关，已放行该运行。');
        continue;
      }
      const wfCancelMeta = this.store.get(
        'SELECT event_branch_mismatch_jobs_json FROM actions_schedule_guard_workflows WHERE repository_id=? AND lower(workflow_path)=lower(?)',
        repoId,
        dispatch.workflow_path,
      );
      if (wfCancelMeta && parseEventBranchMismatchJobsJson(wfCancelMeta.event_branch_mismatch_jobs_json).length > 0) {
        recordDecision(cancelId, 'preserved_cancel_disabled', '该工作流 schedule 与无参 workflow_dispatch 事件分支不一致，已放行原生 schedule 运行。');
        continue;
      }
      if (!covers(projectCeiling(this.store, repoId, policy), ACTIONS_SCHEDULE_GUARD_REQUIRED_CEILING) || !this.canWriteActions(state)) {
        recordDecision(cancelId, 'preserved_permission_missing', '项目能力上限不足（需 issue 档位）或缺少 actions: write 权限，已放行该运行。');
        continue;
      }

      // Resolve runA ID if the initial dispatch returned 204 without workflow_run_id.
      let runAId: number | null = dispatch.dispatch_run_id != null ? Number(dispatch.dispatch_run_id) : null;
      if (runAId === null && dispatch.dispatched_at_ms != null) {
        const found = await this.lookupDispatchedRunBestEffort(
          github,
          repoId,
          String(dispatch.workflow_basename),
          String(dispatch.default_branch),
          Number(dispatch.dispatched_at_ms),
        );
        if (found) {
          runAId = found.runId;
          const nowIso = new Date(this.now()).toISOString();
          this.store.run(
            "UPDATE actions_schedule_guard_dispatches SET dispatch_run_id=?, dispatch_html_url=COALESCE(dispatch_html_url, ?), state=CASE WHEN state='unknown' THEN 'dispatched' ELSE state END, updated_at=? WHERE id=?",
            runAId,
            found.htmlUrl,
            nowIso,
            dispatch.id,
          );
          if (dispatch.bot_dispatch_id && this.store.hasTable('bot_workflow_dispatches')) {
            this.store.run(
              'UPDATE bot_workflow_dispatches SET run_id=?, html_url=COALESCE(html_url, ?), updated_at=? WHERE id=? AND run_id IS NULL',
              runAId,
              found.htmlUrl,
              nowIso,
              dispatch.bot_dispatch_id,
            );
          }
        }
      }

      if (runAId === null || !Number.isSafeInteger(runAId) || runAId < 1 || runAId === lateRunId) {
        recordDecision(
          cancelId,
          'preserved_run_a_unconfirmed',
          runAId === lateRunId
            ? '目标运行与补触发运行 ID 相同，拒绝取消。'
            : '未能确认补触发运行 runA 的 run_id，按安全原则放行迟到 schedule 运行防误杀。',
          { id: runAId },
        );
        continue;
      }

      // 1. Live-verify runB invariants first.
      let liveRunB: any;
      try {
        liveRunB = await github.request('GET', github.path('/actions/runs/' + lateRunId), undefined, true);
      } catch (error) {
        if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
        recordDecision(cancelId, 'preserved_run_a_unconfirmed', `无法核验迟到运行 #${lateRunId} 的最新状态，已放行。`, { id: runAId });
        continue;
      }
      if (
        !liveRunB
        || Number(liveRunB.id) !== lateRunId
        || (liveRunB.repository?.id != null && String(liveRunB.repository.id) !== repoId)
      ) {
        recordDecision(cancelId, 'preserved_run_a_unconfirmed', `迟到运行 #${lateRunId} 不存在或仓库身份不匹配，已放弃取消。`, { id: runAId });
        continue;
      }
      const liveBEvent = String(liveRunB.event || '').toLowerCase();
      const liveBBranch = String(liveRunB.head_branch || '');
      const liveBCreatedMs = typeof liveRunB.created_at === 'string' ? Date.parse(liveRunB.created_at) : NaN;
      const liveBStatus = String(liveRunB.status || '').toLowerCase();

      if (
        liveBEvent !== 'schedule'
        || liveBBranch !== String(dispatch.default_branch)
        || !Number.isFinite(liveBCreatedMs)
        || liveBCreatedMs < Number(dispatch.cycle_at_ms)
        || liveBCreatedMs >= Number(dispatch.next_cycle_at_ms)
      ) {
        recordDecision(
          cancelId,
          'preserved_run_a_unconfirmed',
          `实时核验发现运行 #${lateRunId}（event=${liveBEvent || 'unknown'}, branch=${liveBBranch || 'unknown'}）不完全归属已补触发周期 ${dispatch.cycle_key}，已放行。`,
          { id: runAId },
        );
        continue;
      }
      if (liveBStatus === 'completed') {
        recordDecision(cancelId, 'already_completed', `迟到运行 #${lateRunId} 已结束（conclusion=${liveRunB.conclusion || 'unknown'}），无需取消。`, { id: runAId });
        continue;
      }

      // If the workflow has cancel-in-progress: true/expression and runB just appeared, wait briefly before
      // reading runA so GitHub's concurrency engine finishes preempting runA if it was going to cancel it.
      const wfRow = this.store.get(
        'SELECT cancel_in_progress FROM actions_schedule_guard_workflows WHERE repository_id=? AND lower(workflow_path)=lower(?)',
        repoId,
        dispatch.workflow_path,
      );
      if (
        this.cancelSettleMs > 0
        && wfRow
        && (wfRow.cancel_in_progress === 'true' || wfRow.cancel_in_progress === 'expression')
      ) {
        const ageMs = this.now() - liveBCreatedMs;
        if (ageMs >= 0 && ageMs < this.cancelSettleMs) {
          await new Promise(resolve => setTimeout(resolve, this.cancelSettleMs - ageMs));
        }
      }

      // 2. MANDATORY LIVE RE-CHECK OF runA immediately before calling cancel on runB.
      let liveRunA: any;
      try {
        liveRunA = await github.request('GET', github.path('/actions/runs/' + runAId), undefined, true);
      } catch (error) {
        if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
        recordDecision(
          cancelId,
          'preserved_run_a_unconfirmed',
          `无法实时回查补触发运行 #${runAId} 的 GitHub 状态，按防双杀原则放行迟到运行 #${lateRunId}。`,
          { id: runAId },
        );
        continue;
      }
      if (
        !liveRunA
        || Number(liveRunA.id) !== runAId
        || (liveRunA.repository?.id != null && String(liveRunA.repository.id) !== repoId)
      ) {
        recordDecision(
          cancelId,
          'preserved_run_a_unconfirmed',
          `补触发运行 #${runAId} 在 GitHub 不可查或仓库不匹配，按防双杀原则放行迟到运行 #${lateRunId}。`,
          { id: runAId },
        );
        continue;
      }

      const statusA = String(liveRunA.status || '').toLowerCase();
      const conclusionA = liveRunA.conclusion ? String(liveRunA.conclusion).toLowerCase() : null;
      const runASafeToReplaceLate = statusA === 'queued'
        || statusA === 'in_progress'
        || (statusA === 'completed' && conclusionA === 'success');

      if (!runASafeToReplaceLate) {
        let decision: GuardCancelDecision;
        let detail: string;
        if (conclusionA === 'cancelled') {
          decision = 'preserved_run_a_cancelled';
          detail = `实时核验发现补触发运行 #${runAId} 已被取消（可能由仓库 cancel-in-progress: true 抢占导致），已放行迟到 schedule 运行 #${lateRunId} 作为兜底，防止双杀导致零执行。`;
        } else if (conclusionA && ['failure', 'timed_out', 'startup_failure', 'action_required', 'stale'].includes(conclusionA)) {
          decision = 'preserved_run_a_failed';
          detail = `实时核验发现补触发运行 #${runAId} 状态为 ${statusA}/${conclusionA}（未成功），已放行迟到 schedule 运行 #${lateRunId} 作为兜底。`;
        } else {
          decision = 'preserved_run_a_unconfirmed';
          detail = `实时核验发现补触发运行 #${runAId} 状态为 ${statusA || 'unknown'}${conclusionA ? `/${conclusionA}` : ''}，不符合安全取消条件，已放行迟到 schedule 运行 #${lateRunId}。`;
        }
        recordDecision(cancelId, decision, detail, { id: runAId, status: statusA || null, conclusion: conclusionA });
        this.store.audit(
          'system:actions_schedule_guard',
          'actions_schedule_guard.late_preserved',
          `${dispatch.workflow_path} late=#${lateRunId} runA=#${runAId}(${statusA || 'unknown'}${conclusionA ? '/' + conclusionA : ''}) decision=${decision}`,
          repoId,
        );
        continue;
      }

      // 3. All safety invariants verified live: cancel runB with least-privilege actions: write token.
      try {
        await github.withPermissions({ actions: 'write' }, writeToken =>
          github.request('POST', github.path(`/actions/runs/${lateRunId}/cancel`), undefined, false, writeToken),
        );
        recordDecision(
          cancelId,
          'cancelled',
          `已实时确认补触发运行 #${runAId} 为 ${statusA}${conclusionA ? `/${conclusionA}` : ''}，安全取消同周期迟到 schedule 运行 #${lateRunId}。`,
          { id: runAId, status: statusA, conclusion: conclusionA },
        );
        this.store.audit(
          'system:actions_schedule_guard',
          'actions_schedule_guard.late_cancelled',
          `${dispatch.workflow_path} late=#${lateRunId} kept=#${runAId}(${statusA}${conclusionA ? '/' + conclusionA : ''})`,
          repoId,
        );
      } catch (error) {
        if (error instanceof TaskError && error.code === 'github_rate_limited') throw error;
        if (error instanceof TaskError && error.code === 'github_http_409') {
          recordDecision(
            cancelId,
            'already_completed',
            `取消迟到运行 #${lateRunId} 时 GitHub 返回 409（运行可能已结束或已取消）。`,
            { id: runAId, status: statusA, conclusion: conclusionA },
          );
          continue;
        }
        const code = error instanceof TaskError ? error.code : 'cancel_failed';
        recordDecision(
          cancelId,
          'cancel_failed',
          `尝试取消迟到运行 #${lateRunId} 失败（${code}），迟到运行未被确认取消。`,
          { id: runAId, status: statusA, conclusion: conclusionA },
        );
      }
    }
    pruneScheduleGuardHistory(this.store, repoId, this.now());
  }
}
