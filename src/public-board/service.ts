import { configuredRedactor, configuredRedactorFingerprint, publicContent, publicText, registeredRedactor } from '../core/redaction.js';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { dirname, extname, join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Store, Row } from '../storage/database.js';
import type { Manager } from '../projects/service.js';
import type { GitCache } from '../agent/git-cache.js';
import { GitHub, revokeInstallationToken } from '../github/client.js';
import { Redactor } from '../agent/common.js';
import { fail } from '../core/security.js';
import {
  normalizeStoredBoardConfig,
  readProjectBoardSettings,
  type ProjectBoardConfig,
} from './config.js';
import {
  configurePublicBoard,
  independentBoardOrigin,
  parseBoardScopes,
  publishedRepositories,
  queueBoard,
  resolveBoardCooldownMs,
  resolveBoardNow,
  resolveBoardReconcileMs,
  type BoardScope,
} from './state.js';
import {
  RETIRED_PREV_PATHS,
  runFinalizeBoardStagingWorker,
  type FinalizeBoardStagingInput,
  type FinalizeBoardStagingResult,
  type SeedExtensionCacheEntry,
} from './redaction-worker.js';
import {
  ACTIVE_WEB_CONTENT_EXTENSIONS,
  ALLOWED_APP_OUTPUT_EXTENSIONS,
  scanPublicBoardBuffer,
} from './security-scan.js';
import {
  buildManifestExtensions,
  getBoardExtensionRow,
  listBoardExtensions,
  type BoardExtensionRunView,
  type BoardManifestExtensionEntry,
} from './extensions.js';
import {
  copyDirectoryTree,
  replaceDirectoryFromStage,
  runBoardExtension,
  type PublishExtensionOutputsInput,
  type RunBoardExtensionRequest,
} from './extension-runner.js';
import { claimDueExtensionTriggers } from './extension-triggers.js';
import { removeProjectBoardScripts } from './scripts.js';

const run = promisify(execFile);
// checks: what a scheduled run reports in its check runs (#938); dropped where the installation does not grant it.
const readPermissions = { contents: 'read', issues: 'read', pull_requests: 'read', actions: 'read', checks: 'read', metadata: 'read' };
const MAX_EXTENSION_CONCURRENCY_PER_REPO = 2;

export interface CollectorBoardConfig extends ProjectBoardConfig {
  revision: number;
  internal_contributors_explicit?: boolean;
}
export interface Collection {
  repository: Row;
  token: string;
  apiUrl: string;
  directory: string;
  stateDirectory: string;
  allowPrivate: boolean;
  prevDirectory?: string;
  dirtyScopes?: readonly BoardScope[];
  reconcileMs?: number;
  boardConfig?: CollectorBoardConfig;
}
export interface ServeBoardOptions {
  independentHost?: boolean;
}
export interface PublicBoardsOptions {
  cooldownMs?: number;
  reconcileMs?: number;
  now?: () => number;
  manager?: Manager;
  gitCache?: GitCache;
  maxExtensionConcurrencyPerRepo?: number;
  finalizer?: (input: FinalizeBoardStagingInput) => Promise<FinalizeBoardStagingResult>;
  onFinalized?: (info: { repositoryId: string; fullName: string; fullRedaction: boolean; result: FinalizeBoardStagingResult }) => void;
}
export async function collectBoard(input: Collection): Promise<void> {
  // Only the source read token enters the subprocess. App keys and the host's credentials stay in the control plane.
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    PYTHONDONTWRITEBYTECODE: '1',
    GITHUB_TOKEN: input.token,
    BOT_GITHUB_API_URL: input.apiUrl,
    GSB_ALLOW_PRIVATE: input.allowPrivate ? '1' : '0',
    GSB_DATA_DIR: join(input.stateDirectory, '.data'),
    GSB_CACHE_DIR: join(input.stateDirectory, '.cache'),
  };
  if (input.prevDirectory) env.BOT_PUBLIC_BOARD_PREV_DIR = input.prevDirectory;
  if (input.dirtyScopes?.length) env.BOT_PUBLIC_BOARD_DIRTY_SCOPES = input.dirtyScopes.join(',');
  env.BOT_PUBLIC_BOARD_RECONCILE_MS = String(input.reconcileMs ?? resolveBoardReconcileMs());
  if (input.boardConfig) {
    await mkdir(input.stateDirectory, { recursive: true });
    const configPath = join(input.stateDirectory, '.board-config.json');
    const tmpPath = `${configPath}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
    await writeFile(tmpPath, JSON.stringify(input.boardConfig), 'utf8');
    await rename(tmpPath, configPath);
    env.BOT_PUBLIC_BOARD_CONFIG_FILE = configPath;
  }
  await run(process.execPath, [resolve('public-board/collect.mjs'), String(input.repository.full_name), input.directory, input.stateDirectory],
    { env, timeout: 12 * 60_000, maxBuffer: 1024 * 1024 });
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function regularFileExists(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

function boardRedactorForRepo(store: Store, repositoryId: string, base = new Redactor()): Redactor {
  registeredRedactor(store, base);
  for (const value of configuredRedactor(store, repositoryId).values) base.addExact(value);
  return base;
}

async function listSubdirNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter(e => e.isDirectory()).map(e => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeAtomicJson(target: string, value: unknown): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`;
  await writeFile(tmp, JSON.stringify(value), 'utf8');
  await rename(tmp, target);
}

function computeEtag(body: Buffer): string {
  return `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
}

function etagMatches(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const header = Array.isArray(ifNoneMatch) ? ifNoneMatch.join(',') : ifNoneMatch;
  for (const rawPart of header.split(',')) {
    const token = rawPart.trim();
    if (!token) continue;
    if (token === '*') return true;
    const normalized = token.startsWith('W/') ? token.slice(2).trim() : token;
    if (normalized === etag) return true;
  }
  return false;
}

function cacheControlForAsset(ext: string, status: number): string {
  if (status !== 200) return 'no-store';
  if (ext === '.html' || ext === '.htm' || ext === '.json') return 'no-cache';
  return 'public, max-age=300';
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const APP_REDACT_TEXT_EXTS = new Set([
  '.txt', '.log', '.csv', '.tsv', '.md', '.html', '.htm', '.js', '.mjs', '.css', '.svg', '.xml', '.webmanifest',
]);
const DATA_REDACT_TEXT_EXTS = new Set(['.txt', '.log', '.csv', '.tsv', '.md']);

/** A durable, coalescing queue: collection never holds up GitHub's delivery response. */
export class PublicBoards {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private readonly repoLocks = new Map<string, Promise<unknown>>();
  private readonly activePublishExtensions = new Set<string>();
  private readonly activeExtCountByRepo = new Map<string, number>();
  private readonly workingByRepo = new Map<string, Set<Promise<unknown>>>();
  private readonly allActiveExtensions = new Set<Promise<unknown>>();
  private closed = false;

  constructor(
    readonly store: Store,
    readonly directory: string,
    readonly apiUrl = 'https://api.github.com',
    readonly collector = collectBoard,
    readonly options: PublicBoardsOptions = {},
  ) {
    if (options.cooldownMs !== undefined || options.reconcileMs !== undefined || options.now !== undefined) {
      configurePublicBoard(store, { cooldownMs: options.cooldownMs, reconcileMs: options.reconcileMs, now: options.now });
    }
  }
  start(): void {
    this.closed = false;
    this.recoverInterruptedExtensionRuns();
    this.seed();
    this.timer = setInterval(() => {
      this.seed();
      void this.drain().catch(() => {});
      void this.drainExtensions().catch(() => {});
    }, 1000);
    this.timer.unref();
    void this.drain().catch(() => {});
    void this.drainExtensions().catch(() => {});
  }
  seed(): void {
    if (!independentBoardOrigin(this.store)) return;
    for (const repo of publishedRepositories(this.store)) {
      if (repo.generation == null) queueBoard(this.store, repo.account_id, repo.repository_id, { immediate: true, scopes: ['all'] });
    }
  }
  drain(): Promise<void> {
    return this.running ||= this.work().finally(() => { this.running = undefined; });
  }
  /** Claims due Webhook/Cron extension triggers and starts them concurrently up to per-repo limits. */
  async drainExtensions(): Promise<void> {
    if (this.closed || !this.options.manager || !independentBoardOrigin(this.store)) return;
    const claimed = claimDueExtensionTriggers(this.store, this.now(), {
      activeExtensionIds: this.activePublishExtensions,
      activeCountsByRepo: this.activeExtCountByRepo,
      maxPerRepo: this.options.maxExtensionConcurrencyPerRepo ?? MAX_EXTENSION_CONCURRENCY_PER_REPO,
    });
    for (const item of claimed) {
      void this.runExtension({
        repositoryId: item.extension.repository_id,
        slug: item.extension.slug,
        mode: 'publish',
        triggerKind: item.triggerKind,
        triggerRef: item.triggerRef,
        triggerContext: item.triggerContext,
      }).catch(() => {});
    }
  }
  /** Runs one custom static-site tab build (`dry_run` or `publish`) deterministically on the repository's project computer. */
  async runExtension(req: RunBoardExtensionRequest): Promise<BoardExtensionRunView> {
    const extRow = getBoardExtensionRow(this.store, req.repositoryId, req.slug);
    if (!extRow) return fail(404, 'board_extension_not_found');
    const extId = String(extRow.id);
    if (req.mode === 'publish' && this.activePublishExtensions.has(extId)) {
      return fail(409, 'board_extension_run_in_progress');
    }
    if (req.mode === 'publish') this.activePublishExtensions.add(extId);
    this.activeExtCountByRepo.set(req.repositoryId, (this.activeExtCountByRepo.get(req.repositoryId) ?? 0) + 1);

    const runPromise = runBoardExtension(
      {
        store: this.store,
        boardDirectory: this.directory,
        manager: this.options.manager,
        apiUrl: this.apiUrl,
        gitCache: this.options.gitCache,
        now: () => this.now(),
        publishOutputs: input => this.publishExtensionOutputs(input),
      },
      req,
    );

    const repoSet = this.workingByRepo.get(req.repositoryId) ?? new Set<Promise<unknown>>();
    this.workingByRepo.set(req.repositoryId, repoSet);
    repoSet.add(runPromise);
    this.allActiveExtensions.add(runPromise);

    try {
      return await runPromise;
    } finally {
      if (req.mode === 'publish') this.activePublishExtensions.delete(extId);
      const nextCount = Math.max(0, (this.activeExtCountByRepo.get(req.repositoryId) ?? 1) - 1);
      if (nextCount === 0) this.activeExtCountByRepo.delete(req.repositoryId);
      else this.activeExtCountByRepo.set(req.repositoryId, nextCount);
      repoSet.delete(runPromise);
      if (!repoSet.size && this.workingByRepo.get(req.repositoryId) === repoSet) {
        this.workingByRepo.delete(req.repositoryId);
      }
      this.allActiveExtensions.delete(runPromise);
    }
  }
  /** Active in-flight board extension promises for a repository (awaited by ProjectRemoval before deleting rows). */
  workingForProject(repositoryId: string): Promise<unknown>[] {
    return [...(this.workingByRepo.get(repositoryId) ?? [])];
  }
  /** Removes all on-disk board snapshots, extension state directories, and independent board scripts for a deleted repository. */
  async removeProject(repositoryId: string): Promise<void> {
    await removeProjectBoardScripts(this.directory, repositoryId);
    let entries;
    try { entries = await readdir(this.directory, { withFileTypes: true }); }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return; throw err; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'scripts') continue;
      await rm(join(this.directory, entry.name, repositoryId), { recursive: true, force: true }).catch(() => {});
    }
  }
  /**
   * Re-synchronizes `board/data/manifest.json` (and optionally purges a deleted tab's files and private state)
   * on the active published snapshot without waiting for a full GitHub re-collection.
   */
  async syncManifestAndPruneExtension(
    repositoryId: string,
    options: { removeSlug?: string } = {},
  ): Promise<void> {
    await this.withRepoLock(repositoryId, async () => {
      const jobs = this.store.all(
        `SELECT j.account_id, j.repository_id, j.active_path, j.redaction_fingerprint,
                COALESCE(i.full_name, r.full_name) AS full_name
           FROM public_board_jobs j
           LEFT JOIN installed_repositories i ON i.account_id=j.account_id AND i.repository_id=j.repository_id
           LEFT JOIN repositories r ON r.id=j.repository_id
          WHERE j.repository_id=?`,
        repositoryId,
      );
      if (options.removeSlug) {
        const accountIds = new Set(jobs.map(j => String(j.account_id)));
        try {
          for (const entry of await readdir(this.directory, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name !== 'scripts') accountIds.add(entry.name);
          }
        } catch { /* directory may not exist yet */ }
        for (const accountId of accountIds) {
          const boardRoot = resolve(this.directory, accountId, repositoryId);
          await rm(join(boardRoot, 'state/extensions', options.removeSlug), { recursive: true, force: true }).catch(() => {});
          await rm(join(boardRoot, 'state/published-ext', options.removeSlug), { recursive: true, force: true }).catch(() => {});
          await rm(join(boardRoot, 'state/published-apps', options.removeSlug), { recursive: true, force: true }).catch(() => {});
        }
      }
      for (const job of jobs) {
        const prevDir = typeof job.active_path === 'string' && job.active_path ? job.active_path : '';
        const fullName = typeof job.full_name === 'string' && job.full_name ? job.full_name : '';
        if (!prevDir || !fullName || !(await pathExists(join(prevDir, 'board/data/snapshot.json')))) continue;
        const accountId = String(job.account_id);
        const root = resolve(this.directory, accountId, repositoryId);
        await mkdir(root, { recursive: true });
        let staging: string | undefined = await mkdtemp(join(root, 'snapshot-'));
        try {
          const redactor = boardRedactorForRepo(this.store, repositoryId);
          const removedSet = options.removeSlug ? new Set([options.removeSlug]) : new Set<string>();
          const seedCaches = await this.collectSeedCaches(repositoryId, prevDir, root, removedSet);
          const skipPrevPaths = await this.computeSkipPrevPaths(
            repositoryId,
            prevDir,
            options.removeSlug ? [options.removeSlug] : [],
          );
          const publishedSlugs = await this.detectPublishedSlugs(repositoryId, prevDir, root, removedSet);
          await this.writeMergedManifest(staging, repositoryId, fullName, prevDir, publishedSlugs);
          const finalize = this.options.finalizer ?? runFinalizeBoardStagingWorker;
          await finalize({
            stagingDir: staging,
            prevDir,
            redactorValues: [...redactor.values],
            fullRedaction: false,
            skipPrevPaths,
            failClosedPrefixes: ['board/apps/'],
            seedCaches,
            stateRoot: join(root, 'state'),
          });
          this.store.run(
            'UPDATE public_board_jobs SET active_path=? WHERE account_id=? AND repository_id=?',
            staging,
            accountId,
            repositoryId,
          );
          staging = undefined;
          setTimeout(() => { void rm(prevDir, { recursive: true, force: true }).catch(() => {}); }, 60_000).unref();
        } finally {
          if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
        }
      }
    });
  }

  private recoverInterruptedExtensionRuns(): void {
    if (!this.store.hasTable('public_board_extension_runs')) return;
    const nowMs = this.now();
    this.store.run(
      `UPDATE public_board_extension_runs
          SET status='failed',
              finished_at=?,
              duration_ms=CASE WHEN started_at IS NOT NULL THEN MAX(0, ? - started_at) ELSE 0 END,
              error_code='interrupted_by_restart',
              error_message='Build run was interrupted by a control-plane restart.'
        WHERE status IN ('queued','running')`,
      nowMs,
      nowMs,
    );
  }
  private now(): number {
    return resolveBoardNow(this.store, this.options.now?.());
  }
  private cooldownMs(): number {
    return resolveBoardCooldownMs(this.store, this.options.cooldownMs);
  }
  private reconcileMs(): number {
    return resolveBoardReconcileMs(this.store, this.options.reconcileMs);
  }
  private withRepoLock<T>(repositoryId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(repositoryId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => {}, () => {});
    this.repoLocks.set(repositoryId, tail);
    void tail.then(() => { if (this.repoLocks.get(repositoryId) === tail) this.repoLocks.delete(repositoryId); });
    return next;
  }
  private async computeSkipPrevPaths(
    repositoryId: string,
    prevDir: string | undefined,
    extraRemoveSlugs: readonly string[] = [],
  ): Promise<string[]> {
    const skip = new Set<string>(RETIRED_PREV_PATHS);
    const hasIndependentOrigin = Boolean(independentBoardOrigin(this.store));
    const activeBySlug = new Map(listBoardExtensions(this.store, repositoryId).map(ext => [ext.slug, ext]));
    for (const slug of extraRemoveSlugs) {
      skip.add(`board/apps/${slug}`);
    }
    if (prevDir) {
      for (const slug of await listSubdirNames(join(prevDir, 'board/apps'))) {
        const ext = activeBySlug.get(slug);
        if (!ext || !ext.enabled || !hasIndependentOrigin) {
          skip.add(`board/apps/${slug}`);
        }
      }
    }
    return [...skip];
  }
  private async collectSeedCaches(
    repositoryId: string,
    prevDir: string | undefined,
    boardRoot: string,
    excludedSlugs: ReadonlySet<string> = new Set(),
  ): Promise<SeedExtensionCacheEntry[]> {
    const seeds: SeedExtensionCacheEntry[] = [];
    if (!independentBoardOrigin(this.store)) return seeds;
    for (const ext of listBoardExtensions(this.store, repositoryId)) {
      if (!ext.enabled || excludedSlugs.has(ext.slug)) continue;
      const prevHasApp = prevDir ? await pathExists(join(prevDir, 'board/apps', ext.slug)) : false;
      const appDir = join(boardRoot, 'state/published-apps', ext.slug);
      const appCacheDir = !prevHasApp && (await pathExists(appDir)) ? appDir : undefined;
      if (appCacheDir) {
        seeds.push({ slug: ext.slug, appCacheDir });
      }
    }
    return seeds;
  }
  private async detectPublishedSlugs(
    repositoryId: string,
    prevDir: string | undefined,
    boardRoot: string,
    excludedSlugs: ReadonlySet<string> = new Set(),
    addedSlug?: string,
  ): Promise<Set<string>> {
    const published = new Set<string>();
    if (!independentBoardOrigin(this.store)) return published;
    for (const ext of listBoardExtensions(this.store, repositoryId)) {
      if (!ext.enabled || excludedSlugs.has(ext.slug)) continue;
      if (ext.slug === addedSlug) {
        published.add(ext.slug);
        continue;
      }
      const inPrev = prevDir
        ? await regularFileExists(join(prevDir, 'board/apps', ext.slug, 'index.html'))
        : false;
      if (inPrev) {
        published.add(ext.slug);
        continue;
      }
      const inStagedState = await regularFileExists(join(boardRoot, 'state/published-apps', ext.slug, 'index.html'));
      if (inStagedState) published.add(ext.slug);
    }
    return published;
  }
  private async writeMergedManifest(
    stagingDir: string,
    repositoryId: string,
    fullName: string,
    snapshotSourceDir: string | undefined,
    publishedSlugs: ReadonlySet<string>,
    overrideExt?: { slug: string; lastCollectedAt: number; lastStatus: string; lastError: string | null },
  ): Promise<void> {
    let generatedAt: string | null = null;
    for (const dir of [stagingDir, snapshotSourceDir]) {
      if (!dir) continue;
      try {
        const snap = JSON.parse(await readFile(join(dir, 'board/data/snapshot.json'), 'utf8'));
        if (typeof snap?.generated_at === 'string') {
          generatedAt = snap.generated_at;
          break;
        }
      } catch { /* try next candidate */ }
    }
    const settings = readProjectBoardSettings(this.store, repositoryId, fullName);
    const extensions: BoardManifestExtensionEntry[] = buildManifestExtensions(this.store, repositoryId, publishedSlugs)
      .map(entry =>
        overrideExt && entry.slug === overrideExt.slug
          ? {
              ...entry,
              published: true,
              last_collected_at: overrideExt.lastCollectedAt,
              last_status: overrideExt.lastStatus,
              last_error: overrideExt.lastError,
            }
          : entry,
      );
    const manifest = {
      schema: 'launchpad.board-manifest/v1',
      repository: fullName,
      title_label: settings.config.title_label,
      revision: settings.revision,
      generated_at: generatedAt,
      independent_origin: Boolean(independentBoardOrigin(this.store)),
      builtin_tabs: settings.config.builtin_tabs,
      extensions,
    };
    await writeAtomicJson(join(stagingDir, 'board/data/manifest.json'), manifest);
  }
  private async publishExtensionOutputs(input: PublishExtensionOutputsInput): Promise<void> {
    await this.withRepoLock(input.repositoryId, async () => {
      // Re-verify inside the repository lock that the tab is still enabled at the expected revision,
      // independent board origin is configured, and the repository board is still published.
      const freshExt = this.store.get(
        'SELECT id, slug, enabled, revision FROM public_board_extensions WHERE id=?',
        input.extensionId,
      );
      const stillPublished = Boolean(independentBoardOrigin(this.store)) && publishedRepositories(this.store).some(
        row => String(row.account_id) === input.accountId && String(row.repository_id) === input.repositoryId,
      );
      if (
        !freshExt
        || String(freshExt.slug) !== input.slug
        || Number(freshExt.enabled) !== 1
        || Number(freshExt.revision) !== input.expectedRevision
        || !stillPublished
        || !independentBoardOrigin(this.store)
      ) {
        throw Object.assign(
          new Error('Tab was deleted, disabled, updated, independent origin cleared, or repository board was unpublished before publish commit.'),
          { runnerCode: 'board_extension_publish_aborted' },
        );
      }

      const boardRoot = resolve(this.directory, input.accountId, input.repositoryId);
      const job = this.store.get(
        'SELECT active_path FROM public_board_jobs WHERE account_id=? AND repository_id=?',
        input.accountId,
        input.repositoryId,
      );
      const prevDir = typeof job?.active_path === 'string' && job.active_path ? job.active_path : undefined;

      // If an active built-in snapshot exists, stage + off-main-thread fail-closed finalize + atomic swap BEFORE committing private state.
      if (prevDir && (await pathExists(join(prevDir, 'board/data/snapshot.json')))) {
        await mkdir(boardRoot, { recursive: true });
        let staging: string | undefined = await mkdtemp(join(boardRoot, 'snapshot-'));
        try {
          await copyDirectoryTree(input.appStageDir, join(staging, 'board/apps', input.slug));
          const seedRedactor = boardRedactorForRepo(this.store, input.repositoryId);
          const seedCaches = await this.collectSeedCaches(input.repositoryId, prevDir, boardRoot, new Set([input.slug]));
          const skipPrevPaths = await this.computeSkipPrevPaths(input.repositoryId, prevDir, [input.slug]);
          const publishedSlugs = await this.detectPublishedSlugs(input.repositoryId, prevDir, boardRoot, new Set(), input.slug);
          await this.writeMergedManifest(staging, input.repositoryId, input.fullName, prevDir, publishedSlugs, {
            slug: input.slug,
            lastCollectedAt: input.finishedAt,
            lastStatus: 'succeeded',
            lastError: null,
          });
          const finalize = this.options.finalizer ?? runFinalizeBoardStagingWorker;
          const finalized = await finalize({
            stagingDir: staging,
            prevDir,
            redactorValues: [...new Set([...seedRedactor.values, ...input.redactorValues])],
            fullRedaction: false,
            skipPrevPaths,
            failClosedPrefixes: ['board/apps/'],
            seedCaches,
            stateRoot: join(boardRoot, 'state'),
          });
          if (String(finalized.snapshotRepoName || '').toLowerCase() !== input.fullName.toLowerCase()) {
            throw new Error('snapshot_scope_changed');
          }
          this.store.run(
            'UPDATE public_board_jobs SET active_path=? WHERE account_id=? AND repository_id=?',
            staging,
            input.accountId,
            input.repositoryId,
          );
          staging = undefined;
          setTimeout(() => { void rm(prevDir, { recursive: true, force: true }).catch(() => {}); }, 60_000).unref();
        } finally {
          if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
        }
      }

      // Persist extension private state and published static-site cache for inheritance by future built-in snapshots.
      await replaceDirectoryFromStage(join(boardRoot, 'state/extensions', input.slug), input.stateStageDir);
      await replaceDirectoryFromStage(join(boardRoot, 'state/published-apps', input.slug), input.appStageDir);
    });
  }

  private async work(): Promise<void> {
    if (!independentBoardOrigin(this.store)) return;
    for (const repo of publishedRepositories(this.store)) {
      const job = this.store.get(`SELECT * FROM public_board_jobs WHERE account_id=? AND repository_id=?
        AND generation>collected_generation AND next_attempt<=?`, repo.account_id, repo.repository_id, this.now());
      if (!job) continue;
      const root = resolve(this.directory, repo.account_id, repo.repository_id), github = new GitHub(this.store, { ...repo, id: repo.repository_id }, new Redactor(), async () => {}, this.apiUrl);
      let staging: string | undefined;
      try {
        const meta = await github.connect(false, undefined, readPermissions, false);
        if (meta.full_name.toLowerCase() !== String(repo.full_name).toLowerCase()) throw new Error('repository_changed');
        if (typeof meta.private !== 'boolean') throw new Error('repository_visibility_unknown');
        this.store.run('UPDATE installed_repositories SET private=? WHERE repository_id=?', Number(meta.private), repo.repository_id);
        const eligible = () => Boolean(independentBoardOrigin(this.store)) && publishedRepositories(this.store).some(row => row.account_id === repo.account_id && row.repository_id === repo.repository_id);
        if (!eligible()) continue;
        await mkdir(root, { recursive: true }); staging = await mkdtemp(join(root, 'snapshot-'));
        const initialPrev = job.active_path ? String(job.active_path) : undefined;
        const dirtyScopes = parseBoardScopes(job.dirty_scopes);
        const settings = readProjectBoardSettings(this.store, String(repo.repository_id), String(repo.full_name));
        await this.collector({
          repository: repo,
          token: github.token,
          apiUrl: this.apiUrl,
          directory: staging,
          stateDirectory: join(root, 'state'),
          allowPrivate: !!meta.private,
          prevDirectory: initialPrev,
          dirtyScopes,
          reconcileMs: this.reconcileMs(),
          boardConfig: {
            ...settings.config,
            revision: settings.revision,
          },
        });
        // Serialize final merge + active_path swap with any concurrent extension publish on this repository.
        await this.withRepoLock(String(repo.repository_id), async () => {
          const freshJob = this.store.get(
            'SELECT active_path, redaction_fingerprint FROM public_board_jobs WHERE account_id=? AND repository_id=?',
            repo.account_id,
            repo.repository_id,
          );
          const prevDirectory = freshJob?.active_path ? String(freshJob.active_path) : undefined;
          const redactor = boardRedactorForRepo(this.store, String(repo.repository_id), github.redactor);
          const seedCaches = await this.collectSeedCaches(String(repo.repository_id), prevDirectory, root);
          const skipPrevPaths = await this.computeSkipPrevPaths(String(repo.repository_id), prevDirectory);
          const publishedSlugs = await this.detectPublishedSlugs(String(repo.repository_id), prevDirectory, root);
          await this.writeMergedManifest(staging!, String(repo.repository_id), String(repo.full_name), prevDirectory, publishedSlugs);

          const fingerprint = configuredRedactorFingerprint(this.store);
          const fullRedaction = !prevDirectory || freshJob?.redaction_fingerprint !== fingerprint;
          const finalize = this.options.finalizer ?? runFinalizeBoardStagingWorker;
          const finalized = await finalize({
            stagingDir: staging!,
            prevDir: prevDirectory,
            redactorValues: [...redactor.values],
            fullRedaction,
            skipPrevPaths,
            failClosedPrefixes: ['board/apps/'],
            seedCaches,
            isolateFailClosedSlugs: fullRedaction,
            stateRoot: join(root, 'state'),
          });
          this.options.onFinalized?.({ repositoryId: String(repo.repository_id), fullName: String(repo.full_name), fullRedaction, result: finalized });
          if (String(finalized.snapshotRepoName || '').toLowerCase() !== String(repo.full_name).toLowerCase()) throw new Error('snapshot_scope_changed');
          if (!eligible()) return;
          const completedAt = this.now(), cd = this.cooldownMs();
          this.store.run(
            `UPDATE public_board_jobs
                SET active_path=?,
                    collected_generation=?,
                    attempts=0,
                    last_error=NULL,
                    last_collected_at=?,
                    redaction_fingerprint=?,
                    next_attempt=CASE WHEN generation>? THEN ? ELSE 0 END,
                    dirty_scopes=CASE WHEN generation>? THEN dirty_scopes ELSE '' END
              WHERE account_id=? AND repository_id=?`,
            staging!,
            job.generation,
            completedAt,
            fingerprint,
            job.generation,
            cd > 0 ? completedAt + cd : 0,
            job.generation,
            repo.account_id,
            repo.repository_id,
          );
          staging = undefined;
          if (prevDirectory) setTimeout(() => { void rm(prevDirectory, { recursive: true, force: true }).catch(() => {}); }, 60_000).unref();
        });
      } catch {
        const attempts = Number(job.attempts) + 1;
        this.store.run(`UPDATE public_board_jobs SET attempts=?,next_attempt=?,last_error='collection_failed' WHERE account_id=? AND repository_id=?`,
          attempts, this.now() + Math.min(15 * 60_000, 1000 * 2 ** Math.min(attempts, 10)), repo.account_id, repo.repository_id);
      } finally {
        if (staging) await rm(staging, { recursive: true, force: true });
        if (github.token && this.store.get('SELECT type FROM accounts WHERE id=?', repo.account_id)?.type === 'github_app') await revokeInstallationToken(this.apiUrl, github.token).catch(() => false);
      }
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.allSettled([this.running, ...this.allActiveExtensions]);
  }
  async serve(req: IncomingMessage, res: ServerResponse, url: URL, serveOptions: ServeBoardOptions = {}): Promise<boolean> {
    const path = url.pathname;
    if (!/^\/(dashboard|boards)(\/|$)/.test(path)) return false;
    if (!['GET', 'HEAD'].includes(req.method || '')) return fail(404, 'not_found');
    if (!serveOptions.independentHost || !independentBoardOrigin(this.store)) return fail(404, 'not_found');
    if (path === '/dashboard') { res.writeHead(308, { Location: '/dashboard/' }); res.end(); return true; }
    const repos = publishedRepositories(this.store), available = repos.filter(row => row.active_path);
    const json = (value: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(publicContent(value, configuredRedactor(this.store)))); return true; };
    type Loaded<T> = { ok: true; data: T } | { ok: false; reason: 'read_failed' | 'invalid_json' };
    // One repository's export is read on its own: a missing or corrupt file only marks that repository unavailable.
    const loadOptional = async <T>(repo: Row, name: string): Promise<Loaded<T>> => {
      let text: string;
      try { text = await readFile(join(repo.active_path, name), 'utf8'); } catch { return { ok: false, reason: 'read_failed' }; }
      try { return { ok: true, data: JSON.parse(text) as T }; } catch { return { ok: false, reason: 'invalid_json' }; }
    };
    const aggregate = async <T>(rows: Row[], name: string) => {
      const results = await Promise.all(rows.map(async row => ({ row, loaded: await loadOptional<T>(row, name) })));
      return {
        data: results.flatMap(item => item.loaded.ok ? [item.loaded.data] : []),
        unavailable: results.flatMap(item => item.loaded.ok ? [] : [{ repository: String(item.row.full_name), file: name, reason: item.loaded.reason }]),
      };
    };
    if (path === '/dashboard/data/index.json') {
      const summaries = await aggregate<any>(available, 'summary.json');
      return json({ generatedAt: new Date().toISOString(), repos: summaries.data, unavailable: summaries.unavailable });
    }
    if (path === '/dashboard/data/config.json') {
      const configs = (await aggregate<any>(available, 'config.json'));
      return json({ ...(configs.data[0] || { bots: [], longOpenIssueDays: 30 }), internalContributors: Object.assign({}, ...configs.data.map(c => c.internalContributors)), unavailable: configs.unavailable });
    }
    if (path === '/boards' || path === '/dashboard/boards/') { res.writeHead(308, { Location: '/boards/' }); res.end(); return true; }
    if (path === '/boards/') {
      const moduleUrl = pathToFileURL(resolve('public-board/index.mjs')).href;
      const { renderIndex } = await import(moduleUrl);
      const rows = await Promise.all(repos.map(async row => {
        let generatedAt: string | null = null;
        if (row.active_path) {
          const snapshot = await loadOptional<{ generated_at?: string }>(row, 'board/data/snapshot.json');
          if (snapshot.ok) generatedAt = snapshot.data.generated_at ?? null;
        }
        const { config } = normalizeStoredBoardConfig(row.board_config_json, String(row.full_name));
        return { repository: { name: row.full_name }, label: config.title_label || row.full_name, boardUrl: `/boards/${String(row.full_name).toLowerCase()}/`, generatedAt };
      }));
      const html = renderIndex(publicContent(rows, configuredRedactor(this.store)));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      res.end(req.method === 'HEAD' ? undefined : html);
      return true;
    }
    const community = /^\/dashboard\/data\/([^/]+\/[^/]+)\/(meta|latest|history|pulls|issues|contributors|releases)\.json$/.exec(path);
    const board = /^\/boards\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(path);
    let file = '';
    let matchedRepo: Row | undefined;
    let isExportedAsset = false;
    let isAppAsset = false;
    let isManifestAsset = false;
    let responseStatus = 200;

    if (community || board) {
      const key = (community?.[1] || board?.[1] || '').toLowerCase(), repo = repos.find(row => String(row.full_name).toLowerCase() === key);
      if (!repo) return fail(404, 'not_found');
      matchedRepo = repo;
      if (community) {
        if (!repo.active_path) return fail(503, 'board_collecting');
        file = join(repo.active_path, 'public/data', repo.full_name, community[2] + '.json');
        isExportedAsset = true;
      } else {
        if (!path.endsWith('/') && !board![2]) { res.writeHead(308, { Location: `/boards/${key}/${url.search}` }); res.end(); return true; }
        let asset: string;
        try { asset = decodeURIComponent(board![2] || 'index.html'); } catch { return fail(404, 'not_found'); }

        // Custom static-site tabs (/boards/<owner>/<repo>/apps/<slug>/*) require an independent board origin; reject on shared host.
        if (/^apps(?:\/|$)/.test(asset)) {
          if (!serveOptions.independentHost || !independentBoardOrigin(this.store)) return fail(404, 'not_found');
          if (/[\x00-\x1f\\]/.test(asset)) return fail(404, 'not_found');
          const appMatch = /^apps\/([a-z0-9][a-z0-9-]{0,31})(?:\/(.*))?$/.exec(asset);
          if (!appMatch) return fail(404, 'not_found');
          const appSlug = appMatch[1]!;
          const extRow = getBoardExtensionRow(this.store, String(repo.repository_id), appSlug);
          if (!extRow || Number(extRow.enabled) !== 1) return fail(404, 'not_found');
          if (appMatch[2] === undefined) {
            res.writeHead(308, { Location: `/boards/${key}/apps/${appSlug}/${url.search}` });
            res.end();
            return true;
          }
          if (!repo.active_path) return fail(503, 'board_collecting');

          const rawSub = appMatch[2];
          const trailingSlash = rawSub.endsWith('/');
          const cleanSub = trailingSlash ? rawSub.slice(0, -1) : rawSub;
          const segments = cleanSub ? cleanSub.split('/') : [];
          if (segments.some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) {
            return fail(404, 'not_found');
          }

          const appRoot = join(repo.active_path, 'board/apps', appSlug);
          const routingMode = String(extRow.routing_mode) === 'spa' ? 'spa' : 'static';
          let resolvedFile: string | null = null;

          if (!cleanSub || trailingSlash) {
            const indexCandidate = join(appRoot, ...segments, 'index.html');
            if (await regularFileExists(indexCandidate)) {
              resolvedFile = indexCandidate;
            }
          } else {
            const candidate = join(appRoot, ...segments);
            const info = await stat(candidate).catch(() => null);
            if (info?.isDirectory()) {
              const safeLoc = `${path}/${url.search}`;
              if (/[\r\n]/.test(safeLoc)) return fail(404, 'not_found');
              res.writeHead(308, { Location: safeLoc });
              res.end();
              return true;
            }
            if (info?.isFile()) {
              if (!ALLOWED_APP_OUTPUT_EXTENSIONS.has(extname(candidate).toLowerCase())) {
                return fail(404, 'not_found');
              }
              resolvedFile = candidate;
            }
          }

          if (!resolvedFile) {
            const lastSeg = segments.length ? segments[segments.length - 1]! : '';
            const hasFileExt = !trailingSlash && Boolean(extname(lastSeg));
            if (routingMode === 'spa' && !hasFileExt) {
              const rootIndex = join(appRoot, 'index.html');
              if (await regularFileExists(rootIndex)) {
                resolvedFile = rootIndex;
              }
            } else if (routingMode === 'static') {
              const custom404 = join(appRoot, '404.html');
              if (await regularFileExists(custom404)) {
                resolvedFile = custom404;
                responseStatus = 404;
              }
            }
          }

          if (!resolvedFile) return fail(404, 'not_found');
          file = resolvedFile;
          isExportedAsset = true;
          isAppAsset = true;
        } else if (/^[a-z0-9-]+\.(html|css|js)$/.test(asset)) {
          file = resolve('public-board/single-repo/static', asset);
        } else {
          // Only non-executable built-in exported data is reachable under data/*.
          if (
            !/^data\//.test(asset)
            || asset.startsWith('data/ext/')
            || /[\x00-\x1f\\]/.test(asset)
            || asset.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.'))
          ) return fail(404, 'not_found');
          const extLower = extname(asset).toLowerCase();
          if (ACTIVE_WEB_CONTENT_EXTENSIONS.has(extLower)) return fail(404, 'not_found');
          if (asset === 'data/manifest.json') isManifestAsset = true;
          if (!repo.active_path) return fail(503, 'board_collecting');
          file = join(repo.active_path, 'board', asset);
          isExportedAsset = true;
        }
      }
    } else if (path.startsWith('/dashboard/') && !path.startsWith('/dashboard/data/')) {
      const asset = path.slice('/dashboard/'.length) || 'index.html';
      if (!/^[a-zA-Z0-9_./-]+$/.test(asset) || asset.split('/').some(p => p === '.' || p === '..' || p.startsWith('.'))) return fail(404, 'not_found');
      file = resolve('public-board/dashboard/dist', asset);
    } else return fail(404, 'not_found');

    try {
      const bytes = await readFile(file);
      const fileExt = extname(file).toLowerCase();
      const fingerprintMatches = Boolean(
        matchedRepo?.redaction_fingerprint
        && matchedRepo.redaction_fingerprint === configuredRedactorFingerprint(this.store),
      );
      const serveRedactor = () => (
        matchedRepo
          ? boardRedactorForRepo(this.store, String(matchedRepo.repository_id))
          : configuredRedactor(this.store)
      );

      let outBuf: Buffer;
      let contentType = MIME_TYPES[fileExt] || 'application/octet-stream';

      if (isExportedAsset && fileExt === '.json') {
        contentType = 'application/json; charset=utf-8';
        if (isManifestAsset) {
          const liveIndependentOrigin = Boolean(serveOptions.independentHost && independentBoardOrigin(this.store));
          const parsed = JSON.parse(bytes.toString('utf8'));
          const safeManifest = fingerprintMatches ? parsed : publicContent(parsed, serveRedactor());
          if (safeManifest && typeof safeManifest === 'object' && !Array.isArray(safeManifest)) {
            (safeManifest as Record<string, unknown>).independent_origin = liveIndependentOrigin;
          }
          outBuf = Buffer.from(JSON.stringify(safeManifest), 'utf8');
        } else if (fingerprintMatches) {
          outBuf = bytes;
        } else {
          outBuf = Buffer.from(JSON.stringify(publicContent(JSON.parse(bytes.toString('utf8')), serveRedactor())), 'utf8');
        }
      } else {
        const redactTextExts = isAppAsset ? APP_REDACT_TEXT_EXTS : DATA_REDACT_TEXT_EXTS;
        if (isExportedAsset && !fingerprintMatches && !redactTextExts.has(fileExt)) {
          const redactor = serveRedactor();
          if (scanPublicBoardBuffer(bytes, file, [...redactor.values])) return fail(404, 'not_found');
        }
        const prevalidatedExtensionAsset = fingerprintMatches && isAppAsset;
        if (isExportedAsset && redactTextExts.has(fileExt) && !prevalidatedExtensionAsset) {
          outBuf = Buffer.from(publicText(bytes.toString('utf8'), serveRedactor()), 'utf8');
        } else {
          outBuf = bytes;
        }
      }

      const cacheControl = cacheControlForAsset(fileExt, responseStatus);
      const etag = responseStatus === 200 ? computeEtag(outBuf) : null;
      if (etag && etagMatches(req.headers['if-none-match'], etag)) {
        res.writeHead(304, {
          ETag: etag,
          'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff',
        });
        res.end();
        return true;
      }

      res.writeHead(responseStatus, {
        'Content-Type': contentType,
        ...(etag ? { ETag: etag } : {}),
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : outBuf);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(404, 'not_found');
      throw error;
    }
  }
}
