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

export function findRelayPlatform(platform: string): RelayPlatformSpec | undefined {
  return PLATFORM_MAP.get(platform);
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
