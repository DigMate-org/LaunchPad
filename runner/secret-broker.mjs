import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { chmodSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { peerCredentials, processStat } from './ssh-agent.mjs';
import { SECRET_AGENT_SOCKET, validSecretGrant } from './secret-config.mjs';

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_GITHUB_RESPONSE_BYTES = 48 * 1024 * 1024;
const ALLOWED_ROUTES = new Set([
  '/v1/secrets/list',
  '/v1/secrets/get',
  '/v1/secrets/env',
  '/v1/secrets/add',
]);
const GITHUB_PROXY_METHODS = new Set(['GET', 'HEAD', 'POST']);
const GITHUB_PROXY_RESP_HEADERS = [
  'content-type',
  'etag',
  'last-modified',
  'link',
  'location',
  'cache-control',
  'vary',
  'retry-after',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-used',
  'x-ratelimit-reset',
  'x-ratelimit-resource',
  'x-github-request-id',
];

function upstreamOptions(upstream, path, secret, contentLength) {
  const target = upstream.socketPath
    ? { socketPath: upstream.socketPath }
    : (() => {
      const url = new URL(upstream.url);
      return { host: url.hostname, port: Number(url.port) };
    })();
  return {
    ...target,
    path,
    method: 'POST',
    timeout: 20_000,
    headers: {
      authorization: `Bearer ${secret}`,
      'content-type': 'application/json',
      'content-length': contentLength,
    },
  };
}

function forwardGithubUpstream(upstream, method, path, reqHeaders, bodyBuf) {
  return new Promise(resolve => {
    const target = upstream.socketPath
      ? { socketPath: upstream.socketPath }
      : (() => {
        const url = new URL(upstream.url);
        return { host: url.hostname, port: Number(url.port) };
      })();
    const headers = {};
    if (typeof reqHeaders.authorization === 'string') headers.authorization = reqHeaders.authorization;
    if (typeof reqHeaders.accept === 'string') headers.accept = reqHeaders.accept;
    if (typeof reqHeaders['content-type'] === 'string') headers['content-type'] = reqHeaders['content-type'];
    if (typeof reqHeaders['if-none-match'] === 'string') headers['if-none-match'] = reqHeaders['if-none-match'];
    if (typeof reqHeaders['if-modified-since'] === 'string') headers['if-modified-since'] = reqHeaders['if-modified-since'];
    if (typeof reqHeaders['x-bot-github-proxy-origin'] === 'string') headers['x-bot-github-proxy-origin'] = reqHeaders['x-bot-github-proxy-origin'];
    if (bodyBuf.length > 0) headers['content-length'] = bodyBuf.length;

    const req = httpRequest({ ...target, path, method, timeout: 65_000, headers }, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size <= MAX_GITHUB_RESPONSE_BYTES) chunks.push(chunk);
        else req.destroy();
      });
      res.on('end', () => {
        const outHeaders = {};
        for (const name of GITHUB_PROXY_RESP_HEADERS) {
          if (typeof res.headers[name] === 'string') outHeaders[name] = res.headers[name];
        }
        resolve({
          status: res.statusCode || 502,
          headers: outHeaders,
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', () => resolve({
        status: 503,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: Buffer.from(JSON.stringify({ ok: false, error: 'github_proxy_unavailable' })),
      }));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: Buffer.from(JSON.stringify({ ok: false, error: 'github_proxy_unavailable' })),
    }));
    if (bodyBuf.length > 0) req.end(bodyBuf);
    else req.end();
  });
}

function forwardUpstream(upstream, path, secret, bodyBuf) {
  return new Promise(resolve => {
    const req = httpRequest(upstreamOptions(upstream, path, secret, bodyBuf.length), res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size <= 4 * 1024 * 1024) chunks.push(chunk);
        else req.destroy();
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode || 502,
          body: Buffer.concat(chunks),
        });
      });
      res.on('error', () => resolve({
        status: 503,
        body: Buffer.from(JSON.stringify({ ok: false, error: 'secret_broker_unavailable' })),
      }));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({
      status: 503,
      body: Buffer.from(JSON.stringify({ ok: false, error: 'secret_broker_unavailable' })),
    }));
    req.end(bodyBuf);
  });
}

class SecretGrantEntry {
  constructor(payload) {
    this.key = createHash('sha256').update(payload.grant).digest('hex');
    this.update(payload);
  }
  update(payload) {
    this.secret = payload.grant;
    this.scope = payload.scope;
    this.defaultProject = payload.default_project ?? null;
  }
}

/**
 * Local in-container SecretBroker (#1464) running inside `runner/daemon.mjs`.
 * Listens on `/run/bot-runner/secret-agent.sock` (inside the manager-sealed runner dir), authenticates every
 * caller via Linux `SO_PEERCRED` + `/proc/<pid>/stat` ancestor-chain verification (supporting multi-level
 * subprocesses spawned by Pi / Claude Code / Codex / iCode / WorkSwarm while isolating concurrent tasks on
 * the same computer), and forwards `/v1/secrets/{list,get,env,add}` over `/run/model-gateway/gateway.sock`
 * using the caller's in-memory `rsec_...` grant. Zero secrets are ever written to disk.
 */
export class SecretBroker {
  constructor({
    socketPath = SECRET_AGENT_SOCKET,
    upstream = { socketPath: '/run/model-gateway/gateway.sock' },
    peer = peerCredentials,
    stat = processStat,
  } = {}) {
    this.socketPath = socketPath;
    this.upstream = upstream;
    this.peer = peer;
    this.stat = stat;
    this.groups = new Map(); // pgid -> registration of a group leader started by the daemon
    this.agents = new Map(); // pid -> registration of an agent process
    this.grants = new Map(); // sha256(secret) -> SecretGrantEntry
    this.socketPeers = new WeakMap(); // net.Socket -> Promise<{ pid, start } | null>
    this.server = null;
    this.sweeper = null;
  }

  async start() {
    if (Buffer.byteLength(this.socketPath) >= 104) throw new Error('secret_broker_socket_path_too_long');
    try { unlinkSync(this.socketPath); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    this.server = createHttpServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'secret_broker_error' }));
        }
      });
    });
    this.server.keepAliveTimeout = 5_000;
    this.server.headersTimeout = 15_000;
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.socketPath, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    chmodSync(this.socketPath, 0o660);
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
    return this;
  }

  async close() {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
    this.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      srv.closeAllConnections?.();
      await new Promise(resolve => srv.close(() => resolve()));
    }
    try { unlinkSync(this.socketPath); } catch {}
  }

  environment() {
    return { BOT_SECRET_BROKER: '1', BOT_SECRET_SOCK: this.socketPath };
  }

  register(pid, payload, kind = 'command', workspace = null) {
    let grant;
    try { grant = validSecretGrant(payload); } catch { return false; }
    const leader = this.stat(pid);
    if (!leader || leader.pgid !== pid) return false;
    const key = createHash('sha256').update(grant.grant).digest('hex');
    const shared = this.grants.get(key) ?? new SecretGrantEntry(grant);
    shared.update(grant);
    this.grants.set(key, shared);
    const registration = { pid, start: leader.start, grant: shared, kind, workspace };
    this.groups.set(pid, registration);
    if (kind === 'agent') this.agents.set(pid, registration);
    return true;
  }

  rearm(pid, payload, workspace) {
    let grant;
    try { grant = validSecretGrant(payload); } catch { return false; }
    const registration = this.agents.get(pid);
    if (!registration || !workspace || registration.workspace !== workspace || !this.alive(registration)) return false;
    const previous = registration.grant;
    const key = createHash('sha256').update(grant.grant).digest('hex');
    const shared = this.grants.get(key) ?? new SecretGrantEntry(grant);
    shared.update(grant);
    this.grants.set(key, shared);
    registration.grant = shared;
    if (previous !== shared) this.forget(previous);
    return true;
  }

  release(pid) {
    const registration = this.groups.get(pid);
    if (!registration) return;
    this.groups.delete(pid);
    if (this.agents.get(pid) === registration) this.agents.delete(pid);
    this.forget(registration.grant);
  }

  releaseWorkspace(workspace, { keepAgents = false } = {}) {
    if (!workspace) return;
    for (const registration of [...this.groups.values()]) {
      if (registration.workspace !== workspace) continue;
      if (keepAgents && this.agents.get(registration.pid) === registration) continue;
      this.release(registration.pid);
    }
  }

  clear() {
    this.groups.clear();
    this.agents.clear();
    this.grants.clear();
  }

  forget(grant) {
    if ([...this.groups.values()].some(row => row.grant === grant)) return;
    this.grants.delete(grant.key);
  }

  alive(registration) {
    return this.stat(registration.pid)?.start === registration.start;
  }

  sweep() {
    for (const registration of [...this.groups.values()]) {
      if (!this.alive(registration)) this.release(registration.pid);
    }
  }

  /**
   * Walks the caller's process group and parent-PID ancestor chain (up to 64 hops) to locate a live
   * registered command/agent process, checking monotonic process start times (`child.start >= parent.start`)
   * on every hop to prevent PID-reuse spoofing and strictly isolate concurrent tasks in the same container.
   */
  authorize(pid, start) {
    let current = this.stat(pid);
    if (!current || (start !== undefined && current.start !== start)) return null;
    const visited = new Set();
    for (let depth = 0; depth < 64 && current && current.pid > 1; depth++) {
      if (visited.has(current.pid)) return null;
      visited.add(current.pid);

      const byGroup = this.groups.get(current.pgid);
      if (byGroup && this.alive(byGroup) && BigInt(current.start) >= BigInt(byGroup.start)) {
        return byGroup;
      }

      const byPid = this.agents.get(current.pid) ?? this.groups.get(current.pid);
      if (byPid && this.alive(byPid) && current.start === byPid.start) {
        return byPid;
      }

      if (current.pgid > 1 && current.pgid !== current.pid) {
        const leader = this.stat(current.pgid);
        if (leader && leader.pgid === current.pgid && BigInt(current.start) >= BigInt(leader.start)) {
          const leaderOwner = this.agents.get(leader.ppid) ?? this.groups.get(leader.ppid);
          if (leaderOwner && this.alive(leaderOwner) && BigInt(leader.start) >= BigInt(leaderOwner.start)) {
            return leaderOwner;
          }
        }
      }

      if (!Number.isSafeInteger(current.ppid) || current.ppid <= 1 || current.ppid === current.pid) break;
      const parent = this.stat(current.ppid);
      if (!parent || BigInt(current.start) < BigInt(parent.start)) break;
      current = parent;
    }
    return null;
  }

  privatePeer(socket) {
    let cached = this.socketPeers.get(socket);
    if (!cached) {
      cached = (async () => {
        const credentials = await this.peer(socket);
        const caller = credentials && this.stat(credentials.pid);
        return caller ? { pid: caller.pid, start: caller.start } : null;
      })();
      this.socketPeers.set(socket, cached);
    }
    return cached;
  }

  async handleRequest(req, res) {
    const reply = (status, body) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    };

    const route = req.url || '';
    const isGithubRoute = route.startsWith('/v1/github/') && GITHUB_PROXY_METHODS.has((req.method || '').toUpperCase());
    if (!isGithubRoute && (req.method !== 'POST' || !ALLOWED_ROUTES.has(route))) {
      req.resume();
      reply(404, { ok: false, error: 'not_found' });
      return;
    }

    const peer = await this.privatePeer(req.socket);
    const registration = peer ? this.authorize(peer.pid, peer.start) : null;
    if (!registration) {
      req.resume();
      reply(401, { ok: false, error: 'secret_caller_denied' });
      return;
    }

    const chunks = [];
    let size = 0;
    let overflow = false;
    await new Promise((resolve, reject) => {
      req.on('data', chunk => {
        if (overflow) return;
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) {
          overflow = true;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', resolve);
      req.on('error', reject);
    });
    if (overflow) {
      reply(413, { ok: false, error: 'payload_too_large' });
      return;
    }

    // Re-verify caller registration right before forwarding.
    const verified = this.authorize(peer.pid, peer.start);
    if (!verified || verified.grant !== registration.grant) {
      reply(401, { ok: false, error: 'secret_caller_denied' });
      return;
    }

    if (isGithubRoute) {
      const bodyBuf = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
      const upstream = await forwardGithubUpstream(this.upstream, (req.method || 'GET').toUpperCase(), route, req.headers, bodyBuf);
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(upstream.status, { 'cache-control': 'no-store', ...upstream.headers });
        res.end(upstream.body);
      }
      return;
    }

    const bodyBuf = chunks.length ? Buffer.concat(chunks) : Buffer.from('{}');
    const upstream = await forwardUpstream(this.upstream, route, registration.grant.secret, bodyBuf);
    reply(upstream.status, upstream.body);
  }
}
