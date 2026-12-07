import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { readConsoleScriptSync } from '../../../dist/console/modules.js';

function loadOverviewModule() {
  const source = readConsoleScriptSync(new URL('../../../static/overview.js', import.meta.url).pathname);
  const ctx = createContext({
    console,
    Math,
    Date,
    Number,
    String,
    Array,
    Object,
    Map,
    Set,
  });
  runInContext(source, ctx);
  return ctx;
}

test('computeRadarGeometry computes 6 axes, L1-L5 rings, target baseline, and omits null unknown axes without pulling polygon to zero', () => {
  const { computeRadarGeometry } = loadOverviewModule();
  const dims = [
    { key: 'docs', name: '文档清晰度', score: 84, level: 5, target_score: 85 },
    { key: 'dx', name: '开发友好度', score: 80, level: 4, target_score: 80 },
    { key: 'architecture', name: '架构清晰度', score: 76, level: 4, target_score: 80 },
    { key: 'testing', name: '测试完备度', score: 82, level: 4, target_score: 85 },
    { key: 'ci_delivery', name: 'CI 与交付健康', score: null, level: null, target_score: 80 },
    { key: 'security_hygiene', name: '安全与仓库卫生', score: 78, level: 4, target_score: 80 },
  ];

  const geom = computeRadarGeometry(dims);
  assert.equal(geom.axes.length, 6);
  assert.equal(geom.rings.length, 5);
  assert.equal(geom.knownAxes.length, 5);
  assert.equal(geom.unknownAxes.length, 1);
  assert.equal(geom.unknownAxes[0].key, 'ci_delivery');
  assert.equal(geom.unknownAxes[0].scoreX, null);
  assert.equal(geom.unknownAxes[0].scoreY, null);
  assert.equal(geom.hasScorePolygon, true);
  // Polygon only connects the 5 known vertices (never adds a center (cx, cy) vertex for null!)
  const polyVertices = geom.scorePoints.split(' ');
  assert.equal(polyVertices.length, 5);
  assert.ok(!polyVertices.includes(`${geom.cx},${geom.cy}`), 'null axis must never pull polygon to center (score 0)');

  // 2 known axes degrade cleanly to a polyline rather than a degenerate polygon
  const twoKnown = computeRadarGeometry([
    { key: 'docs', score: 80, target_score: 80 },
    { key: 'testing', score: 70, target_score: 80 },
  ]);
  assert.equal(twoKnown.hasScorePolygon, false);
  assert.equal(twoKnown.hasScoreLine, true);
  assert.equal(twoKnown.knownAxes.length, 2);
  assert.equal(twoKnown.unknownAxes.length, 4);

  // Empty dimensions handle safely with 6 unknown axes and intact target baseline
  const empty = computeRadarGeometry([]);
  assert.equal(empty.knownAxes.length, 0);
  assert.equal(empty.unknownAxes.length, 6);
  assert.equal(empty.targetPoints.split(' ').length, 6);
});

test('computeTrendGeometry scales 0, 1, and multi-run series and splits segments across null overall scores', () => {
  const { computeTrendGeometry } = loadOverviewModule();
  assert.equal(computeTrendGeometry([]).segments.length, 0);

  const single = computeTrendGeometry([{ run_id: 'r1', evaluated_at: '2026-12-01T00:00:00Z', overall_score: 80 }]);
  assert.equal(single.points.length, 1);
  assert.equal(single.segments.length, 1);
  assert.equal(single.segments[0].length, 1);

  const gapped = computeTrendGeometry([
    { run_id: 'r1', evaluated_at: '2026-12-01T00:00:00Z', overall_score: 75 },
    { run_id: 'r2', evaluated_at: '2026-12-02T00:00:00Z', overall_score: 80 },
    { run_id: 'r3', evaluated_at: '2026-12-03T00:00:00Z', overall_score: null },
    { run_id: 'r4', evaluated_at: '2026-12-04T00:00:00Z', overall_score: 84 },
  ]);
  assert.equal(gapped.segments.length, 2);
  assert.equal(gapped.segments[0].length, 2);
  assert.equal(gapped.segments[1].length, 1);
  assert.ok(gapped.points[1].y < gapped.points[0].y, 'higher score must have smaller SVG y');
});

test('buildCaretakingIssuePrompt embeds goal id, deduplication rule, and backlink contract without auto-commenting', () => {
  const { buildCaretakingIssuePrompt } = loadOverviewModule();
  const prompt = buildCaretakingIssuePrompt({ id: 'gl_abc123', title: '补充热点边界单测' }, 'agent-CI-Infra/bot');
  assert.match(prompt, /gl_abc123/);
  assert.match(prompt, /补充热点边界单测/);
  assert.match(prompt, /agent-CI-Infra\/bot/);
  assert.match(prompt, /overview\.goal_link/);
  assert.match(prompt, /不要擅自在已有 Issue 下发评论/);
});

test('buildCaretakingFindingDiscussionPrompt builds multi-angle open discussion context without forcing adoption or Issue creation', () => {
  const { buildCaretakingFindingDiscussionPrompt } = loadOverviewModule();

  // 1. Unadopted open finding carries complete context, evidence, open discussion angles, and no-write guard
  const openPrompt = buildCaretakingFindingDiscussionPrompt(
    {
      fingerprint: 'testing:hotspot-low-coverage:src/tasks/request.ts',
      primary_ref: 'src/tasks/request.ts',
      dimension: 'testing',
      severity: 'high',
      state: 'open',
      title: '热点调度文件缺少边界单测',
      detail: '近 30 天改动频繁，异常回退分支缺少隔离单元测试。',
      suggestion: '针对续接轮次补充隔离边界单测。',
      evidence: [
        { kind: 'git_metric', ref: 'src/tasks/request.ts', note: '30 天改动 10 次' },
        { kind: 'file', ref: 'test/st/src/tasks/request.test.mjs', note: '缺少异常恢复断言' },
      ],
    },
    'agent-CI-Infra/bot',
    { runId: 'run_42' },
  );
  assert.match(openPrompt, /agent-CI-Infra\/bot/);
  assert.match(openPrompt, /热点调度文件缺少边界单测/);
  assert.match(openPrompt, /测试完备度/);
  assert.match(openPrompt, /高优先级/);
  assert.match(openPrompt, /待处理（暂未采纳为内部目标）/);
  assert.match(openPrompt, /testing:hotspot-low-coverage:src\/tasks\/request\.ts/);
  assert.match(openPrompt, /primary_ref=`src\/tasks\/request\.ts`/);
  assert.match(openPrompt, /评估运行：`run_42`/);
  assert.match(openPrompt, /近 30 天改动频繁/);
  assert.match(openPrompt, /针对续接轮次补充隔离边界单测/);
  assert.match(openPrompt, /\[git_metric\] src\/tasks\/request\.ts — 30 天改动 10 次/);
  assert.match(openPrompt, /不要一上来就创建 Issue 或采纳为内部目标/);
  assert.match(openPrompt, /不要擅自创建 Issue、修改目标或发现状态/);
  assert.match(openPrompt, /事实与影响面核实/);
  assert.match(openPrompt, /根因与架构\/工程权衡/);
  assert.match(openPrompt, /不同改进方案与优先级对比/);
  assert.doesNotMatch(openPrompt, /在 GitHub 上直接创建一条清晰、可执行的 Issue/);

  // 2. Adopted finding carries linked goal_id and goal title
  const adoptedPrompt = buildCaretakingFindingDiscussionPrompt(
    {
      fingerprint: 'docs:stale-example:docs/README.md',
      primary_ref: 'docs/README.md',
      dimension: 'docs',
      severity: 'medium',
      state: 'adopted',
      goal_id: 'gl_docs_99',
      title: '文档索引缺少仓库概览入口说明',
      detail: 'docs/README.md 尚未补充仓库概览入口。',
      suggestion: '补充功能与设计索引链接。',
      evidence: [],
    },
    'agent-CI-Infra/bot',
    { dimensionLabel: '文档清晰度', goal: { id: 'gl_docs_99', title: '补齐概览文档索引' } },
  );
  assert.match(adoptedPrompt, /已采纳（已关联内部目标：gl_docs_99「补齐概览文档索引」）/);
  assert.doesNotMatch(adoptedPrompt, /暂未采纳为内部目标/);
  assert.doesNotMatch(adoptedPrompt, /核心证据：/);

  // 3. Snoozed & dismissed states preserve snoozed_until and dismiss_reason
  const snoozedPrompt = buildCaretakingFindingDiscussionPrompt(
    {
      fingerprint: 'dx:slow-script',
      dimension: 'dx',
      severity: 'low',
      state: 'snoozed',
      snoozed_until: '2026-12-20T00:00:00.000Z',
      title: '本地初始化脚本耗时偏高',
    },
    '',
  );
  assert.match(snoozedPrompt, /本仓库/);
  assert.match(snoozedPrompt, /已延后至 2026-12-20/);

  const dismissedPrompt = buildCaretakingFindingDiscussionPrompt(
    {
      fingerprint: 'architecture:large-file',
      dimension: 'architecture',
      severity: 'medium',
      state: 'dismissed',
      dismiss_reason: '本季度暂不拆分该模块',
      title: '单文件偏大',
    },
    'org/repo',
  );
  assert.match(dismissedPrompt, /已忽略/);
  assert.match(dismissedPrompt, /忽略原因：本季度暂不拆分该模块/);

  // 4. Long detail & excessive evidence list are bounded cleanly well below composer limit
  const hugeEvidence = Array.from({ length: 10 }, (_, idx) => ({
    kind: 'file',
    ref: `src/mod-${idx}.ts:1-200`,
    note: '说明'.repeat(200),
  }));
  const boundedPrompt = buildCaretakingFindingDiscussionPrompt(
    {
      fingerprint: 'security_hygiene:huge',
      dimension: 'security_hygiene',
      severity: 'high',
      title: 'A'.repeat(400),
      detail: 'B'.repeat(2500),
      suggestion: 'C'.repeat(1200),
      evidence: [null, {}, ...hugeEvidence],
    },
    'org/repo',
  );
  assert.match(boundedPrompt, /其余 4 条证据/);
  assert.ok(boundedPrompt.length < 6000, `expected bounded prompt < 6000 chars, got ${boundedPrompt.length}`);
  assert.doesNotMatch(boundedPrompt, /undefined|null/);

  // 5. Missing/empty finding degrades gracefully without throwing
  const emptyPrompt = buildCaretakingFindingDiscussionPrompt(null, null);
  assert.match(emptyPrompt, /本仓库/);
  assert.match(emptyPrompt, /未命名发现/);
  assert.doesNotMatch(emptyPrompt, /undefined|null/);
});

test('buildCaretakingFindingTopicKey and buildCaretakingFindingConversationTitle produce bounded deterministic identifiers', () => {
  const { buildCaretakingFindingTopicKey, buildCaretakingFindingConversationTitle } = loadOverviewModule();

  assert.equal(
    buildCaretakingFindingTopicKey({ fingerprint: 'testing:hotspot-low-coverage:src/tasks/request.ts' }),
    'caretaking_finding:testing:hotspot-low-coverage:src/tasks/request.ts',
  );
  // Control chars are stripped and total length stays within the 240-char API bound
  const longKey = buildCaretakingFindingTopicKey({ fingerprint: `  docs:\u0000\n${'a'.repeat(300)}  ` });
  assert.ok(longKey.startsWith('caretaking_finding:docs:'));
  assert.equal(longKey.length, 240);
  assert.equal(/[\u0000-\u001F\u007F]/.test(longKey), false);
  // Missing or blank fingerprint returns null so callers can fall back to newConversation without a topic key
  assert.equal(buildCaretakingFindingTopicKey(null), null);
  assert.equal(buildCaretakingFindingTopicKey({ fingerprint: '   \n\t  ' }), null);

  assert.equal(buildCaretakingFindingConversationTitle({ title: '热点调度文件缺少边界单测' }), '热点调度文件缺少边界单测');
  const longTitle = buildCaretakingFindingConversationTitle({ title: '标'.repeat(140) });
  assert.ok(longTitle.length <= 96);
  assert.equal(buildCaretakingFindingConversationTitle({ title: '   ' }), null);
  assert.equal(buildCaretakingFindingConversationTitle(null), null);
});

test('overview static assets are wired into static/index.html and src/server.ts asset whitelist', () => {
  const html = readFileSync(new URL('../../../static/index.html', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../../../src/server.ts', import.meta.url), 'utf8');
  assert.match(html, /href="\/overview\.css"/);
  assert.match(html, /src="\/overview\.js"/);
  assert.match(server, /'\/overview\.js':\s*\['overview\.js',\s*'text\/javascript'\]/);
  assert.match(server, /'\/overview\.css':\s*\['overview\.css',\s*'text\/css'\]/);
});
