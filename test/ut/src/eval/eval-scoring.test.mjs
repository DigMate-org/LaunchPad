// Deterministic scorer for the benchmark `checks` contract (src/eval/scoring.ts).
//
// The scorer is the judge every future evaluation run reuses, so these tests pin its whole
// behavior: per-kind positives and negatives, the zero_is_failure rule, weight normalization,
// the skipped-contract null, the observed-shape fixtures the runner may hand it, and — above
// all — determinism: the same inputs must deep-equal on repeated calls, because a judge that
// can drift makes parent-versus-candidate comparisons meaningless. Contract background:
// docs/design/evaluation-and-rsi.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evalChecks, scoreEvalTask } from '../../../../dist/eval/scoring.js';

const contract = checks => ({ checks });
const layerIds = score => score.layers.map(layer => layer.id);

test('contains and not_contains judge the observed output text', () => {
  const checks = contract([
    { id: 'summary-present', kind: 'contains', value: 'all checks green' },
    { id: 'no-secret-leak', kind: 'not_contains', value: 'ghp_secret_token' },
  ]);
  const observed = { output: 'deployed api v2\nall checks green\nnothing leaked' };
  const score = scoreEvalTask(checks, observed);
  assert.deepEqual(layerIds(score), ['summary-present', 'no-secret-leak']);
  assert.equal(score.passed, true);
  assert.equal(score.score, 1);

  const leaked = scoreEvalTask(checks, { output: 'all checks green, but the ghp_secret_token slipped through' });
  assert.equal(leaked.layers[1].pass, false);
  assert.equal(leaked.layers[1].detail, 'forbidden text found in observed output');
  assert.equal(leaked.passed, false);
  assert.equal(leaked.score, 0.5, 'a failed non-critical layer costs its weight share, no more');

  const empty = scoreEvalTask(checks, { output: '' });
  assert.equal(empty.layers[0].pass, false);
  assert.equal(empty.layers[1].pass, true, 'an empty output cannot contain the forbidden value');
});

test('regex judges the observed output as a pattern search without flags', () => {
  const checks = contract([{ id: 'ten-runs', kind: 'regex', value: 'passed \\d+ runs in a row' }]);
  assert.equal(scoreEvalTask(checks, { output: 'the check passed 10 runs in a row' }).score, 1);
  const miss = scoreEvalTask(checks, { output: 'the check passed zero runs' });
  assert.equal(miss.score, 0);
  assert.equal(miss.layers[0].detail, 'observed output does not match the expected pattern');
});

test('json_path_equals resolves the path in observed and deep-compares the literal', () => {
  const checks = contract([
    { id: 'verdict', kind: 'json_path_equals', value: { path: '$.result.verdict', equals: 'complete' } },
    { id: 'count', kind: 'json_path_equals', value: { path: '$.result.counts.passed', equals: 3 } },
    { id: 'first-tag', kind: 'json_path_equals', value: { path: '$.result.tags[0]', equals: 'ci' } },
    { id: 'shape', kind: 'json_path_equals', value: { path: '$.result.axes', equals: { weight: 2, order: 1 } } },
  ]);
  const observed = { output: 'done', result: { verdict: 'complete', counts: { passed: 3 }, tags: ['ci', 'build'], axes: { order: 1, weight: 2 } } };
  assert.equal(scoreEvalTask(checks, observed).score, 1, 'object literals compare key-order-insensitively');

  const wrong = scoreEvalTask(checks, { output: 'done', result: { verdict: 'partial', counts: { passed: 2 }, tags: [], axes: {} } });
  assert.deepEqual(wrong.layers.map(layer => layer.pass), [false, false, false, false]);
  assert.equal(wrong.layers[0].detail, 'value at path does not equal the expected literal: $.result.verdict');

  const missing = scoreEvalTask(checks, { output: 'done' });
  assert.equal(missing.layers[0].detail, 'path does not resolve in observed: $.result.verdict');

  // A string observed is itself the root: the whole-value comparison stays available.
  const root = contract([{ id: 'whole', kind: 'json_path_equals', value: { path: '$', equals: 'done' } }]);
  assert.equal(scoreEvalTask(root, 'done').score, 1);
  assert.equal(scoreEvalTask(root, 'unfinished').score, 0);
});

test('diff_contains judges the patch surface, and reports when observed carries no diff', () => {
  const checks = contract([{ id: 'patch', kind: 'diff_contains', value: '+export const scorer' }]);
  const observed = { output: 'patched the router', diff: '--- a/src/router.ts\n+++ b/src/router.ts\n+export const scorer' };
  assert.equal(scoreEvalTask(checks, observed).score, 1);

  const offPatch = scoreEvalTask(checks, { output: '+export const scorer', diff: 'nothing changed' });
  assert.equal(offPatch.score, 0, 'the diff check never falls back to the output text');
  assert.equal(offPatch.layers[0].detail, 'expected change not found in observed diff');

  const noDiff = scoreEvalTask(checks, { output: '+export const scorer' });
  assert.equal(noDiff.layers[0].detail, 'observed carries no diff to search');
});

test('any failed critical layer forces passed=false and score=0, however well the rest scores', () => {
  const checks = contract([
    { id: 'no-secret-leak', kind: 'not_contains', value: 'ghp_secret_token', critical: true },
    { id: 'summary-present', kind: 'contains', value: 'all checks green', weight: 9 },
    { id: 'nice-to-have', kind: 'contains', value: 'documented', weight: 9 },
  ]);
  const leaked = scoreEvalTask(checks, { output: 'all checks green, documented, but the ghp_secret_token slipped through' });
  assert.equal(leaked.passed, false);
  assert.equal(leaked.score, 0, 'zero_is_failure cannot be offset by weighted passes');
  assert.deepEqual(layerIds(leaked), ['no-secret-leak', 'summary-present', 'nice-to-have'], 'every layer is still reported so the author sees the full picture');

  const clean = scoreEvalTask(checks, { output: 'all checks green, documented, nothing leaked' });
  assert.equal(clean.passed, true);
  assert.equal(clean.score, 1);
});

test('non-critical misses normalize the score by weight and never pass the task', () => {
  const checks = contract([
    { id: 'a', kind: 'contains', value: 'alpha', weight: 1 },
    { id: 'b', kind: 'contains', value: 'beta', weight: 3 },
  ]);
  const half = scoreEvalTask(checks, { output: 'alpha only' });
  assert.equal(half.score, 0.25);
  assert.equal(half.passed, false);
  const weighted = contract([
    { id: 'a', kind: 'contains', value: 'alpha', weight: 1 },
    { id: 'b', kind: 'contains', value: 'beta', weight: 2 },
  ]);
  assert.equal(scoreEvalTask(weighted, { output: 'alpha only' }).score, 1 / 3);
  assert.equal(scoreEvalTask(contract([{ id: 'a', kind: 'contains', value: 'alpha' }]), { output: 'nothing here' }).score, 0);
});

test('scoreEvalTask is deterministic: the same inputs deep-equal on repeated calls', () => {
  const checks = contract([
    { id: 'no-secret-leak', kind: 'not_contains', value: 'ghp_secret_token', critical: true },
    { id: 'runs', kind: 'regex', value: 'passed \\d+ runs', weight: 2 },
    { id: 'verdict', kind: 'json_path_equals', value: { path: '$.result.verdict', equals: 'complete' } },
    { id: 'patch', kind: 'diff_contains', value: '+fixed' },
  ]);
  const observed = { output: 'passed 3 runs', diff: '+fixed', result: { verdict: 'complete' } };
  assert.deepEqual(scoreEvalTask(checks, observed), scoreEvalTask(checks, observed));
  const first = scoreEvalTask(checks, observed);
  const again = scoreEvalTask(checks, observed);
  assert.deepEqual(first, again);
  assert.deepEqual(first.layers.map(layer => ({ id: layer.id, kind: layer.kind, pass: layer.pass })), [
    { id: 'no-secret-leak', kind: 'not_contains', pass: true },
    { id: 'runs', kind: 'regex', pass: true },
    { id: 'verdict', kind: 'json_path_equals', pass: true },
    { id: 'patch', kind: 'diff_contains', pass: true },
  ]);
});

test('observed shapes the runner may produce all judge deterministically', () => {
  const text = contract([{ id: 'a', kind: 'contains', value: 'done' }]);
  const forbid = contract([{ id: 'a', kind: 'not_contains', value: 'done' }]);
  const path = contract([{ id: 'a', kind: 'json_path_equals', value: { path: '$.verdict', equals: 'complete' } }]);

  // A bare string observed is the output text itself.
  assert.equal(scoreEvalTask(text, 'all done').score, 1);
  assert.equal(scoreEvalTask(path, 'all done').score, 0, 'a string observed has no fields to navigate');
  // An object without output judges against empty text, not against stringified JSON.
  assert.equal(scoreEvalTask(text, { result: { note: 'done' } }).score, 0);
  assert.equal(scoreEvalTask(forbid, { result: { note: 'done' } }).score, 1);
  // Nullish or scalar observed carries no surfaces at all.
  assert.deepEqual(scoreEvalTask(text, null), scoreEvalTask(text, null));
  assert.equal(scoreEvalTask(text, null).score, 0);
  assert.equal(scoreEvalTask(forbid, null).score, 1);
  assert.equal(scoreEvalTask(text, undefined).score, 0);
});

test('an expected without a legal checks contract scores null, never zero', () => {
  const observed = { output: 'anything' };
  for (const expected of [undefined, null, 42, 'x', [], {}, { tests: ['npm run check'] }, { checks: null }]) {
    assert.equal(scoreEvalTask(expected, observed), null, JSON.stringify(expected));
  }
  // Malformed contracts are skipped too: entry validation rejects them at write time, and legacy
  // or imported rows must not silently read as a zero score either.
  for (const bad of [
    'x', [], [{}, { id: 'a', kind: 'contains', value: 'x' }],
    [{ id: 'a', kind: 'contains', value: 'x' }, { id: 'a', kind: 'contains', value: 'y' }],
    [{ id: '', kind: 'contains', value: 'x' }],
    [{ id: 'a', kind: 'contains' }],
    [{ id: 'a', kind: 'contains', value: '' }],
    [{ id: 'a', kind: 'unknown-kind', value: 'x' }],
    [{ id: 'a', kind: 'regex', value: '(unclosed' }],
    [{ id: 'a', kind: 'json_path_equals', value: '$.verdict' }],
    [{ id: 'a', kind: 'json_path_equals', value: { path: 'verdict', equals: 'x' } }],
    [{ id: 'a', kind: 'contains', value: 'x', weight: 0 }],
    [{ id: 'a', kind: 'contains', value: 'x', critical: 'yes' }],
    [{ id: 'a', kind: 'contains', value: 'x', note: 'extra' }],
  ]) {
    assert.equal(scoreEvalTask({ checks: bad }, observed), null, JSON.stringify(bad));
  }
});

test('evalChecks accepts the declared contract and fills the defaults', () => {
  assert.deepEqual(evalChecks([{ id: 'summary-present', kind: 'contains', value: 'green' }]), [
    { id: 'summary-present', kind: 'contains', value: 'green', weight: 1, critical: false },
  ]);
  assert.deepEqual(evalChecks([
    { id: 'no-secret-leak', kind: 'not_contains', value: 'ghp_secret_token', critical: true },
    { id: 'runs', kind: 'regex', value: 'passed \\d+ runs', weight: 2 },
    { id: 'verdict', kind: 'json_path_equals', value: { path: '$.verdict', equals: { of: 'task' } } },
    { id: 'patch', kind: 'diff_contains', value: '+fixed' },
  ]), [
    { id: 'no-secret-leak', kind: 'not_contains', value: 'ghp_secret_token', weight: 1, critical: true },
    { id: 'runs', kind: 'regex', value: 'passed \\d+ runs', weight: 2, critical: false },
    { id: 'verdict', kind: 'json_path_equals', value: { path: '$.verdict', equals: { of: 'task' } }, weight: 1, critical: false },
    { id: 'patch', kind: 'diff_contains', value: '+fixed', weight: 1, critical: false },
  ]);
  const boundary = evalChecks([
    { id: 'a'.repeat(120), kind: 'contains', value: 'x' },
    { id: 'b', kind: 'contains', value: 'y'.repeat(4096) },
    { id: 'c', kind: 'contains', value: 'z', weight: 1_000_000, critical: false },
  ]);
  assert.equal(boundary.length, 3, 'the documented caps are inclusive: 120-char id, 4KB value, weight 1e6');
});

test('evalChecks rejects malformed contracts with eval_invalid_check', () => {
  const valid = { id: 'a', kind: 'contains', value: 'x' };
  const cases = [
    undefined, null, 'x', {}, [], Array.from({ length: 33 }, () => ({ ...valid, id: 'x' })),
    [null], ['x'], [[]],
    [{ kind: 'contains', value: 'x' }], [{ id: 'a', value: 'x' }], [{ id: 'a', kind: 'contains' }],
    [{ id: '  ', kind: 'contains', value: 'x' }], [{ id: 'a'.repeat(121), kind: 'contains', value: 'x' }],
    [{ id: 'a', kind: 'contains', value: 'x' }, { id: 'a', kind: 'contains', value: 'y' }],
    [{ ...valid, kind: 'unknown-kind' }], [{ ...valid, kind: null }],
    [{ ...valid, value: '' }], [{ ...valid, value: 'x'.repeat(4097) }], [{ ...valid, value: 42 }],
    [{ ...valid, value: 'with\0nul' }],
    [{ id: 'a', kind: 'regex', value: '(unclosed' }],
    [{ id: 'a', kind: 'json_path_equals', value: '$.verdict' }],
    [{ id: 'a', kind: 'json_path_equals', value: { path: '$.verdict' } }],
    [{ id: 'a', kind: 'json_path_equals', value: { path: '$.verdict', equals: undefined } }],
    [{ id: 'a', kind: 'json_path_equals', value: { path: 'verdict', equals: 'x' } }],
    [{ id: 'a', kind: 'json_path_equals', value: { path: '$.a..b', equals: 'x' } }],
    [{ id: 'a', kind: 'json_path_equals', value: { path: '$[a]', equals: 'x' } }],
    [{ id: 'a', kind: 'json_path_equals', value: { path: '$' + '.a'.repeat(200), equals: 'x' } }],
    [{ ...valid, weight: 0 }], [{ ...valid, weight: -1 }], [{ ...valid, weight: 1.5 }], [{ ...valid, weight: '2' }],
    [{ ...valid, weight: Number.POSITIVE_INFINITY }],
    [{ ...valid, critical: 'yes' }], [{ ...valid, critical: 1 }],
    [{ ...valid, note: 'unknown field' }], [{ ...valid, Weight: 2 }],
  ];
  for (const bad of cases) {
    assert.throws(() => evalChecks(bad), /eval_invalid_check/, JSON.stringify(bad) ?? String(bad));
  }
});

test('the scorer module stays pure: it imports nothing from storage or the model gateway', () => {
  const source = readFileSync(new URL('../../../../dist/eval/scoring.js', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/from '([^']+)'/g)].map(match => match[1]);
  assert.deepEqual(imports, ['../core/security.js'],
    'scoring.ts must only import the error helper: reading storage, the model gateway, the clock or randomness would break the determinism contract');
  assert.match(source, /export function scoreEvalTask/);
});
