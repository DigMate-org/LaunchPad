// Static guard for the Windows console popup flood (2026-12 incident): a detached child_process spawn owns no
// console, so on Windows every console-attached child it starts allocates a new, visible terminal window — the
// popup flood. windowsHide:true is the only semantics-neutral defense (POSIX ignores the option entirely), so
// every spawn call site that passes detached (anything but an explicit false) must also pass windowsHide. This
// module walks the repository source tree and pairs every detached option occurrence with a windowsHide
// occurrence in the same option object (same line or the surrounding lines — options may span multiple lines);
// anything unpaired is reported as a violation. The enforcing test lives in
// test/ut/framework/spawn-windows-hide.test.mjs; the measured reason detached alone defeats windowsHide on
// Windows (DETACHED_PROCESS wins, no console at all) is documented in CONTRIBUTING.md, section 其他常用开发约束.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

// Generated, vendored and scratch trees never host a spawn call site worth guarding.
const SKIP_DIRS = new Set(['.git', '.opencode', '.tmp', '.wt', 'build', 'coverage', 'dist', 'node_modules']);
const SCANNED_EXTENSIONS = new Set(['.cjs', '.cts', '.js', '.mjs', '.mts', '.ts']);

// Options objects span lines in this repository, so a detached occurrence pairs with a windowsHide occurrence
// within this many lines. Pairing runs in two passes: same-line first (the common failure mode is adding detached
// to an existing one-line spawn without windowsHide), then nearest unused line for options objects that span
// lines. Every hide is consumed at most once, so two detached spawns sharing one windowsHide still fail.
const PAIR_WINDOW = 6;

function walk(dir, root, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), root, files);
    } else if (entry.isFile() && SCANNED_EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf('.')))) {
      files.push(join(dir, entry.name));
    }
  }
  return files;
}

function isCommentLine(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

// Returns [{ file, line, text }] for every detached option occurrence without a paired windowsHide.
export function findViolations(root) {
  const violations = [];
  for (const file of walk(root, root)) {
    const lines = readFileSync(file, 'utf8').split('\n');
    const detached = [], hidden = [];
    lines.forEach((line, index) => {
      if (isCommentLine(line)) return;
      if (/\bdetached\s*:/.test(line) && !/\bdetached\s*:\s*false\b/.test(line)) detached.push(index);
      if (/\bwindowsHide\s*:/.test(line)) hidden.push(index);
    });
    const used = new Set();
    const take = (at, candidates) => {
      let best = -1, bestDistance = PAIR_WINDOW + 1;
      for (const hide of candidates) {
        if (used.has(hide)) continue;
        const distance = Math.abs(hide - at);
        if (distance < bestDistance) { bestDistance = distance; best = hide; }
      }
      if (best >= 0) used.add(best);
      return best >= 0;
    };
    // Pass 1: same-line pairs. Pass 2: nearest remaining pair within the window.
    const sameLine = new Set(detached.filter(at => hidden.includes(at)));
    for (const at of detached) if (sameLine.has(at)) take(at, [at]);
    for (const at of detached) if (!sameLine.has(at) && !take(at, hidden)) {
      violations.push({ file: relative(root, file).split(sep).join('/'), line: at + 1, text: lines[at].trim() });
    }
  }
  return violations;
}
