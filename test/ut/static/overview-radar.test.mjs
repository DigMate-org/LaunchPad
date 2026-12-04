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

test('overview static assets are wired into static/index.html and src/server.ts asset whitelist', () => {
  const html = readFileSync(new URL('../../../static/index.html', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../../../src/server.ts', import.meta.url), 'utf8');
  assert.match(html, /href="\/overview\.css"/);
  assert.match(html, /src="\/overview\.js"/);
  assert.match(server, /'\/overview\.js':\s*\['overview\.js',\s*'text\/javascript'\]/);
  assert.match(server, /'\/overview\.css':\s*\['overview\.css',\s*'text\/css'\]/);
});
