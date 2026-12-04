import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, posix, resolve } from 'node:path';
import type { Row, Store } from '../storage/database.js';
import type { Manager } from '../projects/service.js';
import type { GitCache } from '../agent/git-cache.js';
import { GitHub, repositoryTree, revokeInstallationToken } from '../github/client.js';
import { Redactor } from '../agent/common.js';
import { configuredRedactor } from '../core/redaction.js';
import { fail, randomId, type Json } from '../core/security.js';
import { secretAccess } from '../projects/secret-access.js';
import { sshAccess } from '../projects/ssh-access.js';
import { RUNNER_TRANSFER_CHUNK_BYTES } from '../../runner/command-policy.mjs';
import {
  BOARD_EXTENSION_LIMITS,
  decodeExtensionFileBytes,
  getBoardExtensionRow,
  getBoardExtensionRun,
  getBoardExtensionVersion,
  projectExtensionRow,
  pruneBoardExtensionRuns,
  type BoardExtensionFile,
  type BoardExtensionRenderMode,
  type BoardExtensionRunMode,
  type BoardExtensionRunStatus,
  type BoardExtensionRunView,
  type BoardExtensionRuntime,
  type BoardExtensionTriggerKind,
  type BoardExtensionView,
} from './extensions.js';
import {
  ACTIVE_WEB_CONTENT_EXTENSIONS,
  ALLOWED_APP_OUTPUT_EXTENSIONS,
  ALLOWED_DATA_EXT_OUTPUT_EXTENSIONS,
  scanPublicBoardBuffer,
  validateBoardRelativePath,
} from './security-scan.js';
import { validateBoardTabDocument } from './tab-schema.js';
import { independentBoardOrigin, publishedRepositories } from './state.js';

const READ_GITHUB_PERMISSIONS = {
  contents: 'read',
  issues: 'read',
  pull_requests: 'read',
  actions: 'read',
  checks: 'read',
  metadata: 'read',
};
const EPHEMERAL_GITHUB_SECRET_ENV = '__board_github';
const MAX_SINGLE_EXPORT_BYTES = 30 * 1024 * 1024;
const BLOB_DOWNLOAD_CHUNK_BYTES = 256 * 1024;
const MAX_LOG_EXCERPT_CHARS = 32_000;
const MAX_PREVIEW_JSON_BYTES = 64 * 1024;

export interface CollectedBoardFile {
  path: string;
  bytes: Buffer;
}

export interface BoardExtensionDraftOverride {
  entry_command: string;
  files: BoardExtensionFile[];
  runtime?: BoardExtensionRuntime;
  render_mode?: BoardExtensionRenderMode;
}

export interface RunBoardExtensionRequest {
  repositoryId: string;
  slug: string;
  mode: BoardExtensionRunMode;
  triggerKind: BoardExtensionTriggerKind;
  triggerRef?: string | null;
  triggerContext?: Record<string, unknown>;
  version?: number;
  draft?: BoardExtensionDraftOverride;
}

export interface PublishExtensionOutputsInput {
  accountId: string;
  repositoryId: string;
  extensionId: string;
  expectedVersion: number;
  fullName: string;
  slug: string;
  renderMode: BoardExtensionRenderMode;
  outFiles: readonly CollectedBoardFile[];
  appFiles: readonly CollectedBoardFile[];
  stateFiles: readonly CollectedBoardFile[];
  redactorValues: readonly string[];
  finishedAt: number;
}

export interface BoardExtensionRunnerDeps {
  store: Store;
  boardDirectory: string;
  manager?: Manager;
  apiUrl: string;
  gitCache?: GitCache;
  now: () => number;
  publishOutputs: (input: PublishExtensionOutputsInput) => Promise<void>;
}

/**
 * Self-contained Node ESM wrapper executed inside the project computer (`node ../context/_runner/run.mjs`).
 * Sets standard `BOARD_*` environment variables, optionally fetches the ephemeral in-memory `GITHUB_TOKEN`
 * from the daemon SecretBroker (never writing it to disk), enforces read-only `$BOARD_PREV_DIR`, spawns
 * the extension's `entry_command`, and writes a verified manifest of regular files from `$BOARD_OUT_DIR`
 * (and `$BOARD_STATE_DIR` in publish mode).
 */
const CONTAINER_WRAPPER_SCRIPT = `
import { chmod, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { dirname, extname, join, posix, resolve } from 'node:path';

const runnerDir = dirname(new URL(import.meta.url).pathname);
const contextDir = resolve(runnerDir, '..');
const scriptDir = join(contextDir, 'script');
const prevDir = join(contextDir, 'prev');
const stateDir = join(contextDir, 'state');
const outDir = join(contextDir, 'out');
const repoDir = resolve(contextDir, '..', 'repo');
const triggerFile = join(contextDir, 'trigger.json');
const config = JSON.parse(await readFile(join(runnerDir, 'config.json'), 'utf8'));

function runnerFail(code, detail) {
  process.stderr.write('__BOARD_RUNNER_ERROR__:' + code + ':' + String(detail || '').replace(/[\\r\\n]+/g, ' ').slice(0, 400) + '\\n');
  process.exit(97);
}

async function fetchEphemeralGithubToken() {
  const local = process.env.BOT_LOCAL_EXECUTION === 'true';
  const defaultSock = '/run/bot-runner/secret-agent.sock';
  let transport;
  if (!local) {
    const sock = process.env.BOT_SECRET_BROKER === '1' && typeof process.env.BOT_SECRET_SOCK === 'string' && process.env.BOT_SECRET_SOCK.startsWith('/run/bot-runner/')
      ? process.env.BOT_SECRET_SOCK
      : defaultSock;
    transport = { kind: 'broker', socketPath: sock };
  } else if (process.env.BOT_SECRET_BROKER === '1' && typeof process.env.BOT_SECRET_SOCK === 'string' && process.env.BOT_SECRET_SOCK.startsWith('/')) {
    transport = { kind: 'broker', socketPath: process.env.BOT_SECRET_SOCK };
  } else if (existsSync(defaultSock)) {
    transport = { kind: 'broker', socketPath: defaultSock };
  } else {
    const gwUrl = process.env.BOT_SECRET_GATEWAY_URL;
    const grant = process.env.BOT_SECRET_GRANT;
    if (typeof gwUrl === 'string' && typeof grant === 'string') {
      const parsed = new URL(gwUrl);
      if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === '::1') && parsed.port) {
        transport = { kind: 'loopback', host: parsed.hostname.replace(/^\\[|\\]$/g, ''), port: Number(parsed.port), grant };
      }
    }
    if (!transport) transport = { kind: 'broker', socketPath: defaultSock };
  }
  const body = Buffer.from(JSON.stringify({ environment: '__board_github', variable: 'GITHUB_TOKEN' }), 'utf8');
  const headers = {
    'content-type': 'application/json',
    'content-length': body.length,
    ...(transport.kind === 'loopback' ? { authorization: 'Bearer ' + transport.grant } : {}),
  };
  const opts = transport.kind === 'broker'
    ? { socketPath: transport.socketPath, path: '/v1/secrets/get', method: 'POST', headers, timeout: 15000 }
    : { host: transport.host, port: transport.port, path: '/v1/secrets/get', method: 'POST', headers, timeout: 15000 };
  const res = await new Promise(resolvePromise => {
    const req = httpRequest(opts, r => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolvePromise({ ok: r.statusCode === 200 && parsed?.ok === true, data: parsed });
        } catch {
          resolvePromise({ ok: false });
        }
      });
      r.on('error', () => resolvePromise({ ok: false }));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolvePromise({ ok: false }));
    req.end(body);
  });
  if (!res.ok || typeof res.data?.value !== 'string') {
    runnerFail('board_github_token_unavailable', res.data?.error || 'secret_broker_unavailable');
  }
  return res.data.value;
}

async function setReadOnly(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const info = await lstat(full).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await setReadOnly(full);
      await chmod(full, 0o555).catch(() => {});
    } else if (info.isFile()) {
      await chmod(full, 0o444).catch(() => {});
    }
  }
  await chmod(dir, 0o555).catch(() => {});
}

async function restoreWritable(dir) {
  await chmod(dir, 0o700).catch(() => {});
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const info = await lstat(full).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      await restoreWritable(full);
    } else if (info.isFile()) {
      await chmod(full, 0o600).catch(() => {});
    }
  }
}

async function scanTree(rootDir, limits, forbidHidden) {
  const files = [];
  let totalBytes = 0;
  async function walk(dir, prefix) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch (err) {
      if (err?.code === 'ENOENT') return;
      throw err;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (forbidHidden && entry.name.startsWith('.')) {
        runnerFail('board_output_forbidden_path', prefix ? posix.join(prefix, entry.name) : entry.name);
      }
      const full = join(dir, entry.name);
      const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
      const info = await lstat(full);
      if (info.isSymbolicLink()) {
        runnerFail('board_output_symlink_forbidden', rel);
      }
      if (info.isDirectory()) {
        await walk(full, rel);
      } else if (info.isFile()) {
        if (info.size > limits.maxSingleFileBytes) {
          runnerFail('board_output_file_too_large', rel);
        }
        files.push({ path: rel, size: info.size });
        if (files.length > limits.maxFiles) {
          runnerFail('board_output_file_limit_exceeded', String(limits.maxFiles));
        }
        totalBytes += info.size;
        if (totalBytes > limits.maxBytes) {
          runnerFail('board_output_size_limit_exceeded', String(limits.maxBytes));
        }
      }
    }
  }
  await walk(rootDir, '');
  return { files, totalBytes };
}

await mkdir(scriptDir, { recursive: true });
await mkdir(prevDir, { recursive: true });
await mkdir(stateDir, { recursive: true });
await mkdir(outDir, { recursive: true });

for (const rel of config.executables || []) {
  await chmod(join(scriptDir, ...rel.split('/')), 0o755).catch(() => {});
}
await setReadOnly(prevDir);

const triggerJson = await readFile(triggerFile, 'utf8');
const childEnv = {
  ...process.env,
  BOARD_REPO: config.repo,
  BOARD_EXT_SLUG: config.slug,
  BOARD_RUN_MODE: config.mode,
  BOARD_TRIGGER_JSON: triggerJson,
  BOARD_TRIGGER_FILE: triggerFile,
  BOARD_PREV_DIR: prevDir,
  BOARD_STATE_DIR: stateDir,
  BOARD_OUT_DIR: outDir,
  BOARD_REPO_DIR: config.has_repo ? repoDir : '',
  ...(config.github_api_url ? { BOT_GITHUB_API_URL: config.github_api_url } : {}),
};
if (config.has_github_token) {
  childEnv.GITHUB_TOKEN = await fetchEphemeralGithubToken();
}

const child = spawn('/bin/sh', ['-c', config.entry_command], {
  cwd: scriptDir,
  stdio: 'inherit',
  env: childEnv,
});
const forward = sig => { try { child.kill(sig); } catch {} };
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));

const exitResult = await new Promise(resolvePromise => {
  child.on('error', err => resolvePromise({ code: 126, detail: err.message }));
  child.on('exit', (code, signal) => resolvePromise({ code: signal ? 128 : (code ?? 0), signal }));
});

await restoreWritable(prevDir);

if (exitResult.code !== 0) {
  if (exitResult.detail) process.stderr.write('board-runner: ' + exitResult.detail + '\\n');
  process.exit(exitResult.code);
}

const outScan = await scanTree(outDir, {
  maxBytes: config.max_output_bytes,
  maxFiles: config.max_output_files,
  maxSingleFileBytes: config.max_single_file_bytes,
}, true);

const stateScan = config.mode === 'publish'
  ? await scanTree(stateDir, {
      maxBytes: config.max_state_bytes,
      maxFiles: config.max_state_files,
      maxSingleFileBytes: config.max_single_file_bytes,
    }, false)
  : { files: [], totalBytes: 0 };

await writeFile(join(runnerDir, 'manifest.json'), JSON.stringify({
  out: outScan.files,
  out_bytes: outScan.totalBytes,
  state: stateScan.files,
  state_bytes: stateScan.totalBytes,
}), { mode: 0o600 });
`.trimStart();

function clipLogExcerpt(raw: string, redactor: Redactor): string {
  const cleaned = redactor.text(raw || '');
  if (cleaned.length <= MAX_LOG_EXCERPT_CHARS) return cleaned;
  const half = Math.floor((MAX_LOG_EXCERPT_CHARS - 80) / 2);
  return `${cleaned.slice(0, half)}\n[... ${cleaned.length - half * 2} chars omitted ...]\n${cleaned.slice(-half)}`;
}

function parseRunnerErrorMarker(output: string): { code: string; detail: string } | null {
  const lines = output.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = /^__BOARD_RUNNER_ERROR__:([a-z0-9_]+):(.*)$/.exec(lines[i]!.trim());
    if (match) return { code: match[1]!, detail: match[2]!.trim() };
  }
  return null;
}

async function readLocalTreeFiles(
  rootDir: string,
  limits: { maxBytes: number; maxFiles: number },
): Promise<CollectedBoardFile[]> {
  const out: CollectedBoardFile[] = [];
  let totalBytes = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (err) { if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return; throw err; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (entry.isFile()) {
        if (out.length >= limits.maxFiles) return;
        const info = await stat(full).catch(() => null);
        if (!info || !info.isFile()) continue;
        if (totalBytes + info.size > limits.maxBytes) continue;
        const bytes = await readFile(full);
        totalBytes += bytes.length;
        out.push({ path: rel, bytes });
      }
    }
  };
  await walk(rootDir, '');
  return out;
}

async function execRunner(
  manager: Manager,
  repositoryId: string,
  generation: number,
  request: Json,
  options: { timeoutMs?: number; ssh?: Json; secrets?: Json } = {},
): Promise<any> {
  const payload: Json = {
    operation_id: randomId(),
    generation,
    request,
    ...(options.ssh ? { ssh: options.ssh } : {}),
    ...(options.secrets ? { secrets: options.secrets } : {}),
  };
  const response = await manager.call('POST', `/v1/projects/${repositoryId}/execute`, payload, options.timeoutMs ?? 90_000);
  if (!response?.ok) {
    const code = typeof response?.error === 'string' ? response.error : 'runner_operation_failed';
    const detail = typeof response?.detail === 'string' ? response.detail : '';
    const err = new Error(detail ? `${code}: ${detail}` : code);
    (err as any).runnerCode = code;
    throw err;
  }
  return response.result;
}

async function uploadContextFile(
  manager: Manager,
  repositoryId: string,
  generation: number,
  workspaceId: string,
  relPath: string,
  bytes: Buffer,
): Promise<void> {
  for (let offset = 0; offset < bytes.length || offset === 0; offset += RUNNER_TRANSFER_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, offset + RUNNER_TRANSFER_CHUNK_BYTES);
    await execRunner(manager, repositoryId, generation, {
      type: 'workspace_context',
      workspace_id: workspaceId,
      path: relPath,
      base64: slice.toString('base64'),
      offset,
    });
    if (bytes.length === 0) break;
  }
}

async function downloadExportedFile(
  manager: Manager,
  repositoryId: string,
  generation: number,
  workspaceId: string,
  relPath: string,
  expectedMaxBytes: number,
): Promise<Buffer> {
  const exported = await execRunner(manager, repositoryId, generation, {
    type: 'workspace_export',
    workspace_id: workspaceId,
    path: relPath,
  });
  const sha = String(exported?.sha || '');
  const size = Number(exported?.size ?? 0);
  if (!/^[a-f0-9]{40}$/.test(sha) || !Number.isSafeInteger(size) || size < 1 || size > expectedMaxBytes) {
    throw Object.assign(new Error('board_output_export_invalid'), { runnerCode: 'board_output_export_invalid' });
  }
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < size) {
    const part = await execRunner(manager, repositoryId, generation, {
      type: 'workspace_blob',
      workspace_id: workspaceId,
      sha,
      offset,
      limit: Math.min(BLOB_DOWNLOAD_CHUNK_BYTES, size - offset),
    });
    const chunk = Buffer.from(String(part?.base64 || ''), 'base64');
    if (!chunk.length) break;
    chunks.push(chunk);
    offset += chunk.length;
    if (offset > expectedMaxBytes) {
      throw Object.assign(new Error('board_output_size_limit_exceeded'), { runnerCode: 'board_output_size_limit_exceeded' });
    }
  }
  const full = Buffer.concat(chunks);
  if (full.length !== size) {
    throw Object.assign(new Error('board_output_export_truncated'), { runnerCode: 'board_output_export_truncated' });
  }
  return full;
}

async function prepareDefaultBranchCheckout(
  deps: BoardExtensionRunnerDeps,
  manager: Manager,
  repositoryId: string,
  generation: number,
  workspaceId: string,
  github: GitHub,
  redactor: Redactor,
): Promise<void> {
  const meta = await github.request('GET', github.path(''));
  const defaultBranch = typeof meta?.default_branch === 'string' && meta.default_branch.trim() ? meta.default_branch.trim() : 'main';
  const encodedBranch = defaultBranch.split('/').map(encodeURIComponent).join('/');
  const refData = await github.request('GET', github.path(`/git/ref/heads/${encodedBranch}`));
  const commitSha = String(refData?.object?.sha || '');
  if (!/^[a-f0-9]{40}$/.test(commitSha)) {
    throw Object.assign(new Error('default_branch_commit_not_found'), { runnerCode: 'board_repo_checkout_failed' });
  }

  // Fast path: reuse GitCache mirror + computer git store if available.
  if (deps.gitCache && github.token) {
    try {
      const cloneUrl = typeof meta?.clone_url === 'string' && meta.clone_url.trim()
        ? meta.clone_url.trim()
        : `https://github.com/${String(meta?.full_name || '')}.git`;
      const mirror = await deps.gitCache.open(repositoryId, {
        url: cloneUrl,
        token: github.token,
        commits: [commitSha],
        refs: [`refs/heads/${defaultBranch}`],
      });
      const listing = mirror.has(commitSha) ? await mirror.listing(commitSha) : null;
      if (listing) {
        const leaked = await mirror.secrets(commitSha, redactor.values);
        if (leaked.length) {
          throw Object.assign(new Error('credential_in_repository'), { runnerCode: 'credential_in_repository' });
        }
        const have = await execRunner(manager, repositoryId, generation, { type: 'git_have', workspace_id: workspaceId });
        const haveCommits: string[] = Array.isArray(have?.commits) ? have.commits : [];
        if (!haveCommits.includes(commitSha)) {
          const pack = await mirror.pack([commitSha], haveCommits);
          const packId = randomId();
          const handle = await open(pack.file, 'r');
          try {
            const buf = Buffer.alloc(RUNNER_TRANSFER_CHUNK_BYTES);
            for (let offset = 0; offset < pack.size; offset += RUNNER_TRANSFER_CHUNK_BYTES) {
              const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
              await execRunner(manager, repositoryId, generation, {
                type: 'git_pack',
                workspace_id: workspaceId,
                pack_id: packId,
                base64: buf.subarray(0, bytesRead).toString('base64'),
                offset,
              });
            }
          } finally {
            await handle.close();
            await rm(pack.file, { force: true }).catch(() => {});
          }
          await execRunner(manager, repositoryId, generation, {
            type: 'git_import',
            workspace_id: workspaceId,
            pack_id: packId,
            commits: [commitSha],
          });
        }
        await execRunner(manager, repositoryId, generation, {
          type: 'workspace_checkout',
          workspace_id: workspaceId,
          sha: commitSha,
          tree_sha: listing.tree_sha,
        }, { timeoutMs: 0 });
        return;
      }
    } catch (err) {
      if ((err as any)?.runnerCode === 'credential_in_repository') throw err;
      // Fall through to GitHub API snapshot copy when mirror checkout is unavailable.
    }
  }

  // Fallback path: copy default-branch tree files directly from GitHub API into workspace repo/.
  const commit = await github.request('GET', github.path(`/git/commits/${commitSha}`));
  const tree = await repositoryTree(github, String(commit.tree.sha));
  await execRunner(manager, repositoryId, generation, {
    type: 'workspace_init',
    workspace_id: workspaceId,
  });
  for (const file of tree.tree.filter((entry: any) => entry.type === 'blob' && ['100644', '100755'].includes(entry.mode))) {
    const blob = await github.snapshotBlob(file.sha);
    if (blob.skipped || blob.encoding !== 'base64') continue;
    const data = Buffer.from(blob.content, 'base64');
    if (redactor.contains(data)) {
      throw Object.assign(new Error('credential_in_repository'), { runnerCode: 'credential_in_repository' });
    }
    for (let offset = 0; offset < data.length || offset === 0; offset += RUNNER_TRANSFER_CHUNK_BYTES) {
      await execRunner(manager, repositoryId, generation, {
        type: 'workspace_write',
        workspace_id: workspaceId,
        path: file.path,
        base64: data.subarray(offset, offset + RUNNER_TRANSFER_CHUNK_BYTES).toString('base64'),
        offset,
        final: offset + RUNNER_TRANSFER_CHUNK_BYTES >= data.length,
        mode: file.mode,
        snapshot: true,
        sha: file.sha,
      });
      if (data.length === 0) break;
    }
  }
}

export async function replaceDirectoryAtomically(targetDir: string, files: readonly CollectedBoardFile[]): Promise<void> {
  const parent = dirname(targetDir);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, '.ext-stage-'));
  const backup = `${targetDir}.old.${process.pid}.${Math.random().toString(16).slice(2, 10)}`;
  let movedOld = false;
  try {
    for (const file of files) {
      const dst = join(staging, ...file.path.split('/'));
      await mkdir(dirname(dst), { recursive: true });
      await writeFile(dst, file.bytes, { mode: 0o600 });
    }
    try {
      await rename(targetDir, backup);
      movedOld = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    await rename(staging, targetDir);
    if (movedOld) await rm(backup, { recursive: true, force: true }).catch(() => {});
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (movedOld) await rename(backup, targetDir).catch(() => {});
    throw err;
  }
}

function resolveRepositoryAndAccount(store: Store, repositoryId: string): { accountId: string; repoRow: Row; fullName: string } {
  const published = publishedRepositories(store).find(row => String(row.repository_id) === repositoryId);
  if (published) {
    return {
      accountId: String(published.account_id),
      repoRow: { ...published, id: published.repository_id },
      fullName: String(published.full_name),
    };
  }
  const repo = store.get('SELECT * FROM repositories WHERE id=?', repositoryId);
  if (repo) {
    return {
      accountId: String(repo.account_id),
      repoRow: repo,
      fullName: String(repo.full_name),
    };
  }
  const installed = store.get(
    'SELECT * FROM installed_repositories WHERE repository_id=? ORDER BY installed DESC, synced_at DESC LIMIT 1',
    repositoryId,
  );
  if (installed) {
    return {
      accountId: String(installed.account_id),
      repoRow: { ...installed, id: installed.repository_id },
      fullName: String(installed.full_name),
    };
  }
  return fail(404, 'repository_not_found');
}

function buildAppFilesFromBundle(
  bundleFiles: readonly BoardExtensionFile[],
  outFiles: readonly CollectedBoardFile[],
): CollectedBoardFile[] {
  const byPath = new Map<string, Buffer>();
  for (const file of bundleFiles) {
    if (!file.path.startsWith('app/')) continue;
    const sub = file.path.slice(4);
    const checked = validateBoardRelativePath(sub, { forbidHidden: true });
    if (!checked.ok) continue;
    byPath.set(checked.path, decodeExtensionFileBytes(file));
  }
  for (const out of outFiles) {
    if (!out.path.startsWith('pages/')) continue;
    byPath.set(out.path, out.bytes);
  }
  return [...byPath.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, bytes]) => ({ path, bytes }));
}

function buildDryRunPreview(
  renderMode: BoardExtensionRenderMode,
  outFiles: readonly CollectedBoardFile[],
  appFiles: readonly CollectedBoardFile[],
  redactor: Redactor,
  tabValidation: ReturnType<typeof validateBoardTabDocument> | null,
  tabDoc: unknown,
): Json {
  let tabPreview: Json | null = null;
  if (renderMode === 'declarative' && tabDoc && typeof tabDoc === 'object' && !Array.isArray(tabDoc)) {
    const cleaned = redactor.clean(tabDoc);
    const encoded = JSON.stringify(cleaned);
    if (Buffer.byteLength(encoded, 'utf8') <= MAX_PREVIEW_JSON_BYTES) {
      tabPreview = cleaned as Json;
    } else {
      const doc = cleaned as Record<string, unknown>;
      tabPreview = {
        schema: doc.schema ?? null,
        generated_at: doc.generated_at ?? null,
        summary: doc.summary ?? null,
        truncated: true,
        total_bytes: Buffer.byteLength(encoded, 'utf8'),
        sections: Array.isArray(doc.sections)
          ? doc.sections.map((s: any) => ({ id: s?.id ?? null, type: s?.type ?? null, title: s?.title ?? null }))
          : [],
      };
    }
  }
  return {
    render_mode: renderMode,
    files: outFiles.map(f => ({ path: f.path, bytes: f.bytes.length })),
    ...(renderMode === 'custom_app'
      ? { app_files: appFiles.map(f => ({ path: f.path, bytes: f.bytes.length })) }
      : {}),
    ...(tabValidation
      ? {
          schema_valid: tabValidation.ok,
          ...(tabValidation.ok ? { schema_summary: tabValidation.summary } : { schema_errors: tabValidation.errors }),
        }
      : {}),
    ...(tabPreview ? { tab_preview: tabPreview } : {}),
  };
}

/**
 * Executes a public-board extension deterministically on the project's computer (zero LLM calls),
 * validates and fail-closed-scans outputs, and either returns a non-mutating `dry_run` preview or
 * atomically publishes outputs & state in `publish` mode.
 */
export async function runBoardExtension(
  deps: BoardExtensionRunnerDeps,
  req: RunBoardExtensionRequest,
): Promise<BoardExtensionRunView> {
  const { store } = deps;
  const extRow = getBoardExtensionRow(store, req.repositoryId, req.slug);
  if (!extRow) return fail(404, 'board_extension_not_found');
  const ext: BoardExtensionView = projectExtensionRow(extRow);

  if (req.draft && req.mode !== 'dry_run') {
    return fail(400, 'board_extension_draft_dry_run_only', 'draft');
  }
  if (req.version !== undefined && req.mode !== 'dry_run') {
    return fail(400, 'board_extension_version_dry_run_only', 'version');
  }
  if (req.mode === 'publish' && !ext.enabled) {
    return fail(409, 'board_extension_disabled');
  }
  const targetVersionNumber = req.version ?? ext.active_version;
  const versionView = getBoardExtensionVersion(store, ext.id, targetVersionNumber, true);
  if (!versionView) return fail(404, 'board_extension_version_not_found', 'version');

  const renderMode: BoardExtensionRenderMode = req.draft?.render_mode ?? ext.render_mode;
  const runtime: BoardExtensionRuntime = req.draft?.runtime ?? ext.runtime;
  const entryCommand = req.draft?.entry_command ?? versionView.entry_command;
  const bundleFiles: BoardExtensionFile[] = req.draft?.files ?? versionView.files ?? [];

  if (req.mode === 'publish' && renderMode === 'custom_app' && !independentBoardOrigin(store)) {
    return fail(409, 'board_origin_required_for_custom_app');
  }
  if (
    req.mode === 'publish'
    && !publishedRepositories(store).some(row => String(row.repository_id) === req.repositoryId)
  ) {
    return fail(409, 'board_not_enabled');
  }

  const { accountId, repoRow, fullName } = resolveRepositoryAndAccount(store, req.repositoryId);
  const runId = randomId();
  const startedAt = deps.now();
  const createdAtIso = new Date(startedAt).toISOString();

  store.run(
    `INSERT INTO public_board_extension_runs
      (id, extension_id, repository_id, version, mode, trigger_kind, trigger_ref, status, started_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
    runId,
    ext.id,
    req.repositoryId,
    targetVersionNumber,
    req.mode,
    req.triggerKind,
    req.triggerRef ?? null,
    startedAt,
    createdAtIso,
  );

  const finishRun = (result: {
    status: BoardExtensionRunStatus;
    outputBytes?: number;
    outputFiles?: number;
    logExcerpt?: string | null;
    preview?: Json | null;
    errorCode?: string | null;
    errorMessage?: string | null;
  }): BoardExtensionRunView => {
    const finishedAt = deps.now();
    const durationMs = Math.max(0, finishedAt - startedAt);
    store.transaction(() => {
      store.run(
        `UPDATE public_board_extension_runs
            SET status=?, finished_at=?, duration_ms=?, output_bytes=?, output_files=?,
                log_excerpt=?, preview_json=?, error_code=?, error_message=?
          WHERE id=?`,
        result.status,
        finishedAt,
        durationMs,
        result.outputBytes ?? 0,
        result.outputFiles ?? 0,
        result.logExcerpt ?? null,
        result.preview ? JSON.stringify(result.preview) : null,
        result.errorCode ?? null,
        result.errorMessage ?? null,
        runId,
      );
      if (req.mode === 'publish' && result.errorCode !== 'board_extension_publish_aborted') {
        if (result.status === 'succeeded') {
          store.run(
            `UPDATE public_board_extensions
                SET last_collected_at=?, last_status='succeeded', last_error=NULL
              WHERE id=?`,
            finishedAt,
            ext.id,
          );
        } else {
          store.run(
            `UPDATE public_board_extensions
                SET last_status=?, last_error=?
              WHERE id=?`,
            result.status,
            result.errorCode || 'collection_failed',
            ext.id,
          );
        }
      }
      pruneBoardExtensionRuns(store, ext.id);
    });
    return getBoardExtensionRun(store, ext.id, runId) ?? {
      id: runId,
      extension_id: ext.id,
      repository_id: req.repositoryId,
      version: targetVersionNumber,
      mode: req.mode,
      trigger_kind: req.triggerKind,
      trigger_ref: req.triggerRef ?? null,
      status: result.status,
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      output_bytes: result.outputBytes ?? 0,
      output_files: result.outputFiles ?? 0,
      log_excerpt: result.logExcerpt ?? null,
      preview: result.preview ?? null,
      error_code: result.errorCode ?? null,
      error_message: result.errorMessage ?? null,
      created_at: createdAtIso,
    };
  };

  const accountType = store.get('SELECT type FROM accounts WHERE id=?', accountId)?.type;
  const githubIsApp = accountType === 'github_app';
  if (runtime.github_read && !githubIsApp) {
    return finishRun({
      status: 'rejected',
      errorCode: 'board_github_read_requires_github_app',
      errorMessage: 'runtime.github_read is only supported on GitHub App installations so read-only installation tokens can be minted safely.',
    });
  }

  if (!deps.manager) {
    return finishRun({
      status: 'failed',
      errorCode: 'project_computer_unavailable',
      errorMessage: 'Project computer manager is not configured on this control plane.',
    });
  }

  let computerState: any;
  try {
    computerState = await deps.manager.call('GET', `/v1/projects/${req.repositoryId}`, undefined, 15_000);
  } catch {
    computerState = null;
  }
  const computerReady = Boolean(
    computerState
    && (computerState.state === 'ready' || computerState.state === 'busy')
    && Number.isSafeInteger(computerState.generation),
  );
  if (!computerReady) {
    return finishRun({
      status: 'failed',
      errorCode: 'project_computer_unavailable',
      errorMessage: `Project computer is not ready (state=${String(computerState?.state || 'missing')}).`,
    });
  }

  const generation = Number(computerState.generation);
  const workspaceId = randomId();
  const redactor = new Redactor();
  for (const v of configuredRedactor(store).values) redactor.addExact(v);
  for (const v of configuredRedactor(store, req.repositoryId).values) redactor.addExact(v);

  let runActive = true;
  let workspaceCreated = false;
  let githubToken: string | null = null;
  let secretGrant: { payload: Json; close: () => void } | null = null;
  let sshGrant: { payload: Json; close: () => void } | null = null;
  let logExcerpt: string | null = null;

  try {
    // 1. Mint read-only GitHub token when requested by runtime config (GitHub App only) or default-branch checkout.
    let github: GitHub | null = null;
    if (runtime.github_read || runtime.checkout_default_branch) {
      github = new GitHub(store, repoRow, redactor, async () => {}, deps.apiUrl);
      await github.connect(false, undefined, READ_GITHUB_PERMISSIONS, false);
      githubToken = github.token;
      if (githubToken) redactor.addExact(githubToken);
    }

    // 2. Prepare isolated workspace (with optional trusted default-branch read-only checkout).
    if (runtime.checkout_default_branch && github) {
      await prepareDefaultBranchCheckout(deps, deps.manager, req.repositoryId, generation, workspaceId, github, redactor);
    } else {
      await execRunner(deps.manager, req.repositoryId, generation, {
        type: 'workspace_init',
        workspace_id: workspaceId,
      });
    }
    workspaceCreated = true;

    // 3. Upload extension bundle scripts, previous published outputs, persisted private state, trigger context, and runner wrapper.
    const executables: string[] = [];
    for (const file of bundleFiles) {
      await uploadContextFile(deps.manager, req.repositoryId, generation, workspaceId, `script/${file.path}`, decodeExtensionFileBytes(file));
      if (file.executable) executables.push(file.path);
    }

    const boardRoot = resolve(deps.boardDirectory, accountId, req.repositoryId);
    const jobRow = store.get(
      'SELECT active_path FROM public_board_jobs WHERE account_id=? AND repository_id=?',
      accountId,
      req.repositoryId,
    );
    const prevExtDir = typeof jobRow?.active_path === 'string' && jobRow.active_path
      ? join(jobRow.active_path, 'board/data/ext', ext.slug)
      : join(boardRoot, 'state/published-ext', ext.slug);
    const prevFiles = await readLocalTreeFiles(prevExtDir, {
      maxBytes: runtime.max_output_bytes,
      maxFiles: BOARD_EXTENSION_LIMITS.max_output_files,
    });
    for (const f of prevFiles) {
      await uploadContextFile(deps.manager, req.repositoryId, generation, workspaceId, `prev/${f.path}`, f.bytes);
    }

    const stateDir = join(boardRoot, 'state/extensions', ext.slug);
    const stateSeedFiles = await readLocalTreeFiles(stateDir, {
      maxBytes: BOARD_EXTENSION_LIMITS.max_state_bytes,
      maxFiles: BOARD_EXTENSION_LIMITS.max_state_files,
    });
    for (const f of stateSeedFiles) {
      await uploadContextFile(deps.manager, req.repositoryId, generation, workspaceId, `state/${f.path}`, f.bytes);
    }

    const triggerPayload = {
      kind: req.triggerKind,
      ref: req.triggerRef ?? null,
      repository: fullName,
      slug: ext.slug,
      mode: req.mode,
      version: targetVersionNumber,
      ...(req.triggerContext || {}),
    };
    await uploadContextFile(
      deps.manager,
      req.repositoryId,
      generation,
      workspaceId,
      'trigger.json',
      Buffer.from(JSON.stringify(triggerPayload), 'utf8'),
    );
    await uploadContextFile(
      deps.manager,
      req.repositoryId,
      generation,
      workspaceId,
      '_runner/config.json',
      Buffer.from(JSON.stringify({
        entry_command: entryCommand,
        repo: fullName,
        slug: ext.slug,
        mode: req.mode,
        executables,
        max_output_bytes: runtime.max_output_bytes,
        max_output_files: BOARD_EXTENSION_LIMITS.max_output_files,
        max_state_bytes: BOARD_EXTENSION_LIMITS.max_state_bytes,
        max_state_files: BOARD_EXTENSION_LIMITS.max_state_files,
        max_single_file_bytes: Math.min(runtime.max_output_bytes, MAX_SINGLE_EXPORT_BYTES),
        has_repo: runtime.checkout_default_branch,
        has_github_token: runtime.github_read && Boolean(githubToken),
        github_api_url: runtime.github_read ? deps.apiUrl : undefined,
      }), 'utf8'),
    );
    await uploadContextFile(
      deps.manager,
      req.repositoryId,
      generation,
      workspaceId,
      '_runner/run.mjs',
      Buffer.from(CONTAINER_WRAPPER_SCRIPT, 'utf8'),
    );

    // 4. Issue narrow read-only secret grant (single environment + optional in-memory GitHub read token) & explicit SSH aliases.
    if (runtime.secret_environment || (runtime.github_read && githubToken)) {
      const issued = secretAccess.issue({
        store,
        repository: req.repositoryId,
        task: `board-ext:${runId}`,
        trusted: true,
        live: () => runActive,
        allowedEnvironments: runtime.secret_environment ? [runtime.secret_environment] : [],
        allowAdd: false,
        ...(runtime.github_read && githubToken
          ? {
              ephemeralEnvironment: {
                name: EPHEMERAL_GITHUB_SECRET_ENV,
                variables: { GITHUB_TOKEN: githubToken },
              },
            }
          : {}),
      });
      secretGrant = { payload: issued.payload as unknown as Json, close: issued.close };
    }
    if (runtime.ssh_target_aliases.length > 0) {
      const issued = sshAccess.issue({
        store,
        repository: req.repositoryId,
        task: `board-ext:${runId}`,
        trusted: true,
        live: () => runActive,
        allowedAliases: runtime.ssh_target_aliases,
      });
      if (issued) sshGrant = { payload: issued.payload as unknown as Json, close: issued.close };
    }

    // 5. Execute the deterministic collection script on the project computer.
    const timeoutMs = runtime.timeout_seconds * 1000;
    const cmdResult = await execRunner(
      deps.manager,
      req.repositoryId,
      generation,
      {
        type: 'workspace_command',
        workspace_id: workspaceId,
        command: 'node ../context/_runner/run.mjs',
        timeout_ms: timeoutMs,
        keep_background: false,
      },
      {
        timeoutMs: timeoutMs + 60_000,
        ssh: sshGrant?.payload,
        secrets: secretGrant?.payload,
      },
    );
    logExcerpt = clipLogExcerpt(String(cmdResult?.output ?? ''), redactor);

    if (cmdResult?.timed_out) {
      return finishRun({
        status: 'failed',
        logExcerpt,
        errorCode: 'board_extension_timeout',
        errorMessage: `Collection script timed out after ${runtime.timeout_seconds}s.`,
      });
    }
    const exitCode = Number(cmdResult?.exit_code ?? cmdResult?.code ?? -1);
    if (exitCode !== 0) {
      const marker = parseRunnerErrorMarker(String(cmdResult?.output ?? ''));
      const isRejected = marker && marker.code.startsWith('board_output_');
      return finishRun({
        status: isRejected ? 'rejected' : 'failed',
        logExcerpt,
        errorCode: marker?.code || 'board_extension_command_failed',
        errorMessage: marker
          ? redactor.text(marker.detail || marker.code)
          : `Collection script exited with code ${exitCode}.`,
      });
    }

    // 6. Retrieve verified manifest and stream output/state files back to control plane with defense-in-depth limits.
    const manifestBytes = await downloadExportedFile(
      deps.manager,
      req.repositoryId,
      generation,
      workspaceId,
      '../context/_runner/manifest.json',
      4 * 1024 * 1024,
    );
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as {
      out?: Array<{ path: string; size: number }>;
      state?: Array<{ path: string; size: number }>;
    };
    const rawOutList = Array.isArray(manifest.out) ? manifest.out : [];
    const rawStateList = req.mode === 'publish' && Array.isArray(manifest.state) ? manifest.state : [];
    if (rawOutList.length > BOARD_EXTENSION_LIMITS.max_output_files) {
      return finishRun({
        status: 'rejected',
        logExcerpt,
        errorCode: 'board_output_file_limit_exceeded',
        errorMessage: `Output file count ${rawOutList.length} exceeds limit ${BOARD_EXTENSION_LIMITS.max_output_files}.`,
      });
    }

    const outFiles: CollectedBoardFile[] = [];
    let totalOutBytes = 0;
    for (const item of rawOutList) {
      const checked = validateBoardRelativePath(item?.path, { forbidHidden: true });
      if (!checked.ok) {
        return finishRun({
          status: 'rejected',
          logExcerpt,
          errorCode: checked.code,
          errorMessage: checked.reason,
        });
      }
      const expectedSize = Number(item?.size ?? 0);
      if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > MAX_SINGLE_EXPORT_BYTES) {
        return finishRun({
          status: 'rejected',
          logExcerpt,
          errorCode: 'board_output_file_too_large',
          errorMessage: `Invalid output file size for ${checked.path}.`,
        });
      }
      const bytes = expectedSize === 0
        ? Buffer.alloc(0)
        : await downloadExportedFile(
            deps.manager,
            req.repositoryId,
            generation,
            workspaceId,
            `../context/out/${checked.path}`,
            Math.min(runtime.max_output_bytes, MAX_SINGLE_EXPORT_BYTES),
          );
      totalOutBytes += bytes.length;
      if (totalOutBytes > runtime.max_output_bytes) {
        return finishRun({
          status: 'rejected',
          logExcerpt,
          errorCode: 'board_output_size_limit_exceeded',
          errorMessage: `Total output size exceeds limit (${runtime.max_output_bytes} bytes).`,
        });
      }
      outFiles.push({ path: checked.path, bytes });
    }

    const stateFiles: CollectedBoardFile[] = [];
    if (req.mode === 'publish') {
      if (rawStateList.length > BOARD_EXTENSION_LIMITS.max_state_files) {
        return finishRun({
          status: 'rejected',
          logExcerpt,
          errorCode: 'board_state_file_limit_exceeded',
          errorMessage: `State file count ${rawStateList.length} exceeds limit ${BOARD_EXTENSION_LIMITS.max_state_files}.`,
        });
      }
      let totalStateBytes = 0;
      for (const item of rawStateList) {
        const checked = validateBoardRelativePath(item?.path, { forbidHidden: false });
        if (!checked.ok) {
          return finishRun({
            status: 'rejected',
            logExcerpt,
            errorCode: checked.code,
            errorMessage: checked.reason,
          });
        }
        const expectedSize = Number(item?.size ?? 0);
        if (!Number.isSafeInteger(expectedSize) || expectedSize < 0 || expectedSize > MAX_SINGLE_EXPORT_BYTES) {
          return finishRun({
            status: 'rejected',
            logExcerpt,
            errorCode: 'board_state_file_too_large',
            errorMessage: `Invalid state file size for ${checked.path}.`,
          });
        }
        const bytes = expectedSize === 0
          ? Buffer.alloc(0)
          : await downloadExportedFile(
              deps.manager,
              req.repositoryId,
              generation,
              workspaceId,
              `../context/state/${checked.path}`,
              Math.min(BOARD_EXTENSION_LIMITS.max_state_bytes, MAX_SINGLE_EXPORT_BYTES),
            );
        totalStateBytes += bytes.length;
        if (totalStateBytes > BOARD_EXTENSION_LIMITS.max_state_bytes) {
          return finishRun({
            status: 'rejected',
            logExcerpt,
            errorCode: 'board_state_size_limit_exceeded',
            errorMessage: `Total state size exceeds limit (${BOARD_EXTENSION_LIMITS.max_state_bytes} bytes).`,
          });
        }
        stateFiles.push({ path: checked.path, bytes });
      }
    }

    // 6b. Enforce data/ vs apps/ content-type isolation and strict extension allowlists (rejecting active web docs in data/,
    // archives like .zip/.tar.gz, and opaque binaries that cannot be fail-closed inspected).
    const hasIndependentOrigin = Boolean(independentBoardOrigin(store));
    const dataOutFiles: CollectedBoardFile[] = [];
    for (const file of outFiles) {
      if (file.path.startsWith('pages/')) {
        if (!hasIndependentOrigin) {
          return finishRun({
            status: 'rejected',
            outputBytes: totalOutBytes,
            outputFiles: outFiles.length,
            logExcerpt,
            errorCode: 'board_origin_required_for_custom_app',
            errorMessage: 'Publishing HTML/sub-page assets under pages/ requires an independent public-board origin.',
          });
        }
        continue;
      }
      const extLower = extname(file.path).toLowerCase();
      if (ACTIVE_WEB_CONTENT_EXTENSIONS.has(extLower)) {
        return finishRun({
          status: 'rejected',
          outputBytes: totalOutBytes,
          outputFiles: outFiles.length,
          logExcerpt,
          errorCode: 'board_output_active_content_blocked',
          errorMessage: `Active web file ${file.path} is not allowed under $BOARD_OUT_DIR root (place HTML reports under pages/ on an independent board origin).`,
        });
      }
      if (!ALLOWED_DATA_EXT_OUTPUT_EXTENSIONS.has(extLower)) {
        return finishRun({
          status: 'rejected',
          outputBytes: totalOutBytes,
          outputFiles: outFiles.length,
          logExcerpt,
          errorCode: 'board_output_unsupported_file_type',
          errorMessage: `Unsupported public data file type for ${file.path} (archives and arbitrary binary files are not allowed).`,
        });
      }
      dataOutFiles.push(file);
    }

    const appFiles = (renderMode === 'custom_app' || outFiles.some(f => f.path.startsWith('pages/')))
      ? buildAppFilesFromBundle(renderMode === 'custom_app' ? bundleFiles : [], outFiles)
      : [];
    for (const file of appFiles) {
      if (!ALLOWED_APP_OUTPUT_EXTENSIONS.has(extname(file.path).toLowerCase())) {
        return finishRun({
          status: 'rejected',
          outputBytes: totalOutBytes,
          outputFiles: outFiles.length,
          logExcerpt,
          errorCode: 'board_output_unsupported_file_type',
          errorMessage: `Unsupported public app asset file type for ${file.path} (archives and arbitrary binary files are not allowed).`,
        });
      }
    }
    const redactorValues = [...redactor.values];

    // 7. Fail-closed security scan on ALL public output files and custom_app static assets.
    for (const file of [...dataOutFiles, ...appFiles]) {
      const violation = scanPublicBoardBuffer(file.bytes, file.path, redactorValues);
      if (violation) {
        return finishRun({
          status: 'rejected',
          outputBytes: totalOutBytes,
          outputFiles: outFiles.length,
          logExcerpt,
          errorCode: violation.code,
          errorMessage: `Blocked output file ${violation.file} (${violation.reason}).`,
        });
      }
    }

    // 8. Validate JSON syntax on all .json output files and validate launchpad.board-tab/v1 in declarative mode.
    let parsedTabDoc: unknown = null;
    for (const file of outFiles) {
      if (!file.path.endsWith('.json')) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(file.bytes.toString('utf8'));
      } catch {
        return finishRun({
          status: 'rejected',
          outputBytes: totalOutBytes,
          outputFiles: outFiles.length,
          logExcerpt,
          errorCode: 'board_output_invalid_json',
          errorMessage: `Output file ${file.path} is not valid JSON.`,
        });
      }
      if (file.path === 'tab.json') parsedTabDoc = parsed;
    }

    let tabValidation: ReturnType<typeof validateBoardTabDocument> | null = null;
    if (renderMode === 'declarative') {
      if (parsedTabDoc === null) {
        return finishRun({
          status: 'rejected',
          outputBytes: totalOutBytes,
          outputFiles: outFiles.length,
          logExcerpt,
          errorCode: 'board_tab_missing',
          errorMessage: 'Declarative extension must write $BOARD_OUT_DIR/tab.json.',
        });
      }
      tabValidation = validateBoardTabDocument(parsedTabDoc);
      if (!tabValidation.ok) {
        const preview = buildDryRunPreview(renderMode, outFiles, appFiles, redactor, tabValidation, null);
        return finishRun({
          status: 'rejected',
          outputBytes: totalOutBytes,
          outputFiles: outFiles.length,
          logExcerpt,
          preview,
          errorCode: 'board_tab_schema_invalid',
          errorMessage: tabValidation.errors.slice(0, 3).map(e => `${e.path}: ${e.message}`).join('; ').slice(0, 500),
        });
      }
    } else if (renderMode === 'custom_app') {
      if (!appFiles.some(f => f.path === 'index.html')) {
        return finishRun({
          status: 'rejected',
          outputBytes: totalOutBytes,
          outputFiles: outFiles.length,
          logExcerpt,
          errorCode: 'board_custom_app_index_missing',
          errorMessage: 'Custom app extension must include app/index.html.',
        });
      }
    }

    // 9. Dry-run returns sanitized preview & diagnostics without mutating active_path or persisted state.
    if (req.mode === 'dry_run') {
      const preview = buildDryRunPreview(renderMode, outFiles, appFiles, redactor, tabValidation, parsedTabDoc);
      return finishRun({
        status: 'succeeded',
        outputBytes: totalOutBytes,
        outputFiles: outFiles.length,
        logExcerpt,
        preview,
      });
    }

    // 10. Publish mode: atomically persist private state and merge into live board snapshot.
    const finishedAt = deps.now();
    await deps.publishOutputs({
      accountId,
      repositoryId: req.repositoryId,
      extensionId: ext.id,
      expectedVersion: targetVersionNumber,
      fullName,
      slug: ext.slug,
      renderMode,
      outFiles: dataOutFiles,
      appFiles,
      stateFiles,
      redactorValues,
      finishedAt,
    });

    return finishRun({
      status: 'succeeded',
      outputBytes: totalOutBytes,
      outputFiles: outFiles.length,
      logExcerpt,
    });
  } catch (err) {
    const code = typeof (err as any)?.code === 'string' && String((err as any).code).startsWith('board_output_')
      ? String((err as any).code)
      : typeof (err as any)?.runnerCode === 'string'
        ? String((err as any).runnerCode)
        : 'board_extension_run_failed';
    const status: BoardExtensionRunStatus = code.startsWith('board_output_') ? 'rejected' : 'failed';
    const message = redactor.text(err instanceof Error ? err.message : String(err)).slice(0, 500);
    return finishRun({
      status,
      logExcerpt,
      errorCode: code,
      errorMessage: message,
    });
  } finally {
    runActive = false;
    try { secretGrant?.close(); } catch {}
    try { sshGrant?.close(); } catch {}
    if (githubToken && githubIsApp) {
      await revokeInstallationToken(deps.apiUrl, githubToken).catch(() => false);
    }
    if (workspaceCreated) {
      await execRunner(deps.manager, req.repositoryId, generation, {
        type: 'reap',
        workspace_id: workspaceId,
      }, { timeoutMs: 20_000 }).catch(() => {});
      await execRunner(deps.manager, req.repositoryId, generation, {
        type: 'tasks_remove',
        entries: [{ name: workspaceId, active_at: Number.MAX_SAFE_INTEGER }],
      }, { timeoutMs: 30_000 }).catch(() => {});
    }
  }
}
