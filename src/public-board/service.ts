import { configuredRedactor, configuredRedactorFingerprint, publicContent, publicText, registeredRedactor } from '../core/redaction.js';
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
} from './redaction-worker.js';
import {
  ACTIVE_WEB_CONTENT_EXTENSIONS,
  ALLOWED_APP_OUTPUT_EXTENSIONS,
  ALLOWED_DATA_EXT_OUTPUT_EXTENSIONS,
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
  replaceDirectoryAtomically,
  runBoardExtension,
  type PublishExtensionOutputsInput,
  type RunBoardExtensionRequest,
} from './extension-runner.js';
import { claimDueExtensionTriggers } from './extension-triggers.js';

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

async function copyTreeInto(sourceDir: string, targetDir: string): Promise<boolean> {
  let entries;
  try { entries = await readdir(sourceDir, { withFileTypes: true }); }
  catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false; throw err; }
  let copied = false;
  for (const entry of entries) {
    const src = join(sourceDir, entry.name);
    const dst = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      if (await copyTreeInto(src, dst)) copied = true;
    } else if (entry.isFile()) {
      await mkdir(dirname(dst), { recursive: true });
      await writeFile(dst, await readFile(src));
      copied = true;
    }
  }
  return copied;
}

async function readTreeFilesForScan(sourceDir: string): Promise<Array<{ rel: string; bytes: Buffer }> | null> {
  if (!(await pathExists(sourceDir))) return null;
  const files: Array<{ rel: string; bytes: Buffer }> = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return; throw err; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        files.push({ rel, bytes: await readFile(full) });
      }
    }
  };
  await walk(sourceDir, '');
  return files;
}

function isCachedTreeSafe(
  files: ReadonlyArray<{ rel: string; bytes: Buffer }>,
  allowedExtensions: ReadonlySet<string>,
  redactor: Redactor,
): boolean {
  const redactorValues = [...redactor.values];
  for (const file of files) {
    const ext = extname(file.rel).toLowerCase();
    if (!allowedExtensions.has(ext)) return false;
    if (scanPublicBoardBuffer(file.bytes, file.rel, redactorValues)) return false;
    const text = file.bytes.toString('utf8');
    if (publicText(text, redactor) !== text) return false;
    if (ext === '.json') {
      try {
        const parsed = JSON.parse(text);
        if (JSON.stringify(publicContent(parsed, redactor)) !== JSON.stringify(parsed)) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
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
    for (const repo of publishedRepositories(this.store)) {
      if (repo.generation == null) queueBoard(this.store, repo.account_id, repo.repository_id, { immediate: true, scopes: ['all'] });
    }
  }
  drain(): Promise<void> {
    return this.running ||= this.work().finally(() => { this.running = undefined; });
  }
  /** Claims due Webhook/Cron extension triggers and starts them concurrently up to per-repo limits. */
  async drainExtensions(): Promise<void> {
    if (this.closed || !this.options.manager) return;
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
  /** Runs one board extension (`dry_run` or `publish`) deterministically on the repository's project computer. */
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
  /** Removes all on-disk board snapshots and extension state directories belonging to a deleted repository. */
  async removeProject(repositoryId: string): Promise<void> {
    let accounts;
    try { accounts = await readdir(this.directory, { withFileTypes: true }); }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return; throw err; }
    for (const entry of accounts) {
      if (!entry.isDirectory()) continue;
      await rm(join(this.directory, entry.name, repositoryId), { recursive: true, force: true }).catch(() => {});
    }
  }
  /**
   * Re-synchronizes `board/data/manifest.json` (and optionally purges a deleted extension's files and private state)
   * on the active published snapshot without waiting for a full GitHub re-collection.
   */
  async syncManifestAndPruneExtension(
    repositoryId: string,
    options: { removeSlug?: string; pruneAppSlug?: string } = {},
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
      if (options.removeSlug || options.pruneAppSlug) {
        const accountIds = new Set(jobs.map(j => String(j.account_id)));
        try {
          for (const entry of await readdir(this.directory, { withFileTypes: true })) {
            if (entry.isDirectory()) accountIds.add(entry.name);
          }
        } catch { /* directory may not exist yet */ }
        for (const accountId of accountIds) {
          const boardRoot = resolve(this.directory, accountId, repositoryId);
          if (options.removeSlug) {
            await rm(join(boardRoot, 'state/extensions', options.removeSlug), { recursive: true, force: true }).catch(() => {});
            await rm(join(boardRoot, 'state/published-ext', options.removeSlug), { recursive: true, force: true }).catch(() => {});
            await rm(join(boardRoot, 'state/published-apps', options.removeSlug), { recursive: true, force: true }).catch(() => {});
          }
          if (options.pruneAppSlug) {
            await rm(join(boardRoot, 'state/published-apps', options.pruneAppSlug), { recursive: true, force: true }).catch(() => {});
          }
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
          const prunedApps = options.pruneAppSlug ? new Set([options.pruneAppSlug]) : new Set<string>();
          const blockedSlugs = await this.seedMissingPublishedExtensions(repositoryId, prevDir, root, staging, redactor, removedSet, prunedApps);
          const excludedSlugs = new Set([...removedSet, ...blockedSlugs]);
          const skipPrevPaths = await this.computeSkipPrevPaths(
            repositoryId,
            prevDir,
            options.removeSlug ? [options.removeSlug] : [],
            options.pruneAppSlug ? [options.pruneAppSlug] : [],
          );
          const publishedSlugs = await this.detectPublishedSlugs(repositoryId, prevDir, root, excludedSlugs);
          await this.writeMergedManifest(staging, repositoryId, fullName, prevDir, publishedSlugs);
          const finalize = this.options.finalizer ?? runFinalizeBoardStagingWorker;
          await finalize({
            stagingDir: staging,
            prevDir,
            redactorValues: [...redactor.values],
            fullRedaction: false,
            skipPrevPaths,
            failClosedPrefixes: ['board/data/ext/', 'board/apps/'],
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
              error_message='Collection run was interrupted by a control-plane restart.'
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
    extraPruneAppSlugs: readonly string[] = [],
  ): Promise<string[]> {
    const skip = new Set<string>(RETIRED_PREV_PATHS);
    const hasIndependentOrigin = Boolean(independentBoardOrigin(this.store));
    const activeBySlug = new Map(listBoardExtensions(this.store, repositoryId).map(ext => [ext.slug, ext]));
    for (const slug of extraRemoveSlugs) {
      skip.add(`board/data/ext/${slug}`);
      skip.add(`board/apps/${slug}`);
    }
    for (const slug of extraPruneAppSlugs) {
      skip.add(`board/apps/${slug}`);
    }
    if (prevDir) {
      for (const slug of await listSubdirNames(join(prevDir, 'board/data/ext'))) {
        const ext = activeBySlug.get(slug);
        if (!ext || !ext.enabled) skip.add(`board/data/ext/${slug}`);
      }
      for (const slug of await listSubdirNames(join(prevDir, 'board/apps'))) {
        const ext = activeBySlug.get(slug);
        if (!ext || !ext.enabled || !hasIndependentOrigin) {
          skip.add(`board/apps/${slug}`);
        }
      }
    }
    return [...skip];
  }
  private async seedMissingPublishedExtensions(
    repositoryId: string,
    prevDir: string | undefined,
    boardRoot: string,
    stagingDir: string,
    redactor: Redactor,
    excludedSlugs: ReadonlySet<string> = new Set(),
    excludedAppSlugs: ReadonlySet<string> = new Set(),
  ): Promise<Set<string>> {
    const blockedSlugs = new Set<string>();
    const hasIndependentOrigin = Boolean(independentBoardOrigin(this.store));
    for (const ext of listBoardExtensions(this.store, repositoryId)) {
      if (!ext.enabled || excludedSlugs.has(ext.slug)) continue;
      const prevHasExt = prevDir ? await pathExists(join(prevDir, 'board/data/ext', ext.slug)) : false;
      const cacheDir = join(boardRoot, 'state/published-ext', ext.slug);
      const cachedExt = !prevHasExt ? await readTreeFilesForScan(cacheDir) : null;
      const shouldCheckApp = hasIndependentOrigin && !excludedAppSlugs.has(ext.slug);
      const prevHasApp = shouldCheckApp && prevDir ? await pathExists(join(prevDir, 'board/apps', ext.slug)) : false;
      const appCacheDir = join(boardRoot, 'state/published-apps', ext.slug);
      const cachedApp = shouldCheckApp && !prevHasApp ? await readTreeFilesForScan(appCacheDir) : null;
      let tainted = false;
      if (cachedExt && !isCachedTreeSafe(cachedExt, ALLOWED_DATA_EXT_OUTPUT_EXTENSIONS, redactor)) {
        tainted = true;
        await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
      }
      if (cachedApp && !isCachedTreeSafe(cachedApp, ALLOWED_APP_OUTPUT_EXTENSIONS, redactor)) {
        tainted = true;
        await rm(appCacheDir, { recursive: true, force: true }).catch(() => {});
      }
      if (tainted) {
        blockedSlugs.add(ext.slug);
        continue;
      }
      if (cachedExt) {
        await copyTreeInto(cacheDir, join(stagingDir, 'board/data/ext', ext.slug));
      }
      if (cachedApp) {
        await copyTreeInto(appCacheDir, join(stagingDir, 'board/apps', ext.slug));
      }
    }
    return blockedSlugs;
  }
  private async detectPublishedSlugs(
    repositoryId: string,
    prevDir: string | undefined,
    boardRoot: string,
    excludedSlugs: ReadonlySet<string> = new Set(),
    addedSlug?: string,
  ): Promise<Set<string>> {
    const published = new Set<string>();
    const hasIndependentOrigin = Boolean(independentBoardOrigin(this.store));
    const extensions = listBoardExtensions(this.store, repositoryId);
    for (const ext of extensions) {
      if (!ext.enabled || excludedSlugs.has(ext.slug)) continue;
      if (ext.render_mode === 'custom_app' && !hasIndependentOrigin) continue;
      if (ext.slug === addedSlug) {
        published.add(ext.slug);
        continue;
      }
      const inPrev = prevDir
        ? await pathExists(
            ext.render_mode === 'declarative'
              ? join(prevDir, 'board/data/ext', ext.slug, 'tab.json')
              : join(prevDir, 'board/apps', ext.slug, 'index.html'),
          )
        : false;
      if (inPrev) {
        published.add(ext.slug);
        continue;
      }
      const inStagedState = await pathExists(
        ext.render_mode === 'declarative'
          ? join(boardRoot, 'state/published-ext', ext.slug, 'tab.json')
          : join(boardRoot, 'state/published-apps', ext.slug, 'index.html'),
      );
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
      builtin_tabs: settings.config.builtin_tabs,
      extensions,
    };
    await writeAtomicJson(join(stagingDir, 'board/data/manifest.json'), manifest);
  }
  private async publishExtensionOutputs(input: PublishExtensionOutputsInput): Promise<void> {
    await this.withRepoLock(input.repositoryId, async () => {
      // Re-verify inside the repository lock that the extension is still enabled at the expected version
      // and the repository board is still published, preventing a concurrent DELETE / disable / version change
      // from being overwritten or resurrected by an in-flight publish run.
      const freshExt = this.store.get(
        'SELECT id, slug, enabled, render_mode, active_version FROM public_board_extensions WHERE id=?',
        input.extensionId,
      );
      const stillPublished = publishedRepositories(this.store).some(
        row => String(row.account_id) === input.accountId && String(row.repository_id) === input.repositoryId,
      );
      if (
        !freshExt
        || String(freshExt.slug) !== input.slug
        || Number(freshExt.enabled) !== 1
        || String(freshExt.render_mode) !== input.renderMode
        || Number(freshExt.active_version) !== input.expectedVersion
        || !stillPublished
      ) {
        throw Object.assign(
          new Error('Extension was deleted, disabled, updated, or repository board was unpublished before publish commit.'),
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

      // If an active built-in snapshot exists, stage + fail-closed finalize + atomic swap BEFORE committing private state
      // so a worker security block leaves both active_path and state/extensions/<slug>/ untouched.
      if (prevDir && (await pathExists(join(prevDir, 'board/data/snapshot.json')))) {
        await mkdir(boardRoot, { recursive: true });
        let staging: string | undefined = await mkdtemp(join(boardRoot, 'snapshot-'));
        try {
          for (const file of input.outFiles) {
            const dst = join(staging, 'board/data/ext', input.slug, ...file.path.split('/'));
            await mkdir(dirname(dst), { recursive: true });
            await writeFile(dst, file.bytes);
          }
          if (input.appFiles.length > 0 && independentBoardOrigin(this.store)) {
            for (const file of input.appFiles) {
              const dst = join(staging, 'board/apps', input.slug, ...file.path.split('/'));
              await mkdir(dirname(dst), { recursive: true });
              await writeFile(dst, file.bytes);
            }
          }
          const seedRedactor = boardRedactorForRepo(this.store, input.repositoryId);
          const blockedSlugs = await this.seedMissingPublishedExtensions(input.repositoryId, prevDir, boardRoot, staging, seedRedactor, new Set([input.slug]));
          const skipPrevPaths = await this.computeSkipPrevPaths(input.repositoryId, prevDir, [input.slug]);
          const publishedSlugs = await this.detectPublishedSlugs(input.repositoryId, prevDir, boardRoot, blockedSlugs, input.slug);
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
            failClosedPrefixes: ['board/data/ext/', 'board/apps/'],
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

      // Persist extension private state and published cache for inheritance by future built-in snapshots.
      await replaceDirectoryAtomically(join(boardRoot, 'state/extensions', input.slug), input.stateFiles);
      await replaceDirectoryAtomically(join(boardRoot, 'state/published-ext', input.slug), input.outFiles);
      if (input.appFiles.length > 0 && independentBoardOrigin(this.store)) {
        await replaceDirectoryAtomically(join(boardRoot, 'state/published-apps', input.slug), input.appFiles);
      } else {
        await rm(join(boardRoot, 'state/published-apps', input.slug), { recursive: true, force: true }).catch(() => {});
      }
    });
  }

  private async work(): Promise<void> {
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
        const eligible = () => publishedRepositories(this.store).some(row => row.account_id === repo.account_id && row.repository_id === repo.repository_id);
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
          // Seed any extension published before the first built-in snapshot (or re-enabled since prevDirectory),
          // validating cached trees fail-closed before copying into staging.
          const blockedSlugs = await this.seedMissingPublishedExtensions(String(repo.repository_id), prevDirectory, root, staging!, redactor);
          const skipPrevPaths = await this.computeSkipPrevPaths(String(repo.repository_id), prevDirectory);
          const publishedSlugs = await this.detectPublishedSlugs(String(repo.repository_id), prevDirectory, root, blockedSlugs);
          await this.writeMergedManifest(staging!, String(repo.repository_id), String(repo.full_name), prevDirectory, publishedSlugs);

          // Redact new files, reuse unchanged historical shards & extensions via hard links, and validate snapshot scope off the main thread.
          const fingerprint = configuredRedactorFingerprint(this.store);
          const fullRedaction = !prevDirectory || freshJob?.redaction_fingerprint !== fingerprint;
          const finalize = this.options.finalizer ?? runFinalizeBoardStagingWorker;
          const finalized = await finalize({
            stagingDir: staging!,
            prevDir: prevDirectory,
            redactorValues: [...redactor.values],
            fullRedaction,
            skipPrevPaths,
            failClosedPrefixes: ['board/data/ext/', 'board/apps/'],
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
          // Let requests which already selected the previous generation finish reading it.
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
    if (path === '/dashboard') { res.writeHead(308, { Location: '/dashboard/' }); res.end(); return true; }
    const repos = publishedRepositories(this.store), available = repos.filter(row => row.active_path);
    const json = (value: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(req.method === 'HEAD' ? undefined : JSON.stringify(publicContent(value, configuredRedactor(this.store)))); return true; };
    type Loaded<T> = { ok: true; data: T } | { ok: false; reason: 'read_failed' | 'invalid_json' };
    // One repository's export is read on its own: a missing or corrupt file only marks that repository unavailable.
    const loadOptional = async <T>(repo: Row, name: string): Promise<Loaded<T>> => {
      let text: string;
      try { text = await readFile(join(repo.active_path, name), 'utf8'); } catch { return { ok: false, reason: 'read_failed' }; }
      try { return { ok: true, data: JSON.parse(text) as T }; } catch { return { ok: false, reason: 'invalid_json' }; }
    };
    // Aggregates keep the healthy repositories and name the unavailable ones by file and stable reason, never by path.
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
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(req.method === 'HEAD' ? undefined : html); return true;
    }
    const community = /^\/dashboard\/data\/([^/]+\/[^/]+)\/(meta|latest|history|pulls|issues|contributors|releases)\.json$/.exec(path);
    const board = /^\/boards\/([^/]+\/[^/]+)(?:\/(.*))?$/.exec(path);
    let file: string;
    let matchedRepo: Row | undefined;
    let isExportedAsset = false;
    let isAppAsset = false;
    if (community || board) {
      const key = (community?.[1] || board?.[1] || '').toLowerCase(), repo = repos.find(row => String(row.full_name).toLowerCase() === key);
      if (!repo) return fail(404, 'not_found');
      matchedRepo = repo;
      if (community) {
        if (!repo.active_path) return fail(503, 'board_collecting');
        file = join(repo.active_path, 'public/data', repo.full_name, community[2] + '.json');
        isExportedAsset = true;
      } else {
        if (!path.endsWith('/') && !board![2]) { res.writeHead(308, { Location: `/boards/${key}/` }); res.end(); return true; }
        let asset: string;
        try { asset = decodeURIComponent(board![2] || 'index.html'); } catch { return fail(404, 'not_found'); }
        // Custom static sub-apps (/boards/<owner>/<repo>/apps/<slug>/*) require an independent board origin; reject on shared host.
        if (/^apps(?:\/|$)/.test(asset)) {
          if (!serveOptions.independentHost || !independentBoardOrigin(this.store)) return fail(404, 'not_found');
          if (/[\x00-\x1f\\]/.test(asset)) return fail(404, 'not_found');
          const appMatch = /^apps\/([a-z0-9][a-z0-9-]{0,31})(?:\/(.*))?$/.exec(asset);
          if (!appMatch) return fail(404, 'not_found');
          const appSlug = appMatch[1]!;
          const extRow = getBoardExtensionRow(this.store, String(repo.repository_id), appSlug);
          if (!extRow || Number(extRow.enabled) !== 1) return fail(404, 'not_found');
          if (appMatch[2] === undefined) {
            if (String(extRow.render_mode) !== 'custom_app') return fail(404, 'not_found');
            res.writeHead(308, { Location: `/boards/${key}/apps/${appSlug}/` });
            res.end();
            return true;
          }
          const subAsset = appMatch[2] || 'index.html';
          if (String(extRow.render_mode) !== 'custom_app' && !subAsset.startsWith('pages/')) {
            return fail(404, 'not_found');
          }
          if (subAsset.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) return fail(404, 'not_found');
          if (!ALLOWED_APP_OUTPUT_EXTENSIONS.has(extname(subAsset).toLowerCase())) return fail(404, 'not_found');
          if (!repo.active_path) return fail(503, 'board_collecting');
          file = join(repo.active_path, 'board/apps', appSlug, ...subAsset.split('/'));
          isExportedAsset = true;
          isAppAsset = true;
        } else if (/^[a-z0-9-]+\.(html|css|js)$/.test(asset)) file = resolve('public-board/single-repo/static', asset);
        else {
          // Only non-executable exported data is reachable under data/*. Active web content (HTML/SVG/JS) is forbidden here
          // so shared-origin board deployments can never serve untrusted active documents on the console origin.
          if (!/^data\//.test(asset) || /[\x00-\x1f\\]/.test(asset) || asset.split('/').some(p => !p || p === '.' || p === '..' || p.startsWith('.'))) return fail(404, 'not_found');
          const extLower = extname(asset).toLowerCase();
          if (ACTIVE_WEB_CONTENT_EXTENSIONS.has(extLower)) return fail(404, 'not_found');
          const extDataMatch = /^data\/ext\/([^/]+)\/(.+)$/.exec(asset);
          if (extDataMatch) {
            if (!ALLOWED_DATA_EXT_OUTPUT_EXTENSIONS.has(extLower)) return fail(404, 'not_found');
            const extRow = getBoardExtensionRow(this.store, String(repo.repository_id), extDataMatch[1]!);
            if (!extRow || Number(extRow.enabled) !== 1) return fail(404, 'not_found');
          }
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
      if (isExportedAsset && fileExt === '.json') {
        // Exported JSON already passed publicContent() under this exact credential fingerprint; serve without re-parsing on the main thread.
        if (fingerprintMatches) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
          res.end(req.method === 'HEAD' ? undefined : bytes);
          return true;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        res.end(req.method === 'HEAD' ? undefined : JSON.stringify(publicContent(JSON.parse(bytes.toString('utf8')), serveRedactor())));
        return true;
      }
      const redactTextExts = isAppAsset
        ? ['.txt', '.log', '.csv', '.tsv', '.md', '.html', '.htm', '.js', '.mjs', '.css', '.svg']
        : ['.txt', '.log', '.csv', '.tsv', '.md'];
      if (isExportedAsset && !fingerprintMatches && !redactTextExts.includes(fileExt)) {
        const redactor = serveRedactor();
        if (scanPublicBoardBuffer(bytes, file, [...redactor.values])) return fail(404, 'not_found');
      }
      const body = isExportedAsset && redactTextExts.includes(fileExt)
        ? publicText(bytes.toString('utf8'), serveRedactor()) : bytes;
      const mime: Record<string, string> = {
        '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
        '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
        '.csv': 'text/csv; charset=utf-8', '.tsv': 'text/tab-separated-values; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
      };
      res.writeHead(200, {
        'Content-Type': mime[fileExt] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return true;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(404, 'not_found'); throw error; }
  }
}
