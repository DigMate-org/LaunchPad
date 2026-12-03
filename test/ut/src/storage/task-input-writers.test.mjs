import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// #1403 review, F2: tasks.input has a single writer. Every statement that writes the column passes the text that
// storedInput() made, so a path that copies an input forward cannot put a value over 2 KiB back into the row. The
// background migration is the one exception: it writes the text storedInput() made, compare-and-set, through a variable.
const root = new URL('../../../../src/', import.meta.url).pathname;
const sources = dir => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
});
/** The text of the call whose opening parenthesis is at `open`, up to its closing one. */
const call = (text, open) => {
  for (let i = open, depth = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
};
/** The string literal around `at`: from its opening quote to its closing one. */
const literal = (text, at) => {
  let start = at;
  while (start > 0 && !['`', "'", '"'].includes(text[start])) start--;
  const end = text.indexOf(text[start], at);
  return { start, text: text.slice(start + 1, end) };
};

function writes() {
  const found = [];
  for (const file of sources(root)) {
    if (file.endsWith('/storage/migration-phases.ts')) continue;
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/INSERT INTO tasks\(|UPDATE tasks\s+SET/g)) {
      const sql = literal(text, match.index);
      const set = sql.text.split(/\bWHERE\b/)[0];
      const input = match[0].startsWith('INSERT') ? /\binput\b/.test(sql.text.slice(0, sql.text.indexOf(')'))) : /\binput\s*=\s*\?/.test(set);
      if (!input) continue;
      const run = text.lastIndexOf('run(', sql.start);
      found.push({ where: `${relative(root, file)}:${text.slice(0, match.index).split('\n').length}`, args: call(text, run + 3) });
    }
    // The task engines' update() helpers write the columns they are given.
    for (const match of text.matchAll(/\bupdate\(\{/g)) {
      const args = call(text, match.index + 6);
      if (/\binput\s*:/.test(args)) found.push({ where: `${relative(root, file)}:${text.slice(0, match.index).split('\n').length}`, args });
    }
  }
  return found;
}

test('every write of tasks.input stores the text storedInput() made', () => {
  const found = writes();
  // The scan sees the writes it is meant to guard: inserts, updates of other columns with input, and update() helpers.
  assert.ok(found.length >= 25, `only ${found.length} writes found`);
  for (const where of ['dispatch/store.ts', 'review/continuation.ts', 'tasks/commands.ts', 'tasks/coordination.ts', 'tasks/request.ts', 'agent/engine.ts'])
    assert.ok(found.some(write => write.where.startsWith(where)), where);
  const raw = found.filter(write => !/\bstoredInput\(/.test(write.args)).map(write => write.where);
  assert.deepEqual(raw, [], 'writes of tasks.input that bypass storedInput()');
});
