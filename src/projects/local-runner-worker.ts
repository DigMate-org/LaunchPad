import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { dirname, resolve } from 'node:path';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_IDLE_MS = 10_000;
const DEFAULT_EXTRA_ENV_KEYS = [
  'BOT_AGENT_TOOLS_DIR',
  'BOT_SKILL_STORE_DIR',
  'BOT_REAL_GH_BIN',
  'BOT_BROWSER_EXECUTABLE',
  'PLAYWRIGHT_BROWSERS_PATH',
] as const;

export interface LocalRunnerWorkerOptions {
  root: string;
  runnerScript?: string;
  idleMs?: number;
  oneshot?: boolean;
  extraEnvKeys?: readonly string[];
}

interface PendingCall {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Manages a stripped-environment local runner subprocess (`runner/runner.mjs --loop`) scoped to a single workspace
 * root, reusing the warmed Node/ESM process across calls to avoid per-operation cold starts while retaining the
 * one-shot `--stdin` path when `oneshot` or `BOT_LOCAL_RUNNER_ONESHOT=1` is requested.
 */
export class LocalRunnerWorker {
  private readonly root: string;
  private readonly runnerScript: string;
  private readonly idleMs: number;
  private readonly oneshot: boolean;
  private readonly extraEnvKeys: readonly string[];

  private child: ChildProcessWithoutNullStreams | null = null;
  private childEnvKey = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private stdoutBuf: Buffer = Buffer.alloc(0);
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private exitHook: (() => void) | null = null;

  constructor(options: LocalRunnerWorkerOptions) {
    this.root = options.root;
    this.runnerScript = options.runnerScript ?? resolve(import.meta.dirname, '../../runner/runner.mjs');
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.oneshot = options.oneshot === true;
    this.extraEnvKeys = options.extraEnvKeys ?? DEFAULT_EXTRA_ENV_KEYS;
  }

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  private buildEnv(operationId?: string): Record<string, string> {
    // Deliberately do not inherit the control plane's environment or credentials.
    const env: Record<string, string> = {
      PATH: dirname(process.execPath) + ':/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      BOT_LOCAL_EXECUTION: 'true',
      BOT_LOCAL_WORKSPACE: this.root,
    };
    if (operationId) env.BOT_OPERATION_ID = operationId;
    for (const key of this.extraEnvKeys) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
    return env;
  }

  private executeOneshot(input: Record<string, unknown>, timeoutMs: number): Promise<any> {
    return new Promise((resolveResult, reject) => {
      const child = spawn(process.execPath, [this.runnerScript, '--stdin'], {
        env: this.buildEnv(typeof input.operation_id === 'string' ? input.operation_id : undefined),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '', err = '';
      const timer = timeoutMs ? setTimeout(() => { child.kill('SIGKILL'); reject(new Error('local_runner_timeout')); }, timeoutMs) : undefined;
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(input));
      child.stdout.on('data', chunk => { out += chunk; if (out.length > MAX_RESPONSE_BYTES) child.kill('SIGKILL'); });
      child.stderr.on('data', chunk => { err = (err + chunk).slice(-1000); });
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error('local_runner_failed:' + code + ':' + err));
          return;
        }
        try { resolveResult(JSON.parse(out)); }
        catch { reject(new Error('local_runner_invalid_response')); }
      });
    });
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private setChildRef(ref: boolean): void {
    const child = this.child;
    if (!child) return;
    if (ref) {
      child.ref();
      (child.stdin as any).ref?.();
      (child.stdout as any).ref?.();
      (child.stderr as any).ref?.();
    } else {
      child.unref();
      (child.stdin as any).unref?.();
      (child.stdout as any).unref?.();
      (child.stderr as any).unref?.();
    }
  }

  private updateIdleState(): void {
    if (this.pending.size > 0) {
      this.clearIdleTimer();
      this.setChildRef(true);
      return;
    }
    this.setChildRef(false);
    if (this.child && this.idleMs > 0 && !this.idleTimer) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = null;
        if (this.pending.size === 0) this.close();
      }, this.idleMs);
      this.idleTimer.unref?.();
    }
  }

  private detachExitHook(): void {
    if (this.exitHook) {
      process.off('exit', this.exitHook);
      this.exitHook = null;
    }
  }

  private teardownChild(child: ChildProcessWithoutNullStreams, reason: Error): void {
    if (this.child !== child) return;
    this.child = null;
    this.childEnvKey = '';
    this.stdoutBuf = Buffer.alloc(0);
    this.clearIdleTimer();
    this.detachExitHook();
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls) {
      if (call.timer) clearTimeout(call.timer);
      call.reject(reason);
    }
  }

  private handleStdout(child: ChildProcessWithoutNullStreams, chunk: Buffer): void {
    if (this.child !== child) return;
    this.stdoutBuf = this.stdoutBuf.length === 0 ? chunk : Buffer.concat([this.stdoutBuf, chunk]);
    for (;;) {
      const nl = this.stdoutBuf.indexOf(0x0a);
      if (nl < 0) {
        if (this.stdoutBuf.length > MAX_RESPONSE_BYTES) {
          const err = new Error('local_runner_invalid_response');
          try { child.kill('SIGKILL'); } catch {}
          this.teardownChild(child, err);
        }
        return;
      }
      const line = this.stdoutBuf.subarray(0, nl).toString('utf8');
      this.stdoutBuf = this.stdoutBuf.subarray(nl + 1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        const err = new Error('local_runner_invalid_response');
        try { child.kill('SIGKILL'); } catch {}
        this.teardownChild(child, err);
        return;
      }
      const id = typeof msg?.id === 'number' ? msg.id : null;
      if (id === null) {
        if (this.pending.size === 1) {
          const first = this.pending.entries().next().value;
          if (first) {
            const [onlyId, onlyCall] = first;
            this.pending.delete(onlyId);
            if (onlyCall.timer) clearTimeout(onlyCall.timer);
            if (msg.error) onlyCall.reject(new Error('local_runner_failed:' + String(msg.error)));
            else onlyCall.resolve(msg.response);
            this.updateIdleState();
          }
        }
        continue;
      }
      const call = this.pending.get(id);
      if (!call) continue;
      this.pending.delete(id);
      if (call.timer) clearTimeout(call.timer);
      if (msg.error) call.reject(new Error('local_runner_failed:' + String(msg.error)));
      else call.resolve(msg.response);
      this.updateIdleState();
    }
  }

  private ensureWorker(): ChildProcessWithoutNullStreams {
    const env = this.buildEnv();
    const envKey = JSON.stringify(env);
    if (this.child && this.child.exitCode === null && this.child.signalCode === null && !this.child.killed && this.childEnvKey === envKey) {
      return this.child;
    }
    if (this.child) this.close();
    const child = spawn(process.execPath, [this.runnerScript, '--loop'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.childEnvKey = envKey;
    this.stdoutBuf = Buffer.alloc(0);
    let stderrTail = '';
    this.exitHook = () => { try { child.kill('SIGKILL'); } catch {} };
    process.once('exit', this.exitHook);
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => this.handleStdout(child, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-1000); });
    child.on('error', error => this.teardownChild(child, error));
    child.on('close', (code, signal) => {
      const detail = code !== null ? `${code}:${stderrTail}` : `${signal ?? 'closed'}:${stderrTail}`;
      this.teardownChild(child, new Error('local_runner_failed:' + detail));
    });
    return child;
  }

  async execute(input: Record<string, unknown>, timeoutMs = 90_000): Promise<any> {
    if (this.oneshot || process.env.BOT_LOCAL_RUNNER_ONESHOT === '1') {
      return this.executeOneshot(input, timeoutMs);
    }
    const child = this.ensureWorker();
    const id = this.nextId++;
    return new Promise((resolveResult, reject) => {
      const entry: PendingCall = { resolve: resolveResult, reject };
      if (timeoutMs) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          const timeoutErr = new Error('local_runner_timeout');
          reject(timeoutErr);
          // A timed-out operation may still hold state in the worker; replace the worker cleanly.
          try { child.kill('SIGKILL'); } catch {}
          this.teardownChild(child, timeoutErr);
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.updateIdleState();
      const frame = JSON.stringify({ id, request: input }) + '\n';
      child.stdin.write(frame, err => {
        if (!err) return;
        const failed = this.pending.get(id);
        if (!failed) return;
        this.pending.delete(id);
        if (failed.timer) clearTimeout(failed.timer);
        failed.reject(err);
        this.updateIdleState();
      });
    });
  }

  close(): void {
    this.clearIdleTimer();
    this.detachExitHook();
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.childEnvKey = '';
    this.stdoutBuf = Buffer.alloc(0);
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls) {
      if (call.timer) clearTimeout(call.timer);
      call.reject(new Error('local_runner_closed'));
    }
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch {}
      const killer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch {}
        }
      }, 500);
      killer.unref?.();
    }
  }
}
