// Meta-test enforcing the Windows console popup flood guard (2026-12 incident): every spawn call site in the
// repository that passes detached must also pass windowsHide. On Windows a detached process owns no console, so
// every console-attached child it starts allocates a new, visible terminal window; windowsHide is ignored on
// POSIX and therefore always safe. The scanner lives in test/framework/spawn-windows-hide.mjs; the reasoning and
// the measured DETACHED_PROCESS behavior are documented in CONTRIBUTING.md, section 其他常用开发约束.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { findViolations } from '../../framework/spawn-windows-hide.mjs';

test('every detached spawn call site passes windowsHide (Windows popup flood guard)', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  assert.deepEqual(findViolations(root), []);
});
