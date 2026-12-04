// Only these self-identifying formats are recognized without a registered value.
// An installation token can wrap a JWT. gh auth status replaces its final component with stars.
// Consume the wrapper and the components together, leaving adjacent punctuation in the comment.
const installationToken = String.raw`(?:gh[pousr]_|github_pat_)\d+_(?=[\w.*-]{20})[\w-]+(?:\.[\w-]+\.[\w-]+|(?:\.[\w-]+)?(?=\*))`;
const githubBoundary = String.raw`(?:\b|(?<=\\[nrt]|\x1b\[[0-9;]{0,32}m))`;
export const githubTokenSource = githubBoundary + '(?:' + installationToken + String.raw`|gh[pousr]_(?=[\w*]{30})\w+|github_pat_(?=[\w*]{22})\w+)\**`;
const providerTokenSource = String.raw`\b(?:sk-[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20,}|rrt_(?:[\w-]{12}\.[\w-]{43}|[\w-]{16,})|rsg_[\w-]{16,}|rsec_[\w-]{16,}|bsync_(?:[a-f0-9]{12}\.[a-f0-9]{48}|[\w-]{16,})|bnode_(?:[a-f0-9]{12}\.[a-f0-9]{48}|[\w-]{16,})|bnsess_(?:[a-f0-9]{12}\.[a-f0-9]{48}|[\w-]{16,}))`;
const tokens = new RegExp(githubTokenSource + '|' + providerTokenSource, 'g');
const pemDelimiter = /-----(BEGIN|END) ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/g;
const marker = '[REDACTED]';

function mapStrings(value, clean, keys = false) {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map(item => mapStrings(item, clean, keys));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [keys ? clean(key) : key, mapStrings(item, clean, keys)]));
  return value;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function percentCaseInsensitivePattern(encoded) {
  return escapeRegex(encoded).replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => {
    const ci = ch => (/[A-Fa-f]/.test(ch) ? `[${ch.toUpperCase()}${ch.toLowerCase()}]` : ch);
    return `%${ci(hex[0])}${ci(hex[1])}`;
  });
}

function literalPattern(forms) {
  const escaped = [...forms].sort((a, b) => b.length - a.length).map(escapeRegex);
  return new RegExp(escaped.join('|'), 'g');
}

const percentEscapeRe = /%[0-9A-Fa-f]{2}/;

/**
 * Decodes valid percent-encoded UTF-8 sequences while tracking each output UTF-16 code unit's
 * source span `[starts[i], ends[i])` in `value`, so matches on decoded text map back to the exact
 * original substring (regardless of lowercase, mixed-case, or over-encoded `%xx` hex escapes).
 */
export function decodePercentWithMap(value) {
  if (!percentEscapeRe.test(value)) return { decoded: value, starts: null, ends: null };
  let decoded = '';
  const starts = [];
  const ends = [];
  const hexByteAt = idx => {
    if (idx + 2 >= value.length || value.charCodeAt(idx) !== 37) return -1;
    const h1 = value.charCodeAt(idx + 1), h2 = value.charCodeAt(idx + 2);
    const nib = c => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);
    const a = nib(h1), b = nib(h2);
    return a >= 0 && b >= 0 ? (a << 4) | b : -1;
  };
  let i = 0;
  while (i < value.length) {
    if (value.charCodeAt(i) === 37 && hexByteAt(i) >= 0) {
      const runStart = i;
      const bytes = [];
      while (i < value.length) {
        const b = hexByteAt(i);
        if (b < 0) break;
        bytes.push(b);
        i += 3;
      }
      let bi = 0;
      while (bi < bytes.length) {
        const first = bytes[bi];
        const byteStart = runStart + bi * 3;
        let seqLen = 0;
        if (first < 0x80) seqLen = 1;
        else if ((first & 0xe0) === 0xc0 && bi + 1 < bytes.length && (bytes[bi + 1] & 0xc0) === 0x80) seqLen = 2;
        else if ((first & 0xf0) === 0xe0 && bi + 2 < bytes.length && (bytes[bi + 1] & 0xc0) === 0x80 && (bytes[bi + 2] & 0xc0) === 0x80) seqLen = 3;
        else if ((first & 0xf8) === 0xf0 && bi + 3 < bytes.length && (bytes[bi + 1] & 0xc0) === 0x80 && (bytes[bi + 2] & 0xc0) === 0x80 && (bytes[bi + 3] & 0xc0) === 0x80) seqLen = 4;
        if (seqLen > 0) {
          const ch = Buffer.from(bytes.slice(bi, bi + seqLen)).toString('utf8');
          const isReplacement = ch === '\ufffd' && !(seqLen === 3 && bytes[bi] === 0xef && bytes[bi + 1] === 0xbf && bytes[bi + 2] === 0xbd);
          if (!isReplacement) {
            const byteEnd = byteStart + seqLen * 3;
            for (let k = 0; k < ch.length; k++) {
              decoded += ch[k];
              starts.push(byteStart);
              ends.push(byteEnd);
            }
            bi += seqLen;
            continue;
          }
        }
        for (let k = 0; k < 3; k++) {
          decoded += value[byteStart + k];
          starts.push(byteStart + k);
          ends.push(byteStart + k + 1);
        }
        bi++;
      }
      continue;
    }
    decoded += value[i];
    starts.push(i);
    ends.push(i + 1);
    i++;
  }
  return { decoded, starts, ends };
}

export class Redactor {
  values = new Set();
  #raw;
  #public;
  add(value) {
    if (typeof value === 'string' && value.length >= 8) this.addExact(value);
  }
  // Explicit credentials have no minimum length. Empty strings must never be patterns.
  addExact(value) {
    if (typeof value !== 'string' || !value.length || this.values.has(value)) return;
    this.values.add(value);
    this.#raw = this.#public = undefined;
  }
  // Internal tools exchange Base64 protocol frames. Only publication examines encoded representations.
  text(value) {
    if (!this.values.size) return value;
    this.#raw ??= literalPattern(this.values);
    return value.replace(this.#raw, marker);
  }
  clean(value) { return mapStrings(value, text => this.text(text)); }
  contains(bytes) { return [...this.values].some(value => bytes.includes(Buffer.from(value))); }
  get publicationPattern() {
    if (!this.#public && this.values.size) {
      // Track each regex branch alongside the exact string length it matches so alternation
      // is strictly longest-first across both percent-encoded and literal forms (preventing a
      // shorter percent form from shadowing a longer registered literal and exposing its suffix).
      const branches = new Map();
      const addLiteral = str => {
        const src = escapeRegex(str);
        const prev = branches.get(src);
        if (prev === undefined || str.length > prev) branches.set(src, str.length);
      };
      const addPercent = encoded => {
        const src = percentCaseInsensitivePattern(encoded);
        const prev = branches.get(src);
        if (prev === undefined || encoded.length > prev) branches.set(src, encoded.length);
      };
      const addVariants = raw => {
        const text = raw.toWellFormed(), base64 = Buffer.from(text).toString('base64');
        if (percentEscapeRe.test(text)) addPercent(text);
        else addLiteral(text);
        for (const pct of [
          encodeURIComponent(text),
          text.split('/').map(encodeURIComponent).join('/'),
          new URLSearchParams([['', text]]).toString().slice(1),
        ]) {
          if (percentEscapeRe.test(pct)) addPercent(pct);
          else addLiteral(pct);
        }
        for (const encoded of [base64, base64.replace(/\+/g, '-').replace(/\//g, '_')]) {
          addLiteral(encoded);
          addLiteral(encoded.replace(/=+$/, ''));
        }
      };
      for (const value of this.values) {
        addVariants(value);
        if (percentEscapeRe.test(value)) {
          const { decoded } = decodePercentWithMap(value);
          if (decoded !== value && decoded.length >= 6) {
            addVariants(decoded);
          }
        }
      }
      const combined = [...branches.entries()]
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([src]) => src);
      this.#public = new RegExp(combined.join('|'), 'g');
    }
    return this.#public;
  }
}

function collectPublicSpans(text, redactor, mapSpan) {
  const spans = [];
  for (const pattern of [tokens, redactor.publicationPattern]) {
    if (!pattern) continue;
    for (const m of text.matchAll(pattern)) {
      if (!m[0].length) continue;
      spans.push(mapSpan(m.index, m.index + m[0].length));
    }
  }
  let start;
  for (const m of text.matchAll(pemDelimiter)) {
    if (m[1] === 'BEGIN') start = m;
    else if (start?.[2] === m[2]) {
      spans.push(mapSpan(start.index, m.index + m[0].length));
      start = undefined;
    }
  }
  return spans;
}

// Coalesce overlapping matches so a registered value inside a token (or vice versa) cannot leave a suffix visible.
export function publicText(value, redactor) {
  const spans = collectPublicSpans(value, redactor, (from, to) => [from, to]);
  if (percentEscapeRe.test(value)) {
    const { decoded, starts, ends } = decodePercentWithMap(value);
    if (decoded !== value && starts && ends) {
      spans.push(...collectPublicSpans(decoded, redactor, (from, to) => [starts[from], ends[to - 1]]));
    }
  }
  if (!spans.length) return value;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let result = '', end = 0;
  for (const [from, to] of spans) {
    if (from >= end) { result += value.slice(end, from) + marker; end = to; }
    else if (to > end) { end = to; }
  }
  return result + value.slice(end);
}

export function publicContent(value, redactor) { return mapStrings(value, text => publicText(text, redactor), true); }
