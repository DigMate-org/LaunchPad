import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { fail, type Json } from '../core/security.js';
import { findRelayPlatform, RELAY_PLATFORMS, type RelayPlatform, type RelayPlatformSpec } from './relay-commands.js';

export {
  RELAY_PLATFORMS,
  buildRelayCommand,
  buildRelayCommands,
  buildRelayControlCommands,
  defaultRelayLogPath,
  defaultRelayStatePath,
  defaultRelayWindowsBinaryDir,
  defaultRelayWindowsBinaryPath,
  type RelayCommandOptions,
  type RelayControlCommands,
  type RelayPlatform,
  type RelayPlatformSpec,
} from './relay-commands.js';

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
            findRelayPlatform(item.platform) !== undefined &&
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
    const spec = findRelayPlatform(rawPlatform);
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
