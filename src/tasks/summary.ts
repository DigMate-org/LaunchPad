// Safe task title/summary truncation helpers so long requests never cut mid-quote,
// mid-bracket, mid-surrogate-pair, or mid-ASCII-word (#1544).

const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  '「': '」',
  '『': '』',
  '“': '”',
  '‘': '’',
  '（': '）',
  '(': ')',
  '【': '】',
  '[': ']',
  '《': '》',
};

const CLOSE_TO_OPEN: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(OPEN_TO_CLOSE).map(([open, close]) => [close, open]),
);

const SYMMETRIC_QUOTES = new Set(['"', '`']);
const TRAILING_PUNCTUATION = /[，,、；;：:。！？!?\s\-—–]+$/u;
const CLAUSE_BREAK = /[。！？；;，,、：:]/u;
const SENTENCE_BREAK = /[。！？!?]/u;
const ASCII_WORD = /[A-Za-z0-9_]/;

interface OpenFrame {
  ch: string;
  close: string;
  index: number;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function safeSlice(value: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (value.length <= maxLen) return value;
  let end = maxLen;
  if (end > 0 && isHighSurrogate(value.charCodeAt(end - 1))) end--;
  return value.slice(0, end);
}

function unclosedOpeners(value: string): OpenFrame[] {
  const stack: OpenFrame[] = [];
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (SYMMETRIC_QUOTES.has(ch)) {
      if (stack.length > 0 && stack[stack.length - 1]!.ch === ch) {
        stack.pop();
      } else {
        stack.push({ ch, close: ch, index: i });
      }
      continue;
    }
    const expectedClose = OPEN_TO_CLOSE[ch];
    if (expectedClose) {
      stack.push({ ch, close: expectedClose, index: i });
      continue;
    }
    const matchingOpen = CLOSE_TO_OPEN[ch];
    if (matchingOpen) {
      for (let j = stack.length - 1; j >= 0; j--) {
        if (stack[j]!.ch === matchingOpen) {
          stack.splice(j);
          break;
        }
      }
    }
  }
  return stack;
}

function findCleanBoundary(normalized: string, budget: number): string {
  let cut = budget;
  if (cut > 0 && isHighSurrogate(normalized.charCodeAt(cut - 1))) cut--;
  const minSentence = Math.floor(budget * 0.55);
  const minClause = Math.floor(budget * 0.6);
  const minWord = Math.floor(budget * 0.5);

  // If cutting in the middle of an ASCII identifier/word/URL token, pull back to a word boundary.
  if (cut < normalized.length && cut > 0 && ASCII_WORD.test(normalized[cut - 1]!) && ASCII_WORD.test(normalized[cut]!)) {
    let back = cut;
    while (back > minWord && ASCII_WORD.test(normalized[back - 1]!)) back--;
    if (back > minWord && back < cut) {
      cut = back;
    }
  }

  // Prefer breaking at the last sentence boundary in the latter portion of the budget.
  for (let i = cut - 1; i >= minSentence; i--) {
    if (SENTENCE_BREAK.test(normalized[i]!)) {
      return normalized.slice(0, i);
    }
  }

  // Next prefer a clause boundary near the end so we do not cut mid-phrase.
  for (let i = cut - 1; i >= minClause; i--) {
    if (CLAUSE_BREAK.test(normalized[i]!)) {
      return normalized.slice(0, i);
    }
  }

  return normalized.slice(0, cut);
}

function repairOpenersAndFinish(head: string, maxLength: number): string {
  const budget = Math.max(1, maxLength - 1);
  const minKeep = Math.min(24, Math.max(8, Math.floor(budget * 0.35)));
  let working = head.replace(TRAILING_PUNCTUATION, '');

  // Drop any trailing unclosed opener (and the truncated fragment after it) when enough prefix remains.
  let open = unclosedOpeners(working);
  while (open.length > 0) {
    const candidate = open.find(frame => frame.index >= minKeep);
    if (!candidate) break;
    const before = working.slice(0, candidate.index).replace(TRAILING_PUNCTUATION, '');
    if (before.length < minKeep) break;
    working = before;
    open = unclosedOpeners(working);
  }

  // Close any remaining early unclosed openers (e.g. a title that starts with "「...").
  const closers = open.map(frame => frame.close).reverse().join('');
  const maxBodyLen = Math.max(1, maxLength - 1 - closers.length);
  if (working.length > maxBodyLen) {
    working = safeSlice(working, maxBodyLen).replace(TRAILING_PUNCTUATION, '');
    // Recompute closers after re-trimming to keep brackets exact.
    const rechecked = unclosedOpeners(working);
    const finalClosers = rechecked.map(frame => frame.close).reverse().join('');
    const finalBody = safeSlice(working, Math.max(1, maxLength - 1 - finalClosers.length)).replace(TRAILING_PUNCTUATION, '') || safeSlice(head, Math.max(1, maxLength - 1));
    return `${finalBody}…${finalClosers}`;
  }

  if (!working) {
    const fallback = safeSlice(head, Math.max(1, maxLength - 1));
    return `${fallback}…`;
  }

  return `${working}…${closers}`;
}

/**
 * Truncates a raw task request/goal into a concise, single-line summary without leaving
 * dangling quotes/brackets or splitting UTF-16 surrogate pairs / ASCII words.
 */
export function summarizeTaskTitle(raw: unknown, maxLength = 160): string {
  const normalized = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized || maxLength <= 0) return '';
  if (normalized.length <= maxLength) return normalized;
  if (maxLength === 1) return '…';

  const budget = maxLength - 1;
  const head = findCleanBoundary(normalized, budget);
  return repairOpenersAndFinish(head, maxLength);
}

/**
 * Formats a stored task summary for user-facing display (Feishu callbacks & cards).
 * In addition to truncating safely to `maxLength`, repairs legacy 160-character
 * hard-truncated summaries that end with an unclosed quote/bracket fragment.
 */
export function formatTaskTitle(raw: unknown, maxLength = 120): string {
  const normalized = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized || maxLength <= 0) return '';
  if (normalized.length > maxLength) {
    return summarizeTaskTitle(normalized, maxLength);
  }
  // Legacy rows created with `.slice(0, 160)` may already be <= maxLength (e.g. when maxLength >= 160)
  // while ending in a dangling quote fragment like `...；「我要`.
  if (normalized.length >= 140 && !normalized.endsWith('…')) {
    const open = unclosedOpeners(normalized);
    const minKeep = Math.min(24, Math.max(8, Math.floor(normalized.length * 0.35)));
    if (open.some(frame => frame.index >= minKeep)) {
      return repairOpenersAndFinish(normalized, maxLength);
    }
  }
  return normalized;
}
