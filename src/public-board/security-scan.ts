import { extname } from 'node:path';

export type SecurityViolationCode =
  | 'board_output_private_key_blocked'
  | 'board_output_presigned_url_blocked'
  | 'board_output_secret_blocked';

export interface SecurityViolation {
  code: SecurityViolationCode;
  file: string;
  reason: string;
}

const FORBIDDEN_BASENAMES = new Set([
  '.env',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'credentials',
  '.netrc',
  '.npmrc',
  '.pypirc',
]);

const FORBIDDEN_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.env',
]);

const FORBIDDEN_SEGMENTS = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.gnupg',
]);

const PRIVATE_KEY_RE = /-----BEGIN\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP)\s+)?PRIVATE\s+KEY(?:\s+BLOCK)?-----/i;

// High-confidence cloud presigned URL query signatures (AWS S3, Huawei OBS, Aliyun OSS, Tencent COS, GCS, Azure SAS).
const PRESIGNED_URL_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'X-Amz-Signature', pattern: /[?&]X-Amz-Signature=[^&\s"'<>]+/i },
  { label: 'X-Amz-Credential', pattern: /[?&]X-Amz-Credential=[^&\s"'<>]+/i },
  { label: 'X-Amz-Security-Token', pattern: /[?&]X-Amz-Security-Token=[^&\s"'<>]+/i },
  { label: 'AWSAccessKeyId', pattern: /[?&]AWSAccessKeyId=[^&\s"'<>]+/i },
  { label: 'OSSAccessKeyId', pattern: /[?&]OSSAccessKeyId=[^&\s"'<>]+/i },
  { label: 'X-Obs-Signature', pattern: /[?&]X-Obs-Signature=[^&\s"'<>]+/i },
  { label: 'X-Obs-Security-Token', pattern: /[?&]X-Obs-Security-Token=[^&\s"'<>]+/i },
  { label: 'X-Goog-Signature', pattern: /[?&]X-Goog-Signature=[^&\s"'<>]+/i },
  { label: 'X-Goog-Credential', pattern: /[?&]X-Goog-Credential=[^&\s"'<>]+/i },
  { label: 'q-signature', pattern: /[?&]q-signature=[^&\s"'<>]+/i },
  {
    label: 'AccessKeyId+Signature',
    pattern: /[?&](?:AccessKeyId=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*Signature=[^&\s"'<>]+|Signature=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*AccessKeyId=[^&\s"'<>]+)/i,
  },
  {
    label: 'Expires+Signature',
    pattern: /[?&](?:Expires=\d{9,12}&(?:[^&\s"'<>]+&)*Signature=[^&\s"'<>]+|Signature=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*Expires=\d{9,12})/i,
  },
  {
    label: 'Azure-SAS',
    pattern: /[?&](?:sv=\d{4}-\d{2}-\d{2}&(?:[^&\s"'<>]+&)*sig=[^&\s"'<>]+|sig=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*sv=\d{4}-\d{2}-\d{2})/i,
  },
];

// High-confidence token prefixes that must never appear in published board files or extension source.
const HIGH_CONFIDENCE_SECRET_RULES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'github_pat', pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { label: 'github_token', pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { label: 'runner_secret_grant', pattern: /\brsec_[A-Za-z0-9_-]{20,}\b/ },
  { label: 'runner_ssh_grant', pattern: /\brsg_[A-Za-z0-9_-]{20,}\b/ },
  { label: 'aws_access_key_id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: 'api_secret_key', pattern: /\bsk-(?:proj-|ant-api\d+-|live-|test-)?[A-Za-z0-9_-]{24,}\b/ },
];

const TEXT_EXTENSIONS = new Set([
  '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.css', '.html', '.htm',
  '.svg', '.xml', '.txt', '.md', '.markdown', '.csv', '.tsv', '.yaml', '.yml',
  '.toml', '.ini', '.conf', '.sh', '.py', '.rb', '.map', '.log',
]);

/**
 * Executable / active-document extensions that MUST NEVER be served from `/boards/<owner>/<repo>/data/*`
 * (which can share the console origin when no independent public-board domain is configured).
 * Active web content is allowed exclusively under `/boards/<owner>/<repo>/apps/*` behind an independent board origin.
 */
export const ACTIVE_WEB_CONTENT_EXTENSIONS = new Set([
  '.html', '.htm', '.xhtml', '.svg', '.js', '.mjs', '.cjs', '.xml',
]);

/**
 * Validates and normalizes a relative POSIX path for extension source or output files.
 * Rejects absolute paths, traversal, backslashes, control characters, sensitive credential filenames,
 * and (when `forbidHidden` is true) any dot-prefixed path segment.
 */
export function validateBoardRelativePath(
  raw: unknown,
  options: { forbidHidden?: boolean; maxLength?: number } = {},
): { ok: true; path: string } | { ok: false; code: string; reason: string } {
  if (typeof raw !== 'string') return { ok: false, code: 'invalid_extension_path', reason: 'path must be a string' };
  const value = raw.trim();
  const maxLength = options.maxLength ?? 240;
  if (!value || value.length > maxLength) {
    return { ok: false, code: 'invalid_extension_path', reason: `path length must be 1..${maxLength}` };
  }
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\') || /[\x00-\x1f\x7f]/.test(value)) {
    return { ok: false, code: 'invalid_extension_path', reason: 'path must be a clean relative POSIX path' };
  }
  const segments = value.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      return { ok: false, code: 'invalid_extension_path', reason: 'path contains empty or traversal segment' };
    }
    const lower = segment.toLowerCase();
    if (FORBIDDEN_SEGMENTS.has(lower)) {
      return { ok: false, code: 'forbidden_extension_path', reason: `forbidden path segment: ${segment}` };
    }
    if (options.forbidHidden && segment.startsWith('.')) {
      return { ok: false, code: 'forbidden_extension_path', reason: 'hidden files are not permitted in public outputs' };
    }
  }
  const base = segments[segments.length - 1]!.toLowerCase();
  if (FORBIDDEN_BASENAMES.has(base) || base.startsWith('.env.') || FORBIDDEN_EXTENSIONS.has(extname(base))) {
    return { ok: false, code: 'forbidden_extension_path', reason: `credential-like filename blocked: ${segments[segments.length - 1]}` };
  }
  return { ok: true, path: segments.join('/') };
}

/**
 * Checks whether a single URL string is safe for public board links (no javascript:/data:/presigned params).
 */
export function hasPresignedUrlParameter(value: string): string | null {
  for (const rule of PRESIGNED_URL_RULES) {
    if (rule.pattern.test(value)) return rule.label;
  }
  return null;
}

/**
 * Fail-closed content scanner for public-board extension source files and published outputs.
 * Never echoes secret or URL values in diagnostics.
 */
export function scanPublicBoardText(
  text: string,
  file: string,
  redactorValues: readonly string[] = [],
  options: { checkPresignedUrls?: boolean; checkPatternTokens?: boolean } = {},
): SecurityViolation | null {
  if (PRIVATE_KEY_RE.test(text)) {
    return {
      code: 'board_output_private_key_blocked',
      file,
      reason: 'pem_private_key_block',
    };
  }
  if (options.checkPresignedUrls !== false) {
    const presigned = hasPresignedUrlParameter(text);
    if (presigned) {
      return {
        code: 'board_output_presigned_url_blocked',
        file,
        reason: `presigned_url_parameter:${presigned}`,
      };
    }
  }
  for (const secret of redactorValues) {
    if (typeof secret === 'string' && secret.length >= 6 && text.includes(secret)) {
      return {
        code: 'board_output_secret_blocked',
        file,
        reason: 'registered_credential_match',
      };
    }
  }
  if (options.checkPatternTokens !== false) {
    for (const rule of HIGH_CONFIDENCE_SECRET_RULES) {
      if (rule.pattern.test(text)) {
        return {
          code: 'board_output_secret_blocked',
          file,
          reason: `token_pattern:${rule.label}`,
        };
      }
    }
  }
  return null;
}

/**
 * Scans raw bytes (UTF-8 text files and binary buffers alike) so base64 or embedded text payloads
 * cannot bypass fail-closed secret/private-key/presigned-URL checks.
 */
export function scanPublicBoardBuffer(
  bytes: Buffer,
  file: string,
  redactorValues: readonly string[] = [],
  options: { checkPresignedUrls?: boolean; checkPatternTokens?: boolean } = {},
): SecurityViolation | null {
  if (!bytes.length) return null;
  const ext = extname(file).toLowerCase();
  const text = bytes.toString('utf8');
  // For binary files (images/fonts), still scan raw ASCII/UTF-8 slices for exact secrets or PEM headers;
  // only apply pattern regexes when the file is text-like or contains no NUL bytes.
  const isTextLike = TEXT_EXTENSIONS.has(ext) || !bytes.subarray(0, Math.min(8192, bytes.length)).includes(0);
  if (isTextLike) {
    return scanPublicBoardText(text, file, redactorValues, options);
  }
  if (PRIVATE_KEY_RE.test(text)) {
    return { code: 'board_output_private_key_blocked', file, reason: 'pem_private_key_block' };
  }
  for (const secret of redactorValues) {
    if (typeof secret === 'string' && secret.length >= 6 && bytes.includes(Buffer.from(secret, 'utf8'))) {
      return { code: 'board_output_secret_blocked', file, reason: 'registered_credential_match' };
    }
  }
  return null;
}
