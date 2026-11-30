import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { fail, type Json } from '../core/security.js';

export interface RelayPlatformSpec {
  readonly platform: RelayPlatform;
  readonly os: 'linux' | 'darwin' | 'windows';
  readonly arch: 'amd64' | 'arm64';
  readonly label: string;
  readonly filename: string;
  readonly ext: '' | '.exe';
}

export const RELAY_PLATFORMS = Object.freeze([
  {
    platform: 'linux-amd64',
    os: 'linux',
    arch: 'amd64',
    label: 'Linux (x86_64 / amd64)',
    filename: 'bot-ssh-relay-linux-amd64',
    ext: '',
  },
  {
    platform: 'linux-arm64',
    os: 'linux',
    arch: 'arm64',
    label: 'Linux (ARM64 / aarch64)',
    filename: 'bot-ssh-relay-linux-arm64',
    ext: '',
  },
  {
    platform: 'darwin-amd64',
    os: 'darwin',
    arch: 'amd64',
    label: 'macOS (Intel / amd64)',
    filename: 'bot-ssh-relay-darwin-amd64',
    ext: '',
  },
  {
    platform: 'darwin-arm64',
    os: 'darwin',
    arch: 'arm64',
    label: 'macOS (Apple Silicon / arm64)',
    filename: 'bot-ssh-relay-darwin-arm64',
    ext: '',
  },
  {
    platform: 'windows-amd64',
    os: 'windows',
    arch: 'amd64',
    label: 'Windows (x86_64 / amd64)',
    filename: 'bot-ssh-relay-windows-amd64.exe',
    ext: '.exe',
  },
] as const);

export type RelayPlatform = (typeof RELAY_PLATFORMS)[number]['platform'];

const PLATFORM_MAP = new Map<string, RelayPlatformSpec>(
  RELAY_PLATFORMS.map(spec => [spec.platform, spec]),
);

export interface RelayBinaryInfo {
  platform: RelayPlatform;
  os: 'linux' | 'darwin' | 'windows';
  arch: 'amd64' | 'arm64';
  label: string;
  filename: string;
  available: boolean;
  size: number | null;
  sha256: string | null;
  download_url: string;
}

export interface RelayBinariesCatalog {
  available: boolean;
  version: string | null;
  built_at: string | null;
  checksums_url: string;
  binaries: RelayBinaryInfo[];
}

export function resolveRelayBinariesDir(override?: string): string {
  const candidate = override?.trim() || process.env.BOT_RELAY_BINARIES_DIR?.trim();
  if (candidate) return resolve(candidate);
  return resolve(import.meta.dirname, '../../relay-bin');
}

function shellQuotePosix(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function shellQuotePowerShell(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

export interface RelayCommandOptions {
  origin?: string | null;
  nodeId?: string | null;
  background?: boolean;
  logFile?: string | null;
  defaultLogFile?: boolean;
  allowTargets?: readonly string[];
  addAllowTargets?: readonly string[];
  clearAllowTargets?: boolean;
  allowCidrs?: readonly string[];
  clearAllowCidrs?: boolean;
  noDefaultLoopback?: boolean;
  explicitLoopback?: boolean;
  applyPolicy?: boolean;
}

export interface RelayControlCommands {
  start: string;
  status: string;
  logs: string;
  restart: string;
  stop: string;
}

function safeNodeSlug(nodeId?: string | null): string | null {
  const raw = typeof nodeId === 'string' ? nodeId.trim() : '';
  return raw && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw) ? raw : null;
}

export function defaultRelayStatePath(platform: RelayPlatform, nodeId?: string | null): string {
  const slug = safeNodeSlug(nodeId);
  if (platform === 'windows-amd64') {
    return slug ? `~\\.bot-ssh-relay\\nodes\\${slug}\\state.json` : '~\\.bot-ssh-relay\\state.json';
  }
  return slug ? `~/.bot-ssh-relay/nodes/${slug}/state.json` : '~/.bot-ssh-relay/state.json';
}

export function defaultRelayWindowsBinaryDir(nodeId?: string | null): string {
  const slug = safeNodeSlug(nodeId);
  return slug ? `$HOME\\.bot-ssh-relay\\nodes\\${slug}` : '$HOME\\.bot-ssh-relay';
}

export function defaultRelayWindowsBinaryPath(nodeId?: string | null): string {
  return `${defaultRelayWindowsBinaryDir(nodeId)}\\bot-ssh-relay.exe`;
}

export function defaultRelayLogPath(platform: RelayPlatform, nodeId?: string | null): string {
  const slug = safeNodeSlug(nodeId);
  if (platform === 'windows-amd64') {
    return slug ? `~\\.bot-ssh-relay\\nodes\\${slug}\\relay.log` : '~\\.bot-ssh-relay\\relay.log';
  }
  return slug ? `~/.bot-ssh-relay/nodes/${slug}/relay.log` : '~/.bot-ssh-relay/relay.log';
}

function buildRelayPolicyFlags(platform: RelayPlatform, options: RelayCommandOptions = {}): string[] {
  const quote = platform === 'windows-amd64' ? shellQuotePowerShell : shellQuotePosix;
  const parts: string[] = [];

  if (options.defaultLogFile) {
    parts.push('--default-log-file');
  } else {
    // Only pass --log-file when explicitly customized; otherwise `bot-ssh-relay` automatically
    // preserves any saved LogFile from state.json or falls back to DefaultLogPath(statePath).
    const logFile = typeof options.logFile === 'string' && options.logFile.trim()
      ? options.logFile.trim()
      : '';
    if (logFile) {
      parts.push(`--log-file ${quote(logFile)}`);
    }
  }
  if (options.clearAllowTargets) {
    parts.push('--clear-allow-targets');
  }
  if (Array.isArray(options.allowTargets)) {
    for (const target of options.allowTargets) {
      const trimmed = String(target || '').trim();
      if (trimmed) parts.push(`--allow-target ${quote(trimmed)}`);
    }
  }
  if (Array.isArray(options.addAllowTargets)) {
    for (const target of options.addAllowTargets) {
      const trimmed = String(target || '').trim();
      if (trimmed) parts.push(`--add-allow-target ${quote(trimmed)}`);
    }
  }
  if (options.clearAllowCidrs) {
    parts.push('--clear-allow-cidrs');
  }
  if (Array.isArray(options.allowCidrs)) {
    for (const cidr of options.allowCidrs) {
      const trimmed = String(cidr || '').trim();
      if (trimmed) parts.push(`--allow-cidr ${quote(trimmed)}`);
    }
  }
  if (options.noDefaultLoopback) {
    parts.push('--no-default-loopback');
  } else if (options.explicitLoopback) {
    parts.push('--no-default-loopback=false');
  }
  return parts;
}

function buildRelayExtraFlags(platform: RelayPlatform, options: RelayCommandOptions = {}): string {
  const quote = platform === 'windows-amd64' ? shellQuotePowerShell : shellQuotePosix;
  const statePath = defaultRelayStatePath(platform, options.nodeId);
  return [`--state ${quote(statePath)}`, ...buildRelayPolicyFlags(platform, options)].join(' ');
}

/**
 * Generates ready-to-run lifecycle management commands (start/status/logs/restart/stop)
 * for an already-installed `bot-ssh-relay` binary.
 * Always passes `--center` when `options.origin` is known so stale `BOT_CENTER_URL` env vars
 * cannot interfere; omits policy/log flags unless `options.applyPolicy` is set so reconnects
 * preserve `state.json`.
 */
export function buildRelayControlCommands(
  platform: RelayPlatform,
  options: RelayCommandOptions = {},
): RelayControlCommands {
  const quote = platform === 'windows-amd64' ? shellQuotePowerShell : shellQuotePosix;
  const statePath = defaultRelayStatePath(platform, options.nodeId);
  const cleanOrigin = typeof options.origin === 'string' && options.origin.trim()
    ? stripTrailingSlashes(options.origin.trim())
    : '';
  const centerPart = cleanOrigin ? ` --center ${quote(cleanOrigin)}` : '';
  const customLogFile = !options.defaultLogFile && typeof options.logFile === 'string' && options.logFile.trim()
    ? options.logFile.trim()
    : '';
  const policyParts = options.applyPolicy ? buildRelayPolicyFlags(platform, options) : [];
  const policySuffix = policyParts.length ? ` ${policyParts.join(' ')}` : '';
  const logSuffix = customLogFile ? ` --log-file ${quote(customLogFile)}` : '';

  const bin = platform === 'windows-amd64'
    ? `& "${defaultRelayWindowsBinaryPath(options.nodeId)}"`
    : '"$HOME/.bot-ssh-relay/bot-ssh-relay"';
  const stateArg = `--state ${quote(statePath)}`;
  return {
    start: `${bin} start${centerPart} ${stateArg}${policySuffix}`,
    status: `${bin} status ${stateArg}`,
    logs: `${bin} logs ${stateArg}${logSuffix} -n 50`,
    restart: `${bin} restart${centerPart} ${stateArg}${policySuffix}`,
    stop: `${bin} stop ${stateArg}`,
  };
}

/**
 * Generates a ready-to-paste one-line download + SHA-256 verification + start/run command for `bot-ssh-relay`.
 * Returns `null` when no real pairing token is provided (never emits placeholder tokens).
 * Defaults to background daemon mode (`start`) with a dedicated rotating log file and passes the one-time
 * pairing token via `BOT_NODE_PAIRING_TOKEN` (never `--token` argv) to keep it out of `ps`.
 */
export function buildRelayCommand(
  origin: string,
  platform: RelayPlatform,
  pairingToken: string | null,
  sha256?: string | null,
  options: RelayCommandOptions = {},
): string | null {
  const tok = pairingToken && pairingToken.trim() ? pairingToken.trim() : null;
  if (!tok) return null;
  const cleanOrigin = stripTrailingSlashes(String(origin || 'https://<your-control-plane>').trim());
  const downloadUrl = `${cleanOrigin}/relay/download/${platform}`;
  const checksumsUrl = `${cleanOrigin}/relay/checksums.txt`;
  const filename = PLATFORM_MAP.get(platform)?.filename ?? `bot-ssh-relay-${platform}`;
  const pinnedSha = typeof sha256 === 'string' && /^[a-f0-9]{64}$/i.test(sha256.trim()) ? sha256.trim().toLowerCase() : null;
  const subcmd = options.background === false ? 'run' : 'start';
  const extraFlags = buildRelayExtraFlags(platform, options);
  const statePath = defaultRelayStatePath(platform, options.nodeId);

  if (platform === 'windows-amd64') {
    const winDir = defaultRelayWindowsBinaryDir(options.nodeId);
    const hasNodeDir = Boolean(safeNodeSlug(options.nodeId));
    const stopLegacy = hasNodeDir
      ? ` elseif (Test-Path "$HOME\\.bot-ssh-relay\\bot-ssh-relay.exe") { try { & "$HOME\\.bot-ssh-relay\\bot-ssh-relay.exe" stop --state ${shellQuotePowerShell(statePath)} | Out-Null } catch {} }`
      : '';
    const verifyExpr = pinnedSha
      ? `if ((Get-FileHash $tmp -Algorithm SHA256).Hash -ine ${shellQuotePowerShell(pinnedSha)}) { Remove-Item $tmp -ErrorAction SilentlyContinue; throw 'SHA-256 mismatch' }`
      : `$h=((irm ${shellQuotePowerShell(checksumsUrl)}) -split "\`n" | Where-Object { $_ -match 'bot-ssh-relay-windows-amd64\\.exe$' } | Select-Object -First 1) -replace '\\s+.*',''; if (-not $h -or (Get-FileHash $tmp -Algorithm SHA256).Hash -ine $h) { Remove-Item $tmp -ErrorAction SilentlyContinue; throw 'SHA-256 mismatch' }`;
    return `$d="${winDir}"; New-Item -ItemType Directory -Force -Path $d | Out-Null; $tmp="$d\\bot-ssh-relay.exe.tmp"; $bin="$d\\bot-ssh-relay.exe"; irm ${shellQuotePowerShell(downloadUrl)} -OutFile $tmp; ${verifyExpr}; if (Test-Path $bin) { try { & $bin stop --state ${shellQuotePowerShell(statePath)} | Out-Null } catch {} }${stopLegacy}; Move-Item -Force $tmp $bin; $env:BOT_NODE_PAIRING_TOKEN=${shellQuotePowerShell(tok)}; try { & $bin ${subcmd} --center ${shellQuotePowerShell(cleanOrigin)} ${extraFlags} } finally { Remove-Item Env:BOT_NODE_PAIRING_TOKEN -ErrorAction SilentlyContinue }`;
  }
  const verifyCmd = pinnedSha
    ? `printf '%s  %s\\n' ${shellQuotePosix(pinnedSha)} "$HOME/.bot-ssh-relay/bot-ssh-relay.tmp" | (command -v sha256sum >/dev/null 2>&1 && sha256sum -c - || shasum -a 256 -c -)`
    : `SHA="$(curl -fsSL ${shellQuotePosix(checksumsUrl)} | awk -v f=${shellQuotePosix(filename)} '$2==f{print $1; exit}')" && [ -n "$SHA" ] && printf '%s  %s\\n' "$SHA" "$HOME/.bot-ssh-relay/bot-ssh-relay.tmp" | (command -v sha256sum >/dev/null 2>&1 && sha256sum -c - || shasum -a 256 -c -)` ;
  return `mkdir -p "$HOME/.bot-ssh-relay" && curl -fsSL ${shellQuotePosix(downloadUrl)} -o "$HOME/.bot-ssh-relay/bot-ssh-relay.tmp" && ${verifyCmd} && chmod +x "$HOME/.bot-ssh-relay/bot-ssh-relay.tmp" && mv -f "$HOME/.bot-ssh-relay/bot-ssh-relay.tmp" "$HOME/.bot-ssh-relay/bot-ssh-relay" && BOT_NODE_PAIRING_TOKEN=${shellQuotePosix(tok)} "$HOME/.bot-ssh-relay/bot-ssh-relay" ${subcmd} --center ${shellQuotePosix(cleanOrigin)} ${extraFlags}`;
}

export function buildRelayCommands(
  origin: string,
  pairingToken: string | null,
  checksums?: Partial<Record<RelayPlatform, string | null>>,
  options: RelayCommandOptions = {},
): Record<RelayPlatform, string> | null {
  if (!pairingToken || !pairingToken.trim()) return null;
  const out = {} as Record<RelayPlatform, string>;
  for (const spec of RELAY_PLATFORMS) {
    const cmd = buildRelayCommand(origin, spec.platform, pairingToken, checksums?.[spec.platform] ?? null, options);
    if (!cmd) return null;
    out[spec.platform] = cmd;
  }
  return out;
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

interface ManifestData {
  version: string | null;
  built_at: string | null;
  entries: Map<string, { size: number; sha256: string }>;
}

/**
 * Serves pre-built static `bot-ssh-relay` binaries over the unified business listener with strict platform allowlisting,
 * streaming reads, and cached SHA-256 verification.
 */
export class RelayBinariesService {
  private readonly hashCache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();

  constructor(readonly directory: string = resolveRelayBinariesDir()) {}

  private async readManifest(): Promise<ManifestData> {
    const empty: ManifestData = { version: null, built_at: null, entries: new Map() };
    const manifestPath = join(this.directory, 'manifest.json');
    try {
      const st = await lstat(manifestPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 256 * 1024) return empty;
      const parsed = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
      const entries = new Map<string, { size: number; sha256: string }>();
      if (Array.isArray(parsed.binaries)) {
        for (const item of parsed.binaries) {
          if (
            item &&
            typeof item === 'object' &&
            typeof item.platform === 'string' &&
            PLATFORM_MAP.has(item.platform) &&
            typeof item.size === 'number' &&
            Number.isSafeInteger(item.size) &&
            item.size >= 0 &&
            typeof item.sha256 === 'string' &&
            /^[a-f0-9]{64}$/i.test(item.sha256)
          ) {
            entries.set(item.platform, { size: item.size, sha256: item.sha256.toLowerCase() });
          }
        }
      }
      return {
        version: typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null,
        built_at: typeof parsed.built_at === 'string' && parsed.built_at.trim() ? parsed.built_at.trim() : null,
        entries,
      };
    } catch {
      return empty;
    }
  }

  private async statBinary(spec: RelayPlatformSpec, manifest: ManifestData): Promise<RelayBinaryInfo> {
    const filePath = join(this.directory, spec.filename);
    const downloadUrl = `/relay/download/${spec.platform}`;
    try {
      const st = await lstat(filePath);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) {
        return {
          platform: spec.platform,
          os: spec.os,
          arch: spec.arch,
          label: spec.label,
          filename: spec.filename,
          available: false,
          size: null,
          sha256: null,
          download_url: downloadUrl,
        };
      }
      let sha256: string;
      const cached = this.hashCache.get(spec.filename);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        sha256 = cached.sha256;
      } else {
        const fromManifest = manifest.entries.get(spec.platform);
        if (fromManifest && fromManifest.size === st.size) {
          sha256 = fromManifest.sha256;
        } else {
          sha256 = await computeFileSha256(filePath);
        }
        this.hashCache.set(spec.filename, { mtimeMs: st.mtimeMs, size: st.size, sha256 });
      }
      return {
        platform: spec.platform,
        os: spec.os,
        arch: spec.arch,
        label: spec.label,
        filename: spec.filename,
        available: true,
        size: st.size,
        sha256,
        download_url: downloadUrl,
      };
    } catch {
      this.hashCache.delete(spec.filename);
      return {
        platform: spec.platform,
        os: spec.os,
        arch: spec.arch,
        label: spec.label,
        filename: spec.filename,
        available: false,
        size: null,
        sha256: null,
        download_url: downloadUrl,
      };
    }
  }

  async list(): Promise<RelayBinariesCatalog> {
    const manifest = await this.readManifest();
    const binaries = await Promise.all(RELAY_PLATFORMS.map(spec => this.statBinary(spec, manifest)));
    return {
      available: binaries.some(item => item.available),
      version: manifest.version,
      built_at: manifest.built_at,
      checksums_url: '/relay/checksums.txt',
      binaries,
    };
  }

  /**
   * Serves public unauthenticated `GET`/`HEAD` requests for `/relay/download/<platform>` and `/relay/checksums.txt`.
   * Contains no credentials; strict 5-platform allowlist prevents path traversal.
   */
  async handlePublicHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    if (path !== '/relay/checksums.txt' && !path.startsWith('/relay/download/')) {
      return false;
    }
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      fail(405, 'method_not_allowed');
    }

    if (path === '/relay/checksums.txt') {
      const catalog = await this.list();
      const lines = catalog.binaries
        .filter(item => item.available && item.sha256)
        .map(item => `${item.sha256}  ${item.filename}`);
      if (!lines.length) fail(404, 'relay_binary_not_found');
      const payload = Buffer.from(lines.join('\n') + '\n', 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': String(payload.length),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      if (method === 'HEAD') res.end();
      else res.end(payload);
      return true;
    }

    // Strict allowlist match — never pass arbitrary path segments to filesystem APIs.
    const rawPlatform = path.slice('/relay/download/'.length);
    const spec = PLATFORM_MAP.get(rawPlatform);
    if (!spec) {
      return fail(404, 'not_found');
    }

    const filePath = join(this.directory, spec.filename);
    let size: number;
    try {
      const st = await lstat(filePath);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) {
        return fail(404, 'relay_binary_not_found');
      }
      size = st.size;
    } catch (err) {
      if ((err as { status?: number })?.status) throw err;
      return fail(404, 'relay_binary_not_found');
    }

    // Disable timeouts so slow clients downloading multi-MB binaries are never interrupted at 30s.
    req.setTimeout(0);
    res.setTimeout(0);
    req.socket?.setTimeout(0);

    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${spec.filename}"`,
      'Content-Length': String(size),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    if (method === 'HEAD') {
      res.end();
      return true;
    }

    await new Promise<void>((resolveStream, rejectStream) => {
      const stream = createReadStream(filePath);
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        res.off('close', onClose);
        res.off('finish', onFinish);
        res.off('error', onResError);
        stream.off('error', onStreamError);
        if (err) {
          stream.destroy();
          rejectStream(err);
        } else {
          resolveStream();
        }
      };
      const onFinish = () => finish();
      const onClose = () => {
        stream.destroy();
        finish();
      };
      const onResError = () => {
        stream.destroy();
        finish();
      };
      const onStreamError = (err: Error) => {
        if (!res.destroyed) res.destroy();
        finish(err);
      };
      res.once('finish', onFinish);
      res.once('close', onClose);
      res.once('error', onResError);
      stream.once('error', onStreamError);
      stream.pipe(res);
    });
    return true;
  }

  async toApiJson(): Promise<Json> {
    return (await this.list()) as unknown as Json;
  }
}
