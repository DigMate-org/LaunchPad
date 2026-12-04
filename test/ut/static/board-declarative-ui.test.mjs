import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

function loadDeclarativeRenderer() {
  const code = readFileSync(resolve('public-board/single-repo/static/declarative.js'), 'utf8');
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    URL,
    CSS: { escape: s => s },
    console,
  };
  vm.runInNewContext(code, sandbox, { filename: 'declarative.js' });
  return windowObj.GSBDeclarative;
}

function sampleTabDoc() {
  return {
    schema: 'launchpad.board-tab/v1',
    generated_at: '2026-12-04T04:00:00Z',
    summary: '最近 14 天 UI E2E 回归（OBS 聚合）',
    filters: [
      { id: 'branch', label: '分支', options: ['main', 'release/1.2'], default: 'main' },
    ],
    sections: [
      {
        id: 'overview-kpi',
        type: 'kpi_strip',
        title: '最新运行概览',
        items: [
          { label: '严格通过率', value: 91.4, unit: '%', delta: '+2.8%', tone: 'good' },
          { label: '新增退化', value: 2, tone: 'bad', url: 'https://github.com/octo/hello/actions/runs/1' },
          { label: '非法链接', value: 1, url: 'javascript:alert(1)' },
        ],
      },
      {
        id: 'main-trend',
        type: 'timeseries',
        title: '主干每日趋势',
        filter_values: { branch: 'main' },
        x_labels: ['12/01', '12/02', '12/03'],
        series: [
          { name: '通过率', values: [88.6, null, 91.4], unit: '%', tone: 'good' },
          { name: 'AI 评分', values: [4.2, 4.3, 4.5], unit: '/5' },
        ],
        runs: [
          { conclusion: 'success', sha: 'aaaa111', url: 'https://github.com/octo/hello/actions/runs/10' },
          null,
          { conclusion: 'failure', sha: 'cccc333', detail: '1 项超时', url: 'https://bucket.example.com/r?X-Amz-Signature=leak' },
        ],
      },
      {
        id: 'release-only',
        type: 'kpi_strip',
        title: '发布分支专属指标',
        filter_values: { branch: 'release/1.2' },
        items: [{ label: '发布就绪度', value: '99%', tone: 'good' }],
      },
      {
        id: 'scenario-matrix',
        type: 'matrix',
        title: '场景每日矩阵',
        columns: ['12/02', '12/03'],
        rows: [
          {
            group: '核心对话',
            name: '多轮工具调用',
            meta: 'P0',
            cells: [
              { status: 'pass', text: '4.6' },
              { status: 'fail', text: '2.1', detail: '工具超时 30s', url: 'https://github.com/octo/hello/actions/runs/11' },
            ],
          },
          {
            group: '文件处理',
            name: 'PDF 导出',
            cells: [
              { status: 'pass', text: '4.8' },
              { status: 'pass', text: '4.9' },
            ],
          },
        ],
      },
      {
        id: 'issues-table',
        type: 'grouped_table',
        title: '问题与退化分列',
        groups: [
          {
            name: '产品失败',
            tone: 'bad',
            columns: ['场景', '耗时(s)', '链接'],
            rows: [
              ['文件导出', 12, { text: '查看 Run', url: 'https://github.com/octo/hello/actions/runs/12', tone: 'bad', detail: 'PDF 渲染为空' }],
              ['工具调用', 30, { text: '签名链接', url: 'https://obs.example.com/a?AccessKeyId=AK&Signature=SIG' }],
            ],
          },
        ],
      },
      {
        id: 'cov-tree',
        type: 'breakdown_tree',
        title: '覆盖率目录树',
        metrics: [{ id: 'lines', label: '行覆盖率', unit: '%' }, 'files'],
        entries: [
          {
            path: 'src',
            label: 'src/',
            values: { lines: 86.4, files: 12 },
            children: [
              { path: 'src/core', label: 'core/', values: { lines: 92.5, files: 5 }, tone: 'good' },
              { path: 'src/api', label: 'api/', values: { lines: 71.0, files: 7 }, tone: 'warn' },
            ],
          },
        ],
      },
    ],
  };
}

test('declarative safeUrl allows clean public/relative URLs and blocks active schemes, traversal, and presigned URLs', () => {
  const D = loadDeclarativeRenderer();
  assert.equal(D.safeUrl('https://github.com/octo/hello/actions/runs/1'), 'https://github.com/octo/hello/actions/runs/1');
  assert.equal(D.safeUrl('http://localhost:8791/boards/octo/hello/'), 'http://localhost:8791/boards/octo/hello/');
  assert.equal(D.safeUrl('./apps/e2e/pages/report.html'), './apps/e2e/pages/report.html');
  assert.equal(D.safeUrl('javascript:alert(1)'), null);
  assert.equal(D.safeUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(D.safeUrl('//evil.example/a'), null);
  assert.equal(D.safeUrl('../secret.json'), null);
  assert.equal(D.safeUrl('foo/..?a=1'), null);
  assert.equal(D.safeUrl('foo/%2e%2e/secret.json'), null);
  assert.equal(D.safeUrl('https://user:pass@example.com/'), null);
  assert.equal(D.safeUrl('https://bucket.example.com/file?X-Amz-Signature=deadbeef'), null);
  assert.equal(D.safeUrl('https://bucket.example.com/file?X-Amz-Signature%3Ddeadbeef'), null);
  assert.equal(D.safeUrl('https://obs.example.com/file?AccessKeyId=AK&Signature=SIG'), null);
  assert.equal(D.safeUrl('https://blob.core.windows.net/c/b?sv=2025-01-01&sig=xyz'), null);
});

test('declarative renderer outputs all 5 launchpad.board-tab/v1 sections, respects filters, search, sort, tree collapse, and detail payloads', () => {
  const D = loadDeclarativeRenderer();
  const extMeta = {
    slug: 'e2e',
    title: 'E2E 回归',
    render_mode: 'declarative',
    active_version: 2,
    published: true,
    last_status: 'succeeded',
    last_error: null,
  };
  const ui = D.createExtUiState();
  const html = D.renderExtensionTab(extMeta, { doc: sampleTabDoc(), loading: false, error: null, ui });

  // Header, filters, TOC jump bar, and default filter='main' hides release-only section.
  assert.match(html, /E2E 回归/);
  assert.match(html, /data-ext-filter="branch"/);
  assert.match(html, /class="ext-toc"/);
  assert.match(html, /id="ext-e2e-sec-overview-kpi"/);
  assert.match(html, /id="ext-e2e-sec-main-trend"/);
  assert.doesNotMatch(html, /id="ext-e2e-sec-release-only"/);

  // Safe links preserved, javascript: and presigned URLs stripped from href.
  assert.match(html, /href="https:\/\/github\.com\/octo\/hello\/actions\/runs\/1"/);
  assert.doesNotMatch(html, /javascript:alert/);
  assert.doesNotMatch(html, /X-Amz-Signature/);
  assert.doesNotMatch(html, /AccessKeyId=AK/);

  // Matrix detail cell registered into ui.details for drawer opening.
  assert.ok(ui.details.size >= 2);
  const matrixDetail = [...ui.details.values()].find(d => d.detail === '工具超时 30s');
  assert.ok(matrixDetail);
  assert.equal(matrixDetail.url, 'https://github.com/octo/hello/actions/runs/11');

  // Breakdown tree renders percentage ratio bars and nested children.
  assert.match(html, /class="ratio good"/);
  assert.match(html, /core\//);
  assert.match(html, /api\//);

  // Switching filter to release/1.2 swaps visible sections cleanly.
  ui.filters.branch = 'release/1.2';
  const releaseHtml = D.renderExtensionTab(extMeta, { doc: sampleTabDoc(), loading: false, error: null, ui });
  assert.match(releaseHtml, /id="ext-e2e-sec-release-only"/);
  assert.doesNotMatch(releaseHtml, /id="ext-e2e-sec-main-trend"/);

  // Matrix status filter 'fail' keeps only rows with failures; tree collapse hides children.
  ui.filters.branch = 'main';
  ui.matrixStatus['scenario-matrix'] = 'fail';
  ui.treeCollapsed['cov-tree:src'] = true;
  ui.tableSort['issues-table:0'] = { col: 1, dir: 'desc' };
  const filteredHtml = D.renderExtensionTab(extMeta, { doc: sampleTabDoc(), loading: false, error: null, ui });
  assert.match(filteredHtml, /多轮工具调用/);
  assert.doesNotMatch(filteredHtml, /PDF 导出/);
  assert.doesNotMatch(filteredHtml, /core\//);
  assert.ok(filteredHtml.indexOf('工具调用') < filteredHtml.indexOf('文件导出'), 'numeric desc sort puts 30 before 12');
});

test('declarative renderer shows isolated stale warning and unpublished/error states without throwing', () => {
  const D = loadDeclarativeRenderer();
  const unpublished = D.renderExtensionTab(
    { slug: 'bench', title: '基准测试', render_mode: 'declarative', active_version: 1, published: false, last_status: null, last_error: null },
    { doc: null, loading: false, error: null, ui: D.createExtUiState() },
  );
  assert.match(unpublished, /尚未发布数据/);

  const staleWithFailure = D.renderExtensionTab(
    { slug: 'e2e', title: 'E2E 回归', render_mode: 'declarative', active_version: 3, published: true, last_status: 'rejected', last_error: 'board_output_presigned_url_blocked' },
    { doc: sampleTabDoc(), loading: false, error: null, ui: D.createExtUiState() },
  );
  assert.match(staleWithFailure, /未通过校验/);
  assert.match(staleWithFailure, /board_output_presigned_url_blocked/);
  assert.match(staleWithFailure, /严格通过率/, 'last healthy snapshot remains visible under warning banner');
});
