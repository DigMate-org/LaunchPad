#!/usr/bin/env node
// Container & local CLI for project environments and secrets (#1464).
// Usage:
//   bot-secret list [--project <owner/repo>] [--json]
//   bot-secret get <env> <var> [--project <owner/repo>]
//   bot-secret run <env> [--project <owner/repo>] [--only VAR1,VAR2] -- <command...>
//   bot-secret add <env> [VAR ...] [--project <owner/repo>] [--description <text>]
//                  [--secret | --plain] [--value <val> | --value-stdin]
//                  [--var-description <text>] [--json]
//
// In Docker containers (`BOT_LOCAL_EXECUTION !== 'true'`), always connects to the daemon-managed
// SecretBroker Unix socket (`/run/bot-runner/secret-agent.sock`); never reads gateway URLs or grant
// tokens from the environment. Only in local execution (`BOT_LOCAL_EXECUTION === 'true'`) can it
// fall back to a loopback control-plane gateway (`127.0.0.1` / `[::1]`).

import { request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { SECRET_AGENT_SOCKET, SECRET_GRANT_RE } from './secret-config.mjs';

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_STDIN_BYTES = 128 * 1024;

function printHelp(stream = process.stdout) {
  stream.write([
    'Usage:',
    '  bot-secret list [--project <owner/repo>] [--json]',
    '  bot-secret get <env> <var> [--project <owner/repo>]',
    '  bot-secret run <env> [--project <owner/repo>] [--only VAR1,VAR2] -- <command...>',
    '  bot-secret add <env> [VAR ...] [--project <owner/repo>] [--description <text>]',
    '                 [--secret | --plain] [--value <val> | --value-stdin]',
    '                 [--var-description <text>] [--json]',
    '',
    'Notes:',
    '  - Prefer `bot-secret run <env> -- <command>` so secret values stay in child process memory.',
    '  - Omit --value/--value-stdin on `add` to register pending placeholders for a human to fill in the console.',
    '  - `add` never overwrites already-filled variables and never echoes secret values.',
    '',
  ].join('\n'));
}

function fail(message, code = 1) {
  process.stderr.write(`bot-secret: ${message}\n`);
  process.exit(code);
}

function resolveTransport() {
  const local = process.env.BOT_LOCAL_EXECUTION === 'true';
  if (!local) {
    const sock = process.env.BOT_SECRET_BROKER === '1' && typeof process.env.BOT_SECRET_SOCK === 'string' && process.env.BOT_SECRET_SOCK.startsWith('/run/bot-runner/')
      ? process.env.BOT_SECRET_SOCK
      : SECRET_AGENT_SOCKET;
    return { kind: 'broker', socketPath: sock };
  }
  if (process.env.BOT_SECRET_BROKER === '1' && typeof process.env.BOT_SECRET_SOCK === 'string' && process.env.BOT_SECRET_SOCK.startsWith('/')) {
    return { kind: 'broker', socketPath: process.env.BOT_SECRET_SOCK };
  }
  if (existsSync(SECRET_AGENT_SOCKET)) {
    return { kind: 'broker', socketPath: SECRET_AGENT_SOCKET };
  }
  const gwUrl = process.env.BOT_SECRET_GATEWAY_URL;
  const grant = process.env.BOT_SECRET_GRANT;
  if (typeof gwUrl === 'string' && typeof grant === 'string' && SECRET_GRANT_RE.test(grant)) {
    let parsed;
    try { parsed = new URL(gwUrl); } catch { parsed = null; }
    if (parsed && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === '::1') && parsed.port) {
      return { kind: 'loopback', host: parsed.hostname.replace(/^\[|\]$/g, ''), port: Number(parsed.port), grant };
    }
  }
  return { kind: 'broker', socketPath: SECRET_AGENT_SOCKET };
}

function callBroker(route, payload) {
  const transport = resolveTransport();
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    'content-type': 'application/json',
    'content-length': body.length,
    ...(transport.kind === 'loopback' ? { authorization: `Bearer ${transport.grant}` } : {}),
  };
  const options = transport.kind === 'broker'
    ? { socketPath: transport.socketPath, path: route, method: 'POST', headers, timeout: 25_000 }
    : { host: transport.host, port: transport.port, path: route, method: 'POST', headers, timeout: 25_000 };

  return new Promise(resolve => {
    const req = httpRequest(options, res => {
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size <= MAX_RESPONSE_BYTES) chunks.push(chunk);
        else req.destroy();
      });
      res.on('end', () => {
        let data = null;
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        if (res.statusCode === 200 && data?.ok === true) {
          resolve({ ok: true, data });
        } else {
          resolve({
            ok: false,
            status: res.statusCode || 502,
            error: data?.error || 'secret_broker_unavailable',
            field: data?.field,
            detail: data?.detail,
          });
        }
      });
      res.on('error', () => resolve({ ok: false, status: 503, error: 'secret_broker_unavailable' }));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ ok: false, status: 503, error: 'secret_broker_unavailable' }));
    req.end(body);
  });
}

function formatError(res) {
  const code = res.error || 'secret_request_failed';
  if (code === 'project_required' && Array.isArray(res.detail?.available_projects)) {
    return `${code}: specify --project <owner/repo> (available: ${res.detail.available_projects.join(', ')})`;
  }
  if (code === 'secret_value_pending') {
    const where = res.detail?.console_path ? ` Fill it in at ${res.detail.console_path}.` : '';
    const vars = Array.isArray(res.detail?.variables)
      ? res.detail.variables.join(', ')
      : (res.detail?.variable ? String(res.detail.variable) : '');
    return `${code}${vars ? ` (${vars})` : ''}: variable value has not been filled in yet.${where}`;
  }
  if (code === 'project_secret_var_exists' && Array.isArray(res.detail?.variables)) {
    return `${code}: refusing to overwrite already-filled variable(s): ${res.detail.variables.join(', ')}`;
  }
  if (code === 'secret_untrusted_denied') {
    return `${code}: untrusted checkout is not allowed to access or modify this secret environment`;
  }
  if (code === 'secret_environment_forbidden') {
    return `${code}: this grant is not authorized to access the requested secret environment`;
  }
  if (code === 'secret_write_forbidden') {
    return `${code}: this grant is read-only and cannot create or modify secret environments`;
  }
  if (code === 'secret_caller_denied' || code === 'secret_grant_invalid') {
    return `${code}: this process does not hold an active secret grant`;
  }
  return res.field ? `${code} (${res.field})` : code;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    process.stdin.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > MAX_STDIN_BYTES) {
        reject(new Error('stdin_too_large'));
        process.stdin.destroy();
        return;
      }
      chunks.push(buf);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function formatEnvironmentsText(environments, projectHeader = null) {
  const lines = [];
  if (projectHeader) lines.push(`Project: ${projectHeader}`);
  if (!environments.length) {
    lines.push('  (no environments configured)');
    return lines.join('\n') + '\n';
  }
  for (const env of environments) {
    const flags = [];
    if (env.allow_untrusted_pr) flags.push('allow_untrusted_pr');
    if (env.pending_count > 0) flags.push(`${env.pending_count} pending`);
    const suffix = flags.length ? ` [${flags.join(', ')}]` : '';
    lines.push(`Environment: ${env.name}${suffix}${env.description ? ` - ${env.description}` : ''}`);
    if (!env.variables.length) {
      lines.push('  (no variables)');
    } else {
      for (const v of env.variables) {
        const kind = v.is_secret ? 'secret' : 'plain';
        const valText = !v.has_value
          ? '(pending)'
          : v.is_secret
            ? '(set)'
            : JSON.stringify(v.value);
        lines.push(`  - ${v.name} [${kind}] = ${valText}${v.description ? `  # ${v.description}` : ''}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

async function cmdList(args) {
  let project;
  let asJson = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') asJson = true;
    else if (arg === '--project') {
      project = args[++i];
      if (!project) fail('missing value for --project', 2);
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      return;
    } else {
      fail(`unknown option for list: ${arg}`, 2);
    }
  }
  const res = await callBroker('/v1/secrets/list', { ...(project ? { project } : {}) });
  if (!res.ok) fail(formatError(res));
  if (asJson) {
    process.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return;
  }
  if (Array.isArray(res.data.projects)) {
    for (const entry of res.data.projects) {
      process.stdout.write(formatEnvironmentsText(entry.environments || [], entry.project));
    }
    return;
  }
  process.stdout.write(formatEnvironmentsText(res.data.environments || [], res.data.project || null));
}

async function cmdGet(args) {
  let project;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--project') {
      project = args[++i];
      if (!project) fail('missing value for --project', 2);
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      return;
    } else if (arg.startsWith('-')) {
      fail(`unknown option for get: ${arg}`, 2);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 2) fail('usage: bot-secret get <env> <var> [--project <owner/repo>]', 2);
  const [environment, variable] = positional;
  const res = await callBroker('/v1/secrets/get', {
    ...(project ? { project } : {}),
    environment,
    variable,
  });
  if (!res.ok) fail(formatError(res));
  process.stdout.write(String(res.data.value ?? ''));
}

async function cmdRun(args) {
  const sep = args.indexOf('--');
  if (sep === -1) fail('usage: bot-secret run <env> [--project <owner/repo>] [--only VAR1,VAR2] -- <command...>', 2);
  const flagArgs = args.slice(0, sep);
  const cmdArgs = args.slice(sep + 1);
  if (!cmdArgs.length) fail('missing command after --', 2);

  let project;
  let only;
  const positional = [];
  for (let i = 0; i < flagArgs.length; i++) {
    const arg = flagArgs[i];
    if (arg === '--project') {
      project = flagArgs[++i];
      if (!project) fail('missing value for --project', 2);
    } else if (arg === '--only') {
      const raw = flagArgs[++i];
      if (!raw) fail('missing value for --only', 2);
      only = raw.split(',').map(s => s.trim()).filter(Boolean);
      if (!only.length) fail('empty --only variable list', 2);
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      return;
    } else if (arg.startsWith('-')) {
      fail(`unknown option for run: ${arg}`, 2);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) fail('usage: bot-secret run <env> [--project <owner/repo>] [--only VAR1,VAR2] -- <command...>', 2);

  const res = await callBroker('/v1/secrets/env', {
    ...(project ? { project } : {}),
    environment: positional[0],
    ...(only ? { only } : {}),
  });
  if (!res.ok) fail(formatError(res));

  if (Array.isArray(res.data.pending) && res.data.pending.length > 0) {
    process.stderr.write(
      `bot-secret: skipping pending variable(s) in ${res.data.environment}: ${res.data.pending.join(', ')}` +
      (res.data.console_path ? ` (fill in at ${res.data.console_path})` : '') + '\n',
    );
  }

  const injected = res.data.variables && typeof res.data.variables === 'object' ? res.data.variables : {};
  const child = spawn(cmdArgs[0], cmdArgs.slice(1), {
    stdio: 'inherit',
    shell: false,
    // Runs under the runner's detached command tree (no console of its own); without windowsHide the command
    // would allocate a visible console window on Windows. POSIX ignores the option.
    windowsHide: true,
    env: { ...process.env, ...injected },
  });

  const forwardSignal = sig => {
    try { child.kill(sig); } catch {}
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  await new Promise(resolve => {
    child.on('error', err => {
      process.stderr.write(`bot-secret: failed to execute ${cmdArgs[0]}: ${err.message}\n`);
      process.exitCode = err.code === 'ENOENT' ? 127 : 126;
      resolve();
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        process.exitCode = 128;
      } else {
        process.exitCode = code ?? 0;
      }
      resolve();
    });
  });
}

async function cmdAdd(args) {
  let project;
  let description;
  let varDescription;
  let isSecret = false;
  let secretFlagSeen = false;
  let value;
  let valueStdin = false;
  let asJson = false;
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--project') {
      project = args[++i];
      if (!project) fail('missing value for --project', 2);
    } else if (arg === '--description') {
      description = args[++i];
      if (description === undefined) fail('missing value for --description', 2);
    } else if (arg === '--var-description') {
      varDescription = args[++i];
      if (varDescription === undefined) fail('missing value for --var-description', 2);
    } else if (arg === '--secret') {
      if (secretFlagSeen && !isSecret) fail('cannot combine --secret and --plain', 2);
      isSecret = true;
      secretFlagSeen = true;
    } else if (arg === '--plain') {
      if (secretFlagSeen && isSecret) fail('cannot combine --secret and --plain', 2);
      isSecret = false;
      secretFlagSeen = true;
    } else if (arg === '--value') {
      value = args[++i];
      if (value === undefined) fail('missing value for --value', 2);
    } else if (arg === '--value-stdin') {
      valueStdin = true;
    } else if (arg === '--json') {
      asJson = true;
    } else if (arg === '--help' || arg === '-h') {
      printHelp();
      return;
    } else if (arg.startsWith('-')) {
      fail(`unknown option for add: ${arg}`, 2);
    } else {
      positional.push(arg);
    }
  }

  if (value !== undefined && valueStdin) fail('cannot combine --value and --value-stdin', 2);
  if (!positional.length) fail('usage: bot-secret add <env> [VAR ...] [--secret|--plain] [--value <val>|--value-stdin]', 2);

  const [environment, ...varSpecs] = positional;
  if (valueStdin) {
    try {
      value = await readStdin();
    } catch (err) {
      fail(`failed to read --value-stdin: ${err.message}`, 2);
    }
  }

  const variables = [];
  if (value !== undefined) {
    if (varSpecs.length !== 1) fail('--value / --value-stdin requires exactly one variable name', 2);
    if (varSpecs[0].includes('=')) fail('do not pass NAME=VALUE together with --value / --value-stdin', 2);
    variables.push({
      name: varSpecs[0],
      is_secret: isSecret,
      value,
      ...(varDescription !== undefined ? { description: varDescription } : {}),
    });
  } else {
    for (const spec of varSpecs) {
      const eq = spec.indexOf('=');
      if (eq > 0) {
        const name = spec.slice(0, eq);
        const val = spec.slice(eq + 1);
        variables.push({
          name,
          is_secret: isSecret,
          value: val,
          ...(varDescription !== undefined ? { description: varDescription } : {}),
        });
      } else {
        variables.push({
          name: spec,
          is_secret: isSecret,
          ...(varDescription !== undefined ? { description: varDescription } : {}),
        });
      }
    }
  }

  const res = await callBroker('/v1/secrets/add', {
    ...(project ? { project } : {}),
    environment,
    ...(description !== undefined ? { description } : {}),
    variables,
  });
  if (!res.ok) fail(formatError(res));

  if (asJson) {
    process.stdout.write(JSON.stringify(res.data, null, 2) + '\n');
    return;
  }

  const env = res.data.environment;
  const parts = [];
  if (res.data.created_environment) parts.push(`created environment ${env.name}`);
  else parts.push(`updated environment ${env.name}`);
  if (res.data.added?.length) parts.push(`added: ${res.data.added.join(', ')}`);
  if (res.data.filled?.length) parts.push(`filled: ${res.data.filled.join(', ')}`);
  if (res.data.existing_pending?.length) parts.push(`already pending: ${res.data.existing_pending.join(', ')}`);
  process.stdout.write(`${parts.join('; ')}\n`);
  if (res.data.pending_variables?.length) {
    process.stdout.write(
      `Pending value(s) awaiting human input: ${res.data.pending_variables.join(', ')} (${res.data.console_path})\n`,
    );
  }
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printHelp();
    return;
  }
  if (sub === 'list') await cmdList(rest);
  else if (sub === 'get') await cmdGet(rest);
  else if (sub === 'run') await cmdRun(rest);
  else if (sub === 'add') await cmdAdd(rest);
  else fail(`unknown command: ${sub} (expected list, get, run, or add)`, 2);
}

main().catch(err => {
  fail(err instanceof Error ? err.message : String(err));
});
