import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWorkflowRecommendations,
  isWorkflowFilePath,
  nextActionsCronTick,
  normalizeGuardWorkflowPath,
  parseActionsCron,
  parseScheduledWorkflowYaml,
  previousActionsCronTick,
  resolveDueWorkflowCycle,
  resolveWorkflowCycle,
} from '../../../../dist/actions/schedule-guard-parser.js';

test('workflow path helpers enforce top-level .github/workflows/*.yml(yaml) paths', () => {
  assert.equal(isWorkflowFilePath('.github/workflows/nightly.yml'), true);
  assert.equal(isWorkflowFilePath('.github/workflows/nightly.YAML'), true);
  assert.equal(isWorkflowFilePath('.github/workflows/sub/nightly.yml'), false);
  assert.equal(isWorkflowFilePath('.github/workflows/../evil.yml'), false);
  assert.equal(isWorkflowFilePath('.bot/schedule.yml'), false);
  assert.equal(normalizeGuardWorkflowPath('nightly.yml'), '.github/workflows/nightly.yml');
  assert.equal(normalizeGuardWorkflowPath('/.github/workflows/ci.yaml'), '.github/workflows/ci.yaml');
  assert.equal(normalizeGuardWorkflowPath('sub/nightly.yml'), null);
});

test('parseActionsCron supports standard 5-field UTC crons, Sunday 0/7, named months/weekdays, and rejects invalid expressions', () => {
  const daily = parseActionsCron('0 16 * * *');
  assert.ok(daily);
  assert.deepEqual(daily.minutes, [0]);
  assert.deepEqual(daily.hours, [16]);

  const sundaySeven = parseActionsCron('30 2 * * 7');
  assert.ok(sundaySeven);
  assert.equal(sundaySeven.dowSet.has(0), true);
  assert.equal(sundaySeven.dowSet.has(7), false);

  const friToSun = parseActionsCron('0 8 * JAN,DEC FRI-SUN');
  assert.ok(friToSun);
  assert.equal(friToSun.monthSet.has(1), true);
  assert.equal(friToSun.monthSet.has(12), true);
  assert.deepEqual([...friToSun.dowSet].sort((a, b) => a - b), [0, 5, 6]);

  const stepFromOffset = parseActionsCron('5/15 * * * *');
  assert.ok(stepFromOffset);
  assert.deepEqual(stepFromOffset.minutes, [5, 20, 35, 50]);

  assert.equal(parseActionsCron('0 0 * *'), null);
  assert.equal(parseActionsCron('60 0 * * *'), null);
  assert.equal(parseActionsCron('0 24 * * *'), null);
  assert.equal(parseActionsCron('*/0 * * * *'), null);
  assert.equal(parseActionsCron('0 0 * FOO *'), null);
});

test('previousActionsCronTick, nextActionsCronTick, and resolveWorkflowCycle compute exact UTC logical cycles', () => {
  const cron = parseActionsCron('0 2 * * *');
  assert.ok(cron);
  const exact = Date.parse('2026-12-08T02:00:00.000Z');
  assert.equal(previousActionsCronTick(cron, exact), exact);
  assert.equal(previousActionsCronTick(cron, exact + 15 * 60_000), exact);
  assert.equal(nextActionsCronTick(cron, exact), Date.parse('2026-12-09T02:00:00.000Z'));

  // Multi-cron union merges ticks into contiguous logical windows.
  const cycle = resolveWorkflowCycle(['0 2 * * *', '0 14 * * *'], Date.parse('2026-12-08T14:20:00.000Z'));
  assert.deepEqual(cycle, {
    cycleAtMs: Date.parse('2026-12-08T14:00:00.000Z'),
    nextCycleAtMs: Date.parse('2026-12-09T02:00:00.000Z'),
    cycleKey: '2026-12-08T14:00:00.000Z',
  });
});

test('resolveDueWorkflowCycle enforces grace period, baseline, staleness bound, and handles sub-grace crons', () => {
  const graceMs = 15 * 60_000;
  const baseline = Date.parse('2026-12-08T01:00:00.000Z');

  // Daily workflow at 02:00 UTC: not due at 02:14:59, due at 02:15:00.
  assert.equal(
    resolveDueWorkflowCycle(['0 2 * * *'], Date.parse('2026-12-08T02:14:59.000Z'), graceMs, baseline),
    null,
  );
  const due = resolveDueWorkflowCycle(['0 2 * * *'], Date.parse('2026-12-08T02:15:00.000Z'), graceMs, baseline);
  assert.deepEqual(due, {
    cycleAtMs: Date.parse('2026-12-08T02:00:00.000Z'),
    nextCycleAtMs: Date.parse('2026-12-09T02:00:00.000Z'),
    cycleKey: '2026-12-08T02:00:00.000Z',
    subGrace: false,
  });

  // Baseline after 02:00 prevents retroactive firing of pre-enablement cycle.
  assert.equal(
    resolveDueWorkflowCycle(['0 2 * * *'], Date.parse('2026-12-08T02:20:00.000Z'), graceMs, Date.parse('2026-12-08T02:10:00.000Z')),
    null,
  );

  // Stale lag cap stops multi-day backfill after extended outage.
  assert.equal(
    resolveDueWorkflowCycle(['0 2 * * *'], Date.parse('2026-12-08T12:00:00.000Z'), graceMs, baseline, 3 * 3600_000),
    null,
  );

  // High-frequency cron (every 5 minutes) with 15-minute grace resolves the due window at now - grace.
  const sub = resolveDueWorkflowCycle(
    ['*/5 * * * *'],
    Date.parse('2026-12-08T02:15:00.000Z'),
    graceMs,
    Date.parse('2026-12-08T02:00:00.000Z'),
  );
  assert.deepEqual(sub, {
    cycleAtMs: Date.parse('2026-12-08T02:00:00.000Z'),
    nextCycleAtMs: Date.parse('2026-12-08T02:05:00.000Z'),
    cycleKey: '2026-12-08T02:00:00.000Z',
    subGrace: true,
  });
});

test('parseScheduledWorkflowYaml extracts schedule, workflow_dispatch, required inputs, concurrency, and guard hints', () => {
  assert.equal(
    parseScheduledWorkflowYaml('.github/workflows/pr.yml', 'name: PR CI\non:\n  pull_request:\njobs:\n  test:\n    runs-on: ubuntu-latest\n'),
    null,
  );

  const ready = parseScheduledWorkflowYaml(
    '.github/workflows/nightly.yml',
    `name: Nightly Suite
on:
  schedule:
    - cron: '0 16 * * *'
  workflow_dispatch:
    inputs:
      dry_run:
        type: boolean
        required: true
        default: false
      env:
        type: choice
        required: true
        default: staging
concurrency:
  group: nightly-\${{ github.ref }}
  cancel-in-progress: false
jobs:
  guard:
    steps:
      - run: 'if [ "\${{ github.event_name }}" = "schedule" ]; then echo skip; fi'
`,
  );
  assert.ok(ready);
  assert.equal(ready.workflow_name, 'Nightly Suite');
  assert.deepEqual(ready.crons, ['0 16 * * *']);
  assert.equal(ready.has_workflow_dispatch, true);
  assert.deepEqual(ready.required_inputs_missing_default, []);
  assert.equal(ready.has_concurrency, true);
  assert.equal(ready.cancel_in_progress, 'false');
  assert.equal(ready.has_schedule_guard, true);
  assert.deepEqual(buildWorkflowRecommendations(ready), []);

  const missingDefaults = parseScheduledWorkflowYaml(
    '.github/workflows/release-nightly.yml',
    `name: Release Nightly
on:
  schedule:
    - cron: '0 3 * * *'
  workflow_dispatch:
    inputs:
      target_env:
        required: true
      empty_default:
        required: true
        default: ''
      optional_tag:
        required: false
concurrency:
  group: release
  cancel-in-progress: true
jobs:
  run:
    runs-on: ubuntu-latest
`,
  );
  assert.ok(missingDefaults);
  assert.equal(missingDefaults.has_workflow_dispatch, true);
  assert.deepEqual(missingDefaults.required_inputs_missing_default, ['empty_default', 'target_env']);
  assert.equal(missingDefaults.cancel_in_progress, 'true');
  const recs = buildWorkflowRecommendations(missingDefaults).map(r => r.code);
  assert.ok(recs.includes('required_inputs_missing_default'));
  assert.ok(recs.includes('concurrency_cancel_in_progress_true'));

  const noDispatch = parseScheduledWorkflowYaml(
    '.github/workflows/cleanup.yml',
    `on:
  schedule:
    - cron: '30 4 * * 1'
jobs:
  clean:
    runs-on: ubuntu-latest
`,
  );
  assert.ok(noDispatch);
  assert.equal(noDispatch.has_workflow_dispatch, false);
  assert.equal(noDispatch.has_concurrency, false);
  const noDispatchRecs = buildWorkflowRecommendations(noDispatch).map(r => r.code);
  assert.ok(noDispatchRecs.includes('missing_workflow_dispatch'));
  assert.ok(noDispatchRecs.includes('concurrency_missing'));

  const broken = parseScheduledWorkflowYaml('.github/workflows/broken.yml', 'on:\n  schedule:\n    - cron: [unclosed\n');
  assert.ok(broken);
  assert.ok(broken.parse_error);
  assert.equal(buildWorkflowRecommendations(broken)[0]?.code, 'invalid_yaml');
});
