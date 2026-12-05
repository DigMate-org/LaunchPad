// Project Board Extensions editor & manager (#/projects/:id/board, #1541 Phase 3).
// Provides custom extension Tab listing, multi-file code editor with starter templates,
// trigger/runtime narrow grant bindings, immutable version history + rollback, and dry-run log/preview.

const boardExtensionErrorHints = {
  board_extension_not_found: '该看板扩展不存在或已被删除，请刷新列表。',
  board_extension_exists: '当前项目已存在同名 Slug 的看板扩展，请更换标识符。',
  board_extension_limit_reached: '当前项目的自定义看板扩展数量已达上限（最多 24 个）。',
  board_extension_revision_conflict: '该看板扩展已被其他人或管理助手更新（版本已变化），请刷新后重试。',
  board_extension_version_not_found: '指定的扩展版本不存在。',
  board_extension_run_not_found: '指定的采集运行记录不存在。',
  board_extension_run_in_progress: '该扩展当前已有正式采集任务正在执行，请稍后再试。',
  board_origin_required: '需先由超级管理员在「全局设置 → 公网与外部接入」配置公开看板独立域名后，才能启用或发布看板扩展。',
  board_origin_required_for_custom_app: '启用自定义静态子应用（custom_app）或发布 pages/*.html 报告前，须先在「全局设置 → 公网与外部接入」配置独立公开看板域名。',
  board_github_read_requires_github_app: '签发单仓只读 GitHub 令牌仅支持 GitHub App 接入的仓库。',
  board_extension_secret_in_source: '检测到脚本源码或入口命令包含疑似密钥、私钥或预签名 URL，已拦截保存；请改用项目密钥环境并通过 bot-secret 读取。',
  board_extension_output_limit_super_admin_only: '项目管理员的输出体积上限为 20 MiB；如需提高至 100 MiB 请联系超级管理员调整。',
  board_extension_file_too_large: '单个脚本或静态文件超过 1 MiB 上限。',
  board_extension_bundle_too_large: '单版本全部文件总计超过 8 MiB 上限。',
  invalid_board_extension_slug: 'Slug 格式无效：仅允许小写字母、数字和连字符，须以字母或数字开头，最长 32 字符，且不能与内置页签（overview/issues/prs/ci）重名。',
  invalid_board_extension_title: '扩展标题无效：须为 1–64 个字符，不能包含控制字符。',
  invalid_board_extension_command: '入口命令无效：须为 1–500 个字符，不能包含换行或控制字符。',
  invalid_board_extension_files: '文件列表无效：每个版本至少包含 1 个文件，最多 128 个文件。',
  invalid_extension_path: '文件路径无效：必须为合法的相对 POSIX 路径，不能包含 .. 或控制字符。',
  forbidden_extension_path: '文件路径被安全策略拒绝：禁止包含 .env、*.pem、*.key、.git、.ssh 等敏感路径。',
  duplicate_board_extension_file: '文件列表中存在重复路径（不区分大小写）。',
  invalid_board_extension_webhooks: 'Webhook 规则无效：单个扩展最多配置 10 条规则。',
  invalid_board_extension_webhook_event: 'Webhook 事件仅支持 workflow_run、push 或 release。',
  invalid_board_extension_timeout: '超时时间需为 10–900 秒之间的整数。',
  invalid_board_extension_output_limit: '输出体积上限配置超出允许范围。',
  invalid_schedule_cron: 'Cron 表达式格式无效：请填写标准 5 段 Cron（如 0 2 * * *）。',
  invalid_schedule_timezone: '时区无效：请填写合法的 IANA 时区名称（如 Asia/Shanghai 或 UTC）。',
  board_output_private_key_blocked: '采集输出命中私钥特征（PEM），已按 fail-closed 策略拒绝发布。',
  board_output_presigned_url_blocked: '采集输出包含云存储预签名 URL 参数，已按 fail-closed 策略拒绝发布。',
  board_output_secret_blocked: '采集输出命中已登记凭据或高置信度密钥格式，已按 fail-closed 策略拒绝发布。',
  board_output_active_content_blocked: '公开数据目录禁止输出 HTML/JS/SVG 等可执行文档；如需 HTML 报告请输出至 pages/ 并配置独立看板域名。',
  board_output_unsupported_file_type: '采集输出包含不受支持的文件类型（禁止压缩包与未知二进制文件）。',
  board_output_invalid_json: '采集输出的 JSON 文件语法无效。',
  board_tab_missing: '声明式扩展必须向 $BOARD_OUT_DIR/tab.json 写入符合 launchpad.board-tab/v1 的 JSON。',
  board_tab_schema_invalid: 'tab.json 未通过 launchpad.board-tab/v1 协议校验，请查看下方错误明细。',
  board_custom_app_index_missing: '自定义子应用必须在文件包中包含 app/index.html。',
  board_extension_timeout: '采集脚本执行超时，已被强制终止。',
  board_service_unavailable: '公开看板采集服务当前不可用，请确认项目电脑管理器已就绪。',
};

function boardExtensionErrorMessage(err) {
  const code = err?.code || '';
  if (Object.hasOwn(boardExtensionErrorHints, code)) return boardExtensionErrorHints[code];
  return projectBoardErrorMessage(err);
}

const BOARD_EXTENSION_TEMPLATES = [
  {
    id: 'obs-declarative',
    name: '私有 OBS 采集 + 声明式趋势/矩阵模板（Python）',
    render_mode: 'declarative',
    entry_command: 'python3 collect.py',
    runtime: { github_read: false, checkout_default_branch: false, timeout_seconds: 180 },
    triggers: {
      webhooks: [{ event: 'workflow_run', action: 'completed', workflow: 'nightly-e2e.yml', branch: 'main' }],
      schedule: { cron: '30 2 * * *', timezone: 'Asia/Shanghai' },
      cooldown_ms: 300000,
    },
    files: [
      {
        path: 'collect.py',
        encoding: 'utf8',
        executable: true,
        content: `#!/usr/bin/env python3
"""Deterministic collector template for launchpad.board-tab/v1 (zero LLM tokens).

Environment contract:
  BOARD_REPO, BOARD_EXT_SLUG, BOARD_RUN_MODE (publish | dry_run)
  BOARD_TRIGGER_JSON  - trigger metadata
  BOARD_PREV_DIR      - read-only previous published outputs
  BOARD_STATE_DIR     - persistent private incremental cursor (never exposed via HTTP)
  BOARD_OUT_DIR       - public output directory (must write tab.json)

Secret access (when a secret environment is bound, e.g. board-obs):
  Run a helper via \`bot-secret run <env> -- python3 fetch_obs.py\` or read via \`bot-secret get\`.
  NEVER print credentials or write presigned URLs into $BOARD_OUT_DIR.
"""
import datetime
import json
import os
from pathlib import Path

OUT_DIR = Path(os.environ["BOARD_OUT_DIR"])
STATE_DIR = Path(os.environ["BOARD_STATE_DIR"])
PREV_DIR = Path(os.environ["BOARD_PREV_DIR"])


def load_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    STATE_DIR.mkdir(parents=True, exist_ok=True)

    now = datetime.datetime.now(datetime.timezone.utc)
    today = f"{now.month:02d}/{now.day:02d}"
    state = load_json(STATE_DIR / "cursor.json", {"history": []})

    # Replace this stub with your OBS / API fetch logic.
    latest_pass_rate = 94.3
    latest_score = 4.52
    history = (state.get("history") or [])[-13:]
    history.append({"date": today, "pass_rate": latest_pass_rate, "score": latest_score})
    (STATE_DIR / "cursor.json").write_text(json.dumps({"history": history}, indent=2), encoding="utf-8")

    tab = {
        "schema": "launchpad.board-tab/v1",
        "generated_at": now.isoformat().replace("+00:00", "Z"),
        "summary": f"最近 {len(history)} 次夜间回归汇总（仓库：{os.environ.get('BOARD_REPO', '')}）",
        "filters": [
            {"id": "branch", "label": "分支", "options": ["main"], "default": "main"},
        ],
        "sections": [
            {
                "id": "overview-kpi",
                "type": "kpi_strip",
                "title": "最新运行概览",
                "items": [
                    {"label": "通过率", "value": latest_pass_rate, "unit": "%", "delta": "+1.2%", "tone": "good"},
                    {"label": "综合评分", "value": latest_score, "unit": "/5", "tone": "good"},
                    {"label": "历史样本", "value": len(history), "unit": "次", "tone": "neutral"},
                ],
            },
            {
                "id": "trend",
                "type": "timeseries",
                "title": "每日通过率趋势",
                "x_labels": [item["date"] for item in history],
                "series": [
                    {"name": "通过率", "values": [item["pass_rate"] for item in history], "unit": "%", "tone": "good"},
                ],
            },
            {
                "id": "scenario-matrix",
                "type": "matrix",
                "title": "核心场景矩阵",
                "columns": [item["date"] for item in history[-7:]],
                "rows": [
                    {
                        "group": "核心路径",
                        "name": "示例端到端场景",
                        "cells": [{"status": "pass", "text": "4.6"} for _ in history[-7:]],
                    },
                ],
            },
            {
                "id": "issues",
                "type": "grouped_table",
                "title": "异常与退化清单",
                "groups": [
                    {
                        "name": "待关注项",
                        "tone": "warn",
                        "columns": ["场景", "日期", "说明"],
                        "rows": [["示例场景", today, "替换为真实失败归因"]],
                    },
                ],
            },
        ],
    }

    (OUT_DIR / "tab.json").write_text(json.dumps(tab, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wrote tab.json with {len(history)} history points")


if __name__ == "__main__":
    main()
`,
      },
    ],
  },
  {
    id: 'nightly-artifact',
    name: 'Nightly GitHub Actions / 覆盖率目录树模板（Node.js）',
    render_mode: 'declarative',
    entry_command: 'node collect.mjs',
    runtime: { github_read: true, checkout_default_branch: false, timeout_seconds: 180 },
    triggers: {
      webhooks: [{ event: 'workflow_run', action: 'completed', branch: 'main' }],
      schedule: null,
      cooldown_ms: 300000,
    },
    files: [
      {
        path: 'collect.mjs',
        encoding: 'utf8',
        content: `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const outDir = process.env.BOARD_OUT_DIR;
const repo = process.env.BOARD_REPO || '';
const trigger = JSON.parse(process.env.BOARD_TRIGGER_JSON || '{}');
const now = new Date();
const label = \`\${String(now.getUTCMonth() + 1).padStart(2, '0')}/\${String(now.getUTCDate()).padStart(2, '0')}\`;

mkdirSync(outDir, { recursive: true });

// When runtime.github_read is enabled on a GitHub App repository, GITHUB_TOKEN and GITHUB_API_URL are injected automatically.
const tab = {
  schema: 'launchpad.board-tab/v1',
  generated_at: now.toISOString(),
  summary: \`仓库 \${repo} 自动化构建与覆盖率摘要（触发来源：\${trigger.kind || 'manual'}）\`,
  sections: [
    {
      id: 'summary-kpi',
      type: 'kpi_strip',
      title: '构建与覆盖率指标',
      items: [
        { label: '行覆盖率', value: 86.4, unit: '%', tone: 'good' },
        { label: '分支覆盖率', value: 78.2, unit: '%', tone: 'warn' },
      ],
    },
    {
      id: 'coverage-tree',
      type: 'breakdown_tree',
      title: '模块覆盖率目录树',
      metrics: [
        { id: 'lines', label: '行覆盖率', unit: '%' },
        { id: 'branches', label: '分支覆盖率', unit: '%' },
      ],
      entries: [
        {
          path: 'src',
          label: 'src/',
          values: { lines: 86.4, branches: 78.2 },
          children: [
            { path: 'src/core', label: 'core/', values: { lines: 92.1, branches: 85.0 }, tone: 'good' },
            { path: 'src/api', label: 'api/', values: { lines: 81.3, branches: 72.5 }, tone: 'warn' },
          ],
        },
      ],
    },
  ],
};

writeFileSync(join(outDir, 'tab.json'), JSON.stringify(tab, null, 2), 'utf8');
console.log(\`Wrote declarative tab.json for \${repo} at \${label}\`);
`,
      },
    ],
  },
  {
    id: 'custom-app-starter',
    name: '自定义静态子应用模板（需独立看板域名）',
    render_mode: 'custom_app',
    entry_command: 'python3 collect.py',
    runtime: { github_read: false, checkout_default_branch: false, timeout_seconds: 180 },
    triggers: { webhooks: [], schedule: { cron: '15 */3 * * *', timezone: 'Asia/Shanghai' }, cooldown_ms: 300000 },
    files: [
      {
        path: 'collect.py',
        encoding: 'utf8',
        content: `import datetime
import json
import os
from pathlib import Path

out_dir = Path(os.environ["BOARD_OUT_DIR"])
out_dir.mkdir(parents=True, exist_ok=True)
payload = {
    "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
    "repo": os.environ.get("BOARD_REPO", ""),
    "metrics": [{"name": "示例指标", "value": 42}],
}
(out_dir / "metrics.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
print("Wrote metrics.json")
`,
      },
      {
        path: 'app/index.html',
        encoding: 'utf8',
        content: `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>自定义子应用</title>
  <link rel="stylesheet" href="./style.css">
</head>
<body>
  <main id="app">载入中…</main>
  <script src="./app.js"></script>
</body>
</html>
`,
      },
      {
        path: 'app/app.js',
        encoding: 'utf8',
        content: `(async () => {
  const slug = location.pathname.split('/apps/')[1]?.split('/')[0] || '';
  const root = document.getElementById('app');
  let lastHeight = 0;
  const notifyHeight = () => {
    if (window.parent && window.parent !== window) {
      const nextHeight = Math.max(document.body.scrollHeight, document.body.offsetHeight);
      if (nextHeight && nextHeight !== lastHeight) {
        lastHeight = nextHeight;
        window.parent.postMessage({ type: 'board:resize', slug, height: nextHeight }, location.origin);
      }
    }
  };
  const syncHash = () => {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'board:hash', slug, hash: location.hash.replace(/^#/, '') }, location.origin);
    }
  };
  window.addEventListener('hashchange', syncHash);
  window.addEventListener('message', (ev) => {
    if (ev.origin === location.origin && ev.data?.type === 'board:hash' && typeof ev.data.hash === 'string') {
      const target = ev.data.hash ? '#' + ev.data.hash : '';
      if (location.hash !== target) {
        history.replaceState(null, '', target || (location.pathname + location.search));
      }
    }
  });
  try {
    const res = await fetch(\`../../data/ext/\${encodeURIComponent(slug)}/metrics.json\`, { cache: 'no-store' });
    const data = await res.json();
    root.textContent = \`已载入 \${data.repo}（\${data.generated_at}）：\${JSON.stringify(data.metrics)}\`;
  } catch (fetchFailure) {
    root.textContent = '数据读取失败：' + String(fetchFailure);
  }
  notifyHeight();
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(notifyHeight).observe(document.body);
  }
})();
`,
      },
      {
        path: 'app/style.css',
        encoding: 'utf8',
        content: `body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; color: #17243b; }\n`,
      },
    ],
  },
];

function boardExtensionFormatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function boardExtensionFormatDuration(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

function boardExtensionStatusBadge(status) {
  const map = {
    succeeded: ['成功', 'status-success'],
    failed: ['失败', 'status-danger'],
    rejected: ['已拦截', 'status-warning'],
    running: ['运行中', 'status-info'],
    queued: ['排队中', 'status-info'],
  };
  const [label, cls] = map[status] || ['未运行', 'status-neutral'];
  return element('span', label, `status ${cls}`);
}

function boardExtensionTriggerSummary(triggers) {
  const parts = [];
  const webhooks = Array.isArray(triggers?.webhooks) ? triggers.webhooks : [];
  if (webhooks.length) {
    const names = [...new Set(webhooks.map(w => w.event))].join('/');
    parts.push(`Webhook ${webhooks.length} 条（${names}）`);
  }
  if (triggers?.schedule?.cron) {
    parts.push(`定时 ${triggers.schedule.cron} (${triggers.schedule.timezone || 'UTC'})`);
  }
  return parts.length ? parts.join(' · ') : '仅手动 / 助手触发';
}

function boardExtensionUtf8Bytes(str) {
  const s = String(str || '');
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(s).length;
  return encodeURIComponent(s).replace(/%[A-F\d]{2}/gi, '_').length;
}

function boardExtensionTotalBytes(files) {
  let total = 0;
  for (const f of files || []) {
    if (f.encoding === 'base64') total += Math.floor((String(f.content || '').replace(/\s+/g, '').length * 3) / 4);
    else total += boardExtensionUtf8Bytes(f.content);
  }
  return total;
}

function renderBoardRunResultPanel(run) {
  const panel = element('section', '', 'board-ext-run-panel');
  panel.setAttribute('data-testid', 'board-ext-run-result');
  const head = element('div', '', 'board-ext-run-head');
  const modeLabel = run.mode === 'dry_run' ? '试跑（Dry-run，未改动线上快照）' : '正式采集发布';
  head.append(
    boardExtensionStatusBadge(run.status),
    element('strong', `${modeLabel} · v${run.version}`),
    element('span', `耗时 ${boardExtensionFormatDuration(run.duration_ms)}`, 'muted'),
    element('span', `产出 ${run.output_files ?? 0} 个文件（${boardExtensionFormatBytes(run.output_bytes ?? 0)}）`, 'muted'),
  );
  panel.append(head);

  if (run.error_code || run.error_message) {
    const errBox = element('p', '', 'view-error');
    errBox.setAttribute('role', 'alert');
    const mapped = run.error_code && Object.hasOwn(boardExtensionErrorHints, run.error_code)
      ? boardExtensionErrorHints[run.error_code]
      : '';
    errBox.textContent = [mapped, run.error_code ? `[${run.error_code}]` : '', run.error_message || ''].filter(Boolean).join(' ');
    panel.append(errBox);
  }

  if (run.preview && typeof run.preview === 'object') {
    const preview = run.preview;
    const metaRows = [];
    if (typeof preview.schema_valid === 'boolean') {
      const summary = preview.schema_summary;
      metaRows.push([
        '协议校验',
        preview.schema_valid
          ? `通过 launchpad.board-tab/v1（${summary?.section_count ?? 0} 个区块：${(summary?.section_types || []).join(', ') || '无'}）`
          : `未通过（${Array.isArray(preview.schema_errors) ? preview.schema_errors.length : 0} 处错误）`,
      ]);
    }
    if (Array.isArray(preview.files)) {
      metaRows.push([
        '产出数据文件',
        preview.files.length
          ? preview.files.map(f => `${f.path} (${boardExtensionFormatBytes(f.bytes)})`).join('、')
          : '无',
      ]);
    }
    if (Array.isArray(preview.app_files) && preview.app_files.length) {
      metaRows.push([
        '子应用静态文件',
        preview.app_files.map(f => `${f.path} (${boardExtensionFormatBytes(f.bytes)})`).join('、'),
      ]);
    }
    if (metaRows.length) panel.append(facts(metaRows));

    if (Array.isArray(preview.schema_errors) && preview.schema_errors.length) {
      const errList = element('ul', '', 'board-ext-schema-errors');
      for (const item of preview.schema_errors) {
        errList.append(element('li', `${item.path}: ${item.message}`));
      }
      panel.append(errList);
    }

    if (preview.tab_preview) {
      const det = document.createElement('details');
      det.className = 'board-ext-preview-details';
      const sum = element('summary', preview.tab_preview.truncated ? '查看声明式预览摘要（已截断）' : '查看声明式 tab.json 预览');
      const pre = element('pre', JSON.stringify(preview.tab_preview, null, 2), 'board-ext-log');
      det.append(sum, pre);
      panel.append(det);
    }
  }

  if (run.log_excerpt) {
    const logDetails = document.createElement('details');
    logDetails.className = 'board-ext-preview-details';
    logDetails.open = run.status !== 'succeeded';
    logDetails.append(
      element('summary', '查看执行日志（已脱敏）'),
      element('pre', run.log_excerpt, 'board-ext-log'),
    );
    panel.append(logDetails);
  }
  return panel;
}

function projectBoardExtensionsSection(ctx) {
  const { repoId, board, boardOrigin, canConfigure, isSuperAdmin, live } = ctx;
  const root = element('div', '', 'board-ext-container');
  root.setAttribute('data-testid', 'board-extensions-card');

  let extensions = [];
  let secretEnvs = [];
  let sshTargets = [];
  let mode = 'list'; // 'list' | 'editor' | 'runs'
  let activeSlug = null;
  let activeDetail = null;
  let activeRuns = [];
  let lastRunResult = null;
  let flashText = '';
  let loadError = '';
  let loadSeq = 0;

  const hasIndependentOrigin = Boolean(boardOrigin?.origin);

  const loadList = async (flash = '') => {
    const seq = ++loadSeq;
    flashText = flash;
    loadError = '';
    try {
      const reqs = [api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions`)];
      if (canConfigure) {
        reqs.push(api(`/api/repositories/${encodeURIComponent(repoId)}/secrets`).catch(() => ({ environments: [] })));
        reqs.push(api(`/api/repositories/${encodeURIComponent(repoId)}/ssh-targets`).catch(() => ({ targets: [] })));
      }
      const [extRes, secRes, sshRes] = await Promise.all(reqs);
      if (!live() || seq !== loadSeq) return;
      extensions = Array.isArray(extRes?.extensions) ? extRes.extensions : [];
      if (secRes) secretEnvs = Array.isArray(secRes.environments) ? secRes.environments : [];
      if (sshRes) sshTargets = Array.isArray(sshRes.targets) ? sshRes.targets : [];
      mode = 'list';
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      loadError = boardExtensionErrorMessage(err);
      render();
    }
  };

  const openEditor = async (slug = null, flash = '') => {
    flashText = flash;
    lastRunResult = null;
    if (!slug) {
      activeSlug = null;
      activeDetail = null;
      mode = 'editor';
      render();
      return;
    }
    const seq = ++loadSeq;
    const loadingCard = card('自定义扩展页签', 'h2');
    loadingCard.append(consoleState('正在读取扩展详情', `正在加载扩展 ${slug} 的配置、脚本源码与版本历史。`, { tone: 'loading' }));
    root.replaceChildren(loadingCard);
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(slug)}`);
      if (!live() || seq !== loadSeq) return;
      activeSlug = slug;
      activeDetail = res.extension;
      mode = 'editor';
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      loadError = boardExtensionErrorMessage(err);
      mode = 'list';
      render();
    }
  };

  const openRuns = async (slug, runToHighlight = null) => {
    const seq = ++loadSeq;
    flashText = '';
    lastRunResult = runToHighlight;
    activeSlug = slug;
    const loadingCard = card('自定义扩展页签', 'h2');
    loadingCard.append(consoleState('正在读取运行记录', `正在加载扩展 ${slug} 的近期采集与试跑记录。`, { tone: 'loading' }));
    root.replaceChildren(loadingCard);
    try {
      const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(slug)}/runs?limit=25`);
      if (!live() || seq !== loadSeq) return;
      activeRuns = Array.isArray(res?.runs) ? res.runs : [];
      mode = 'runs';
      render();
    } catch (err) {
      if (!live() || seq !== loadSeq) return;
      loadError = boardExtensionErrorMessage(err);
      mode = 'list';
      render();
    }
  };

  const renderListView = () => {
    const box = card('自定义扩展页签', 'h2');
    const headRow = element('div', '', 'board-ext-head-bar');
    headRow.append(
      note('在项目电脑内按 Webhook 或定时确定性运行采集脚本（零 LLM Token），产出 launchpad.board-tab/v1 声明式页签或独立域名静态子应用。'),
    );
    if (canConfigure) {
      const createBtn = button('新建扩展页签', () => void openEditor(null), 'btn-primary');
      createBtn.setAttribute('data-testid', 'board-ext-create-btn');
      headRow.append(createBtn);
    }
    box.append(headRow);

    if (!hasIndependentOrigin) {
      box.append(note('当前未配置独立公开看板域名：可先保存停用草稿并试跑（dry_run）；须先由超级管理员在「全局设置 → 公网与外部接入」配置独立公开看板域名后，才能启用或发布扩展。'));
    }
    if (flashText) {
      const p = element('p', flashText, 'view-success flash');
      p.setAttribute('role', 'status');
      box.append(p);
    }
    if (loadError) {
      box.append(consoleState('读取扩展列表失败', loadError, { tone: 'error', retry: () => void loadList(), retryLabel: '重试' }));
      return box;
    }

    if (lastRunResult) {
      box.append(renderBoardRunResultPanel(lastRunResult));
    }

    if (!extensions.length) {
      const empty = consoleState(
        '尚未创建自定义扩展页签',
        '可在此编写 Python / Node.js 采集脚本并绑定只读项目密钥环境或 SSH 主机，自动生成趋势图、场景矩阵、分组表与覆盖率目录树，也可直接对话个人管理助手协助编写并试跑。',
        { tone: 'neutral' },
      );
      box.append(empty);
      return box;
    }

    const list = element('div', '', 'board-ext-list');
    const actionErr = element('p', '', 'view-error');
    actionErr.setAttribute('role', 'alert');

    for (const ext of extensions) {
      const item = element('article', '', 'board-ext-item');
      item.dataset.extSlug = ext.slug;

      const top = element('div', '', 'board-ext-item-head');
      const titleGroup = element('div', '', 'board-ext-item-title');
      titleGroup.append(
        element('h3', ext.title),
        element('code', ext.slug, 'project-board-tab-slug'),
        element('span', ext.render_mode === 'custom_app' ? '自定义子应用' : '声明式', 'status status-info'),
        element('span', ext.enabled ? '已启用' : '已停用', `status ${ext.enabled ? 'status-success' : 'status-neutral'}`),
        element('span', ext.active_version === ext.latest_version ? `v${ext.active_version}` : `v${ext.active_version}（最新 v${ext.latest_version}）`, 'project-board-tab-slug'),
        boardExtensionStatusBadge(ext.last_status),
      );
      top.append(titleGroup);

      const metaPairs = [
        ['触发方式', boardExtensionTriggerSummary(ext.triggers)],
        ['最近采集', ext.last_collected_at ? timestamp(new Date(ext.last_collected_at).toISOString()) : '尚未采集'],
      ];
      if (ext.next_scheduled_at) {
        metaPairs.push(['下次计划采集', timestamp(new Date(ext.next_scheduled_at).toISOString())]);
      }
      const grants = [];
      if (ext.runtime?.secret_environment) grants.push(`密钥环境 ${ext.runtime.secret_environment}`);
      if (ext.runtime?.ssh_target_aliases?.length) grants.push(`SSH ${ext.runtime.ssh_target_aliases.join(', ')}`);
      if (ext.runtime?.github_read) grants.push('GitHub 只读');
      if (ext.runtime?.checkout_default_branch) grants.push('默认分支检出');
      metaPairs.push(['运行授权', grants.length ? grants.join(' · ') : '无额外凭据']);

      item.append(top, facts(metaPairs));
      if (ext.last_error) {
        item.append(note(`最近异常：${ext.last_error}`));
      }

      const actions = element('div', '', 'board-ext-actions');
      if (canConfigure) {
        const toggleBtn = button(ext.enabled ? '停用' : '启用', async () => {
          toggleBtn.disabled = true;
          actionErr.textContent = '';
          try {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(ext.slug)}`, 'PUT', {
              expected_revision: ext.revision,
              enabled: !ext.enabled,
            });
            if (!live()) return;
            await loadList(ext.enabled ? `已停用扩展「${ext.title}」。` : `已启用扩展「${ext.title}」。`);
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardExtensionErrorMessage(err);
            toggleBtn.disabled = false;
          }
        }, 'quiet');
        actions.append(toggleBtn);

        const pubBtn = button('立即采集', async () => {
          pubBtn.disabled = true;
          actionErr.textContent = '';
          try {
            const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(ext.slug)}/runs`, 'POST', { mode: 'publish' });
            if (!live()) return;
            lastRunResult = res.run || null;
            await loadList(res.run?.status === 'succeeded' ? `扩展「${ext.title}」采集并发布成功。` : '');
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardExtensionErrorMessage(err);
            pubBtn.disabled = false;
          }
        }, 'btn-secondary');
        pubBtn.disabled = !hasIndependentOrigin || !board.enabled || !ext.enabled;
        if (!hasIndependentOrigin) pubBtn.title = '请先配置公开看板独立域名';
        else if (!board.enabled) pubBtn.title = '请先开启项目公开看板';
        else if (!ext.enabled) pubBtn.title = '请先启用该扩展';
        actions.append(pubBtn);

        const dryBtn = button('试跑', async () => {
          dryBtn.disabled = true;
          actionErr.textContent = '';
          try {
            const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(ext.slug)}/runs`, 'POST', { mode: 'dry_run' });
            if (!live()) return;
            await openRuns(ext.slug, res.run || null);
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardExtensionErrorMessage(err);
            dryBtn.disabled = false;
          }
        }, 'quiet');
        actions.append(dryBtn);

        const editBtn = button('编辑', () => void openEditor(ext.slug), 'quiet');
        actions.append(editBtn);
      }

      const runsBtn = button('运行记录', () => void openRuns(ext.slug), 'quiet');
      actions.append(runsBtn);

      if (canConfigure) {
        const delBtn = button('删除', async () => {
          if (!await askConfirm({
            title: `删除扩展「${ext.title}」？`,
            body: [`将永久删除扩展 ${ext.slug} 的全部历史版本、运行记录、私有增量状态目录及线上公开数据。`, '此操作不可撤销。'],
            action: '确认删除',
          })) return;
          delBtn.disabled = true;
          actionErr.textContent = '';
          try {
            await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(ext.slug)}`, 'DELETE', {});
            if (!live()) return;
            lastRunResult = null;
            await loadList(`已删除扩展「${ext.title}」。`);
          } catch (err) {
            if (!live()) return;
            actionErr.textContent = boardExtensionErrorMessage(err);
            delBtn.disabled = false;
          }
        }, 'quiet destructive');
        actions.append(delBtn);
      }

      item.append(actions);
      list.append(item);
    }

    box.append(actionErr, list);
    return box;
  };

  const renderEditorView = () => {
    const isEdit = Boolean(activeDetail);
    const defaultTpl = BOARD_EXTENSION_TEMPLATES[0];
    const state = {
      slug: isEdit ? activeDetail.slug : '',
      title: isEdit ? activeDetail.title : '',
      sort_order: isEdit ? activeDetail.sort_order : 100,
      enabled: isEdit ? activeDetail.enabled : hasIndependentOrigin,
      render_mode: isEdit ? activeDetail.render_mode : 'declarative',
      entry_command: isEdit ? activeDetail.current_version.entry_command : defaultTpl.entry_command,
      summary: isEdit ? (activeDetail.current_version.summary || '') : 'Initial version',
      files: (isEdit ? (activeDetail.current_version.files || []) : defaultTpl.files).map(f => ({
        path: f.path,
        content: f.content,
        encoding: f.encoding || 'utf8',
        executable: Boolean(f.executable),
      })),
      webhooks: (isEdit ? (activeDetail.triggers?.webhooks || []) : []).map(w => ({
        event: w.event || 'workflow_run',
        action: w.action || '',
        workflow: w.workflow || '',
        branch: w.branch || '',
        conclusions: Array.isArray(w.conclusions) ? w.conclusions.join(', ') : '',
      })),
      scheduleCron: isEdit ? (activeDetail.triggers?.schedule?.cron || '') : '',
      scheduleTz: isEdit ? (activeDetail.triggers?.schedule?.timezone || 'Asia/Shanghai') : 'Asia/Shanghai',
      cooldownSec: Math.round(((isEdit ? activeDetail.triggers?.cooldown_ms : 300000) ?? 300000) / 1000),
      timeoutSec: isEdit ? (activeDetail.runtime?.timeout_seconds ?? 180) : 180,
      maxOutputMiB: Math.max(1, Math.round(((isEdit ? activeDetail.runtime?.max_output_bytes : 20 * 1024 * 1024) ?? (20 * 1024 * 1024)) / (1024 * 1024))),
      secretEnv: isEdit ? (activeDetail.runtime?.secret_environment || '') : '',
      sshAliases: new Set(isEdit ? (activeDetail.runtime?.ssh_target_aliases || []) : []),
      githubRead: isEdit ? Boolean(activeDetail.runtime?.github_read) : false,
      checkoutDefaultBranch: isEdit ? Boolean(activeDetail.runtime?.checkout_default_branch) : false,
      selectedFileIdx: 0,
    };

    const box = card(isEdit ? `编辑扩展：${activeDetail.title}` : '新建扩展页签', 'h2');
    box.setAttribute('data-testid', 'board-extension-editor');

    const topBar = element('div', '', 'board-ext-editor-bar');
    topBar.append(button('← 返回扩展列表', () => void loadList(), 'quiet'));
    if (isEdit) {
      topBar.append(element('span', `当前版本 v${activeDetail.active_version} · 修订号 r${activeDetail.revision}`, 'muted'));
    }
    box.append(topBar);

    if (flashText) {
      const p = element('p', flashText, 'view-success flash');
      p.setAttribute('role', 'status');
      box.append(p);
    }

    // Template bar.
    const tplBar = element('div', '', 'board-ext-template-bar');
    const tplSelect = document.createElement('select');
    tplSelect.name = 'ext_template';
    tplSelect.setAttribute('aria-label', '选择内置扩展模板');
    for (const tpl of BOARD_EXTENSION_TEMPLATES) {
      const opt = document.createElement('option');
      opt.value = tpl.id;
      opt.textContent = tpl.name;
      tplSelect.append(opt);
    }
    const applyTplBtn = button('套用模板', async () => {
      const tpl = BOARD_EXTENSION_TEMPLATES.find(t => t.id === tplSelect.value);
      if (!tpl) return;
      if (isEdit && !await askConfirm({
        title: '套用内置模板？',
        body: ['将替换编辑器中当前的入口命令与文件列表（尚未保存到服务器，可随时放弃）。'],
        action: '套用模板',
      })) return;
      state.render_mode = tpl.render_mode;
      renderModeSelect.value = tpl.render_mode;
      state.entry_command = tpl.entry_command;
      entryCmdInput.value = tpl.entry_command;
      state.files = tpl.files.map(f => ({ ...f, executable: Boolean(f.executable) }));
      state.selectedFileIdx = 0;
      if (!isEdit) {
        state.githubRead = Boolean(tpl.runtime?.github_read);
        githubReadWrap.querySelector('input').checked = state.githubRead;
        state.checkoutDefaultBranch = Boolean(tpl.runtime?.checkout_default_branch);
        checkoutWrap.querySelector('input').checked = state.checkoutDefaultBranch;
        state.webhooks = (tpl.triggers?.webhooks || []).map(w => ({
          event: w.event, action: w.action || '', workflow: w.workflow || '', branch: w.branch || '', conclusions: '',
        }));
        state.scheduleCron = tpl.triggers?.schedule?.cron || '';
        state.scheduleTz = tpl.triggers?.schedule?.timezone || 'Asia/Shanghai';
        cronInput.value = state.scheduleCron;
        tzInput.value = state.scheduleTz;
        renderWebhooks();
      }
      syncCustomAppHint();
      renderFileEditor();
    }, 'quiet');
    tplBar.append(field('内置模板一键填充', tplSelect), applyTplBtn);
    box.append(tplBar);

    const form = element('form', '', 'project-form');
    form.noValidate = true;

    // 1. Basic metadata.
    const slugInput = input('ext_slug', state.slug, {
      maxLength: 32,
      placeholder: '例如 e2e、coverage（小写字母/数字/连字符）',
      disabled: isEdit,
      required: true,
    });
    slugInput.addEventListener('input', () => { state.slug = slugInput.value; });

    const titleInput = input('ext_title', state.title, {
      maxLength: 64,
      placeholder: '例如 E2E 回归、覆盖率',
      required: true,
    });
    titleInput.addEventListener('input', () => { state.title = titleInput.value; });

    const sortInput = input('ext_sort_order', state.sort_order, { type: 'number', min: 0, max: 10000, step: 1 });
    sortInput.addEventListener('input', () => { state.sort_order = Number(sortInput.value); });

    const renderModeSelect = document.createElement('select');
    renderModeSelect.name = 'ext_render_mode';
    for (const [val, text] of [['declarative', '声明式页签（launchpad.board-tab/v1）'], ['custom_app', '自定义静态子应用（app/index.html）']]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = text;
      renderModeSelect.append(opt);
    }
    renderModeSelect.value = state.render_mode;

    const customAppHint = element('p', '', 'muted');
    const syncCustomAppHint = () => {
      if (!hasIndependentOrigin) {
        customAppHint.textContent = '提示：当前未配置独立公开看板域名，新建或保存扩展时请先取消勾选「启用该扩展页签」保存为停用草稿，或先在「全局设置 → 公网与外部接入」配置独立看板域名后再启用。';
      } else {
        customAppHint.textContent = '';
      }
    };
    renderModeSelect.addEventListener('change', () => {
      state.render_mode = renderModeSelect.value;
      syncCustomAppHint();
    });
    syncCustomAppHint();

    const enabledWrap = checkbox('ext_enabled', state.enabled, '启用该扩展页签（参与主动采集并在公开看板展示）');
    enabledWrap.querySelector('input').addEventListener('change', (ev) => { state.enabled = ev.target.checked; });

    const entryCmdInput = input('ext_entry_command', state.entry_command, {
      maxLength: 500,
      placeholder: '例如 python3 collect.py 或 node collect.mjs',
      required: true,
    });
    entryCmdInput.addEventListener('input', () => { state.entry_command = entryCmdInput.value; });

    const summaryInput = input('ext_summary', state.summary, {
      maxLength: 300,
      placeholder: '可选：说明本次代码修改内容，记入不可变版本历史',
    });
    summaryInput.addEventListener('input', () => { state.summary = summaryInput.value; });

    const metaGrid = element('div', '', 'board-ext-grid');
    metaGrid.append(
      field('Slug 标识符', slugInput),
      field('页签标题', titleInput),
      field('展示模式', renderModeSelect),
      field('排序权重（越小越靠前）', sortInput),
    );

    // 2. Triggers subsection.
    const triggerSec = element('div', '', 'project-board-subsection');
    triggerSec.append(element('h3', '主动触发配置（Webhook 与定时 Cron）'));
    const cronInput = input('ext_cron', state.scheduleCron, { placeholder: '留空不定时；例如 0 2 * * *' });
    cronInput.addEventListener('input', () => { state.scheduleCron = cronInput.value; });
    const tzInput = input('ext_timezone', state.scheduleTz, { placeholder: '例如 Asia/Shanghai 或 UTC' });
    tzInput.addEventListener('input', () => { state.scheduleTz = tzInput.value; });
    const cooldownInput = input('ext_cooldown_sec', state.cooldownSec, { type: 'number', min: 0, max: 86400, step: 1 });
    cooldownInput.addEventListener('input', () => { state.cooldownSec = Number(cooldownInput.value); });

    const schedGrid = element('div', '', 'project-board-thresholds');
    schedGrid.append(
      field('Cron 表达式（5 段）', cronInput),
      field('时区（IANA）', tzInput),
      field('最小采集间隔（秒）', cooldownInput),
    );
    triggerSec.append(schedGrid);
    if (isEdit && activeDetail.next_scheduled_at) {
      triggerSec.append(note(`当前已生效的下次计划采集时间：${timestamp(new Date(activeDetail.next_scheduled_at).toISOString())}`));
    }

    const webhookList = element('div', '', 'board-ext-webhook-list');
    const renderWebhooks = () => {
      webhookList.replaceChildren();
      if (!state.webhooks.length) {
        webhookList.append(note('尚未配置 Webhook 事件规则；可添加 workflow_run / push / release 规则实现事件完成即采集。'));
      } else {
        state.webhooks.forEach((rule, idx) => {
          const row = element('div', '', 'board-ext-webhook-row');
          const evSel = document.createElement('select');
          for (const evName of ['workflow_run', 'push', 'release']) {
            const opt = document.createElement('option');
            opt.value = evName;
            opt.textContent = evName;
            evSel.append(opt);
          }
          evSel.value = rule.event;
          evSel.addEventListener('change', () => { rule.event = evSel.value; });

          const wfInp = input(`wh_wf_${idx}`, rule.workflow, { placeholder: 'workflow 路径/名称（可选）' });
          wfInp.addEventListener('input', () => { rule.workflow = wfInp.value; });
          const brInp = input(`wh_br_${idx}`, rule.branch, { placeholder: '分支过滤（可选，如 main）' });
          brInp.addEventListener('input', () => { rule.branch = brInp.value; });
          const concInp = input(`wh_conc_${idx}`, rule.conclusions, { placeholder: '结论（可选，如 success,failure）' });
          concInp.addEventListener('input', () => { rule.conclusions = concInp.value; });
          const rmBtn = button('删除', () => {
            state.webhooks.splice(idx, 1);
            renderWebhooks();
          }, 'quiet destructive');

          row.append(
            field('事件', evSel),
            field('Workflow', wfInp),
            field('分支', brInp),
            field('结论过滤', concInp),
            rmBtn,
          );
          webhookList.append(row);
        });
      }
    };
    renderWebhooks();
    const addWhBtn = button('添加 Webhook 规则', () => {
      if (state.webhooks.length >= 10) return;
      state.webhooks.push({ event: 'workflow_run', action: 'completed', workflow: '', branch: '', conclusions: '' });
      renderWebhooks();
    }, 'quiet');
    const whActions = element('div', '', 'actions');
    whActions.append(addWhBtn);
    triggerSec.append(webhookList, whActions);

    // 3. Runtime & narrow grant bindings.
    const runtimeSec = element('div', '', 'project-board-subsection');
    runtimeSec.append(
      element('h3', '运行授权与配额边界'),
      note('采集脚本运行在项目电脑隔离工作区，不消耗 LLM Token。绑定的项目密钥环境仅签发单环境只读短时 rsec_… 令牌，不会暴露其他环境。'),
    );

    const secretSelect = document.createElement('select');
    secretSelect.name = 'ext_secret_environment';
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = '不绑定密钥环境';
    secretSelect.append(noneOpt);
    const knownEnvNames = new Set();
    for (const env of secretEnvs) {
      const name = String(env.name || '');
      if (!name || knownEnvNames.has(name)) continue;
      knownEnvNames.add(name);
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = env.description ? `${name} — ${env.description}` : name;
      secretSelect.append(opt);
    }
    if (state.secretEnv && !knownEnvNames.has(state.secretEnv)) {
      const opt = document.createElement('option');
      opt.value = state.secretEnv;
      opt.textContent = `${state.secretEnv}（当前已绑定）`;
      secretSelect.append(opt);
    }
    secretSelect.value = state.secretEnv;
    secretSelect.addEventListener('change', () => { state.secretEnv = secretSelect.value; });

    const timeoutInput = input('ext_timeout_seconds', state.timeoutSec, { type: 'number', min: 10, max: 900, step: 1 });
    timeoutInput.addEventListener('input', () => { state.timeoutSec = Number(timeoutInput.value); });

    const maxOutLimit = isSuperAdmin ? 100 : 20;
    const maxOutInput = input('ext_max_output_mib', state.maxOutputMiB, { type: 'number', min: 1, max: maxOutLimit, step: 1 });
    maxOutInput.addEventListener('input', () => { state.maxOutputMiB = Number(maxOutInput.value); });

    const runtimeGrid = element('div', '', 'project-board-thresholds');
    runtimeGrid.append(
      field('绑定密钥环境（单选只读）', secretSelect),
      field('脚本超时（秒，10–900）', timeoutInput),
      field(`输出体积上限（MiB，≤${maxOutLimit}）`, maxOutInput),
    );

    const githubReadWrap = checkbox('ext_github_read', state.githubRead, '签发单仓只读 GitHub 令牌（仅 GitHub App 仓库，自动注入 GITHUB_TOKEN）');
    githubReadWrap.querySelector('input').addEventListener('change', (ev) => { state.githubRead = ev.target.checked; });
    const checkoutWrap = checkbox('ext_checkout_default_branch', state.checkoutDefaultBranch, '只读检出仓库默认分支至 $BOARD_REPO_DIR');
    checkoutWrap.querySelector('input').addEventListener('change', (ev) => { state.checkoutDefaultBranch = ev.target.checked; });

    const sshGroup = element('div', '', 'board-ext-ssh-group');
    sshGroup.append(element('strong', '绑定已验证 SSH 主机（多选，可选）'));
    if (!sshTargets.length && !state.sshAliases.size) {
      sshGroup.append(note('当前项目无已绑定的 SSH 远程主机。'));
    } else {
      const sshList = element('div', '', 'board-ext-ssh-list');
      const seenAliases = new Set();
      for (const t of sshTargets) {
        const alias = String(t.alias || '');
        if (!alias) continue;
        seenAliases.add(alias);
        const verified = t.verified === true;
        const caption = verified
          ? `${alias}${t.destination ? ` (${t.destination})` : ''}`
          : `${alias}（尚未验证，不可选用）`;
        const wrap = checkbox(`ext_ssh_${alias}`, state.sshAliases.has(alias), caption);
        const boxInput = wrap.querySelector('input');
        boxInput.disabled = !verified && !state.sshAliases.has(alias);
        boxInput.addEventListener('change', () => {
          if (boxInput.checked) state.sshAliases.add(alias);
          else state.sshAliases.delete(alias);
        });
        sshList.append(wrap);
      }
      for (const alias of state.sshAliases) {
        if (seenAliases.has(alias)) continue;
        const wrap = checkbox(`ext_ssh_${alias}`, true, `${alias}（已绑定）`);
        wrap.querySelector('input').addEventListener('change', (ev) => {
          if (ev.target.checked) state.sshAliases.add(alias);
          else state.sshAliases.delete(alias);
        });
        sshList.append(wrap);
      }
      sshGroup.append(sshList);
    }

    runtimeSec.append(runtimeGrid, githubReadWrap, checkoutWrap, sshGroup);

    // 4. Multi-file code editor.
    const codeSec = element('div', '', 'project-board-subsection');
    codeSec.append(
      element('h3', '脚本与静态文件包'),
      note('支持多文件组织（如 collect.py、helper.py、app/index.html）；保存时自动做凭据防泄漏校验，内容变更将生成不可变新版本。'),
    );
    const fileEditorHost = element('div', '', 'board-ext-code-editor');

    const renderFileEditor = () => {
      if (!state.files.length) {
        state.files.push({ path: 'collect.py', content: '', encoding: 'utf8', executable: false });
      }
      if (state.selectedFileIdx >= state.files.length) state.selectedFileIdx = state.files.length - 1;
      const curFile = state.files[state.selectedFileIdx];
      fileEditorHost.replaceChildren();

      const tabsBar = element('div', '', 'board-ext-file-tabs');
      tabsBar.setAttribute('role', 'tablist');
      state.files.forEach((f, idx) => {
        const btn = button(f.path, () => {
          state.selectedFileIdx = idx;
          renderFileEditor();
        }, idx === state.selectedFileIdx ? 'btn-secondary board-ext-file-tab active' : 'quiet board-ext-file-tab');
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', String(idx === state.selectedFileIdx));
        tabsBar.append(btn);
      });

      const addRow = element('div', '', 'board-ext-file-controls');
      const newPathInput = input('ext_new_file_path', '', { placeholder: '新文件路径，如 helper.py 或 app/index.html' });
      const fileCtrlErr = element('p', '', 'view-error');
      fileCtrlErr.setAttribute('role', 'alert');

      const addFileBtn = button('新建文件', () => {
        const p = newPathInput.value.trim();
        fileCtrlErr.textContent = '';
        if (!p || p.startsWith('/') || p.includes('..') || p.includes('\\')) {
          fileCtrlErr.textContent = '请输入合法的相对文件路径（不能包含 .. 或以 / 开头）。';
          return;
        }
        if (state.files.some(f => f.path.toLowerCase() === p.toLowerCase())) {
          fileCtrlErr.textContent = `文件 ${p} 已存在。`;
          return;
        }
        if (state.files.length >= 128) {
          fileCtrlErr.textContent = '单版本最多包含 128 个文件。';
          return;
        }
        state.files.push({ path: p, content: '', encoding: 'utf8', executable: false });
        state.selectedFileIdx = state.files.length - 1;
        renderFileEditor();
      }, 'quiet');

      const renameInput = input('ext_rename_file_path', curFile.path, { 'aria-label': '当前文件路径' });
      const renameBtn = button('重命名', () => {
        const next = renameInput.value.trim();
        fileCtrlErr.textContent = '';
        if (!next || next.startsWith('/') || next.includes('..') || next.includes('\\')) {
          fileCtrlErr.textContent = '路径格式无效。';
          return;
        }
        if (state.files.some((f, idx) => idx !== state.selectedFileIdx && f.path.toLowerCase() === next.toLowerCase())) {
          fileCtrlErr.textContent = `路径 ${next} 与其他文件重名。`;
          return;
        }
        curFile.path = next;
        renderFileEditor();
      }, 'quiet');

      const execWrap = checkbox('ext_file_exec', Boolean(curFile.executable), '可执行');
      execWrap.querySelector('input').addEventListener('change', (ev) => { curFile.executable = ev.target.checked; });

      const delFileBtn = button('删除此文件', () => {
        if (state.files.length <= 1) return;
        state.files.splice(state.selectedFileIdx, 1);
        state.selectedFileIdx = Math.max(0, state.selectedFileIdx - 1);
        renderFileEditor();
      }, 'quiet destructive');
      delFileBtn.disabled = state.files.length <= 1;

      addRow.append(newPathInput, addFileBtn, renameInput, renameBtn, execWrap, delFileBtn);

      const sizeLine = element('p', '', 'muted board-ext-file-meta');
      const updateSizeLine = () => {
        const curBytes = curFile.encoding === 'base64'
          ? Math.floor((String(curFile.content || '').replace(/\s+/g, '').length * 3) / 4)
          : boardExtensionUtf8Bytes(curFile.content);
        sizeLine.textContent = `当前文件：${curFile.path}（${curFile.encoding}，${boardExtensionFormatBytes(curBytes)}） · 共 ${state.files.length} / 128 个文件，总计 ${boardExtensionFormatBytes(boardExtensionTotalBytes(state.files))} / 8 MiB`;
      };
      updateSizeLine();

      fileEditorHost.append(tabsBar, addRow, fileCtrlErr, sizeLine);

      if (curFile.encoding === 'base64') {
        fileEditorHost.append(note('该文件为二进制（base64）资源，支持保留或删除，不支持在文本区直接编辑。'));
      } else {
        const editorArea = textarea('ext_file_content', curFile.content, {
          rows: 16,
          spellcheck: false,
          'aria-label': `编辑文件 ${curFile.path}`,
        });
        editorArea.className = 'board-ext-code-area';
        editorArea.addEventListener('input', () => {
          curFile.content = editorArea.value;
          updateSizeLine();
        });
        editorArea.addEventListener('keydown', (ev) => {
          if (ev.key === 'Tab') {
            ev.preventDefault();
            const start = editorArea.selectionStart;
            const end = editorArea.selectionEnd;
            editorArea.value = editorArea.value.slice(0, start) + '  ' + editorArea.value.slice(end);
            editorArea.selectionStart = editorArea.selectionEnd = start + 2;
            curFile.content = editorArea.value;
            updateSizeLine();
          }
        });
        fileEditorHost.append(editorArea);
      }
    };
    renderFileEditor();
    codeSec.append(fileEditorHost);

    // 5. Submit & Dry-run actions.
    const formError = element('p', '', 'view-error');
    formError.setAttribute('role', 'alert');
    const formStatus = element('p', '', 'muted');
    formStatus.setAttribute('role', 'status');
    const dryRunHost = element('div', '', 'board-ext-dryrun-host');
    if (lastRunResult) dryRunHost.append(renderBoardRunResultPanel(lastRunResult));

    const buildPayload = () => {
      const slug = state.slug.trim().toLowerCase();
      if (!isEdit && (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug) || ['overview', 'issues', 'prs', 'ci'].includes(slug))) {
        return { ok: false, error: boardExtensionErrorHints.invalid_board_extension_slug };
      }
      const title = state.title.trim();
      if (!title || title.length > 64) return { ok: false, error: boardExtensionErrorHints.invalid_board_extension_title };
      const entryCmd = state.entry_command.trim();
      if (!entryCmd || entryCmd.length > 500) return { ok: false, error: boardExtensionErrorHints.invalid_board_extension_command };
      if (!Number.isSafeInteger(state.timeoutSec) || state.timeoutSec < 10 || state.timeoutSec > 900) {
        return { ok: false, error: boardExtensionErrorHints.invalid_board_extension_timeout };
      }
      if (!Number.isSafeInteger(state.maxOutputMiB) || state.maxOutputMiB < 1 || state.maxOutputMiB > maxOutLimit) {
        return { ok: false, error: `输出体积上限需为 1–${maxOutLimit} MiB 之间的整数。` };
      }
      const cronTrim = state.scheduleCron.trim();
      const tzTrim = state.scheduleTz.trim() || 'UTC';
      const webhooks = state.webhooks.map(w => {
        const item = { event: w.event };
        if (w.action?.trim()) item.action = w.action.trim();
        if (w.workflow?.trim()) item.workflow = w.workflow.trim();
        if (w.branch?.trim()) item.branch = w.branch.trim();
        const concs = String(w.conclusions || '').split(/[,，\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
        if (concs.length) item.conclusions = concs;
        return item;
      });
      const files = state.files.map(f => ({
        path: f.path,
        content: f.content,
        encoding: f.encoding,
        ...(f.executable ? { executable: true } : {}),
      }));
      const runtime = {
        timeout_seconds: state.timeoutSec,
        secret_environment: state.secretEnv || null,
        ssh_target_aliases: [...state.sshAliases],
        github_read: Boolean(state.githubRead),
        checkout_default_branch: Boolean(state.checkoutDefaultBranch),
        max_output_bytes: state.maxOutputMiB * 1024 * 1024,
      };
      const triggers = {
        webhooks,
        schedule: cronTrim ? { cron: cronTrim, timezone: tzTrim } : null,
        cooldown_ms: Math.max(0, Math.min(86400, Number(state.cooldownSec) || 0)) * 1000,
      };
      const base = {
        title,
        sort_order: Number.isSafeInteger(state.sort_order) ? state.sort_order : 100,
        enabled: Boolean(state.enabled),
        render_mode: state.render_mode,
        entry_command: entryCmd,
        files,
        summary: state.summary.trim(),
        triggers,
        runtime,
      };
      return { ok: true, payload: isEdit ? { ...base, expected_revision: activeDetail.revision } : { ...base, slug } };
    };

    const saveBtn = element('button', isEdit ? '保存扩展变更' : '创建扩展页签', 'btn-primary');
    saveBtn.type = 'submit';
    saveBtn.setAttribute('data-testid', 'board-ext-save-btn');

    const actionsRow = element('div', '', 'actions form-actions');
    actionsRow.append(saveBtn);

    if (isEdit) {
      const dryRunBtn = button('试跑当前草稿 (Dry-run)', async () => {
        formError.textContent = '';
        formStatus.textContent = '';
        const built = buildPayload();
        if (!built.ok) { formError.textContent = built.error; return; }
        const payload = built.payload;
        dryRunBtn.disabled = true;
        saveBtn.disabled = true;
        formStatus.textContent = '正在项目电脑隔离工作区试跑当前草稿（不改动线上快照与私有状态）…';
        try {
          const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(activeDetail.slug)}/runs`, 'POST', {
            mode: 'dry_run',
            draft: {
              entry_command: payload.entry_command,
              files: payload.files,
              runtime: payload.runtime,
              render_mode: payload.render_mode,
            },
          });
          if (!live()) return;
          formStatus.textContent = res.run?.status === 'succeeded' ? '草稿试跑通过！可点击「保存扩展变更」正式保存。' : '草稿试跑结束，请查看下方诊断结果。';
          lastRunResult = res.run || null;
          if (lastRunResult) dryRunHost.replaceChildren(renderBoardRunResultPanel(lastRunResult));
          else dryRunHost.replaceChildren();
        } catch (err) {
          if (!live()) return;
          formStatus.textContent = '';
          formError.textContent = boardExtensionErrorMessage(err);
        } finally {
          if (live()) {
            dryRunBtn.disabled = false;
            saveBtn.disabled = false;
          }
        }
      }, 'btn-secondary');
      dryRunBtn.setAttribute('data-testid', 'board-ext-dryrun-btn');
      actionsRow.append(dryRunBtn);
    }

    form.append(
      metaGrid,
      customAppHint,
      enabledWrap,
      field('入口命令', entryCmdInput),
      field('本次版本说明', summaryInput),
      triggerSec,
      runtimeSec,
      codeSec,
      formStatus,
      formError,
      actionsRow,
    );

    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (saveBtn.disabled || !live()) return;
      formError.textContent = '';
      formStatus.textContent = '';
      const built = buildPayload();
      if (!built.ok) { formError.textContent = built.error; return; }
      const payload = built.payload;
      saveBtn.disabled = true;
      formStatus.textContent = isEdit ? '正在保存扩展配置与脚本…' : '正在创建看板扩展…';
      try {
        if (isEdit) {
          const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(activeDetail.slug)}`, 'PUT', payload);
          if (!live()) return;
          await openEditor(activeDetail.slug, res.version_created ? `已保存并生成新版本 v${res.extension.active_version}。` : '扩展配置已保存。');
        } else {
          const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions`, 'POST', payload);
          if (!live()) return;
          await openEditor(res.extension.slug, `扩展「${res.extension.title}」已创建（v1），现在可点击「试跑当前草稿」验证采集输出。`);
        }
      } catch (err) {
        if (!live()) return;
        formStatus.textContent = '';
        formError.textContent = boardExtensionErrorMessage(err);
        if (err?.code === 'board_extension_revision_conflict' && isEdit) {
          formError.append(' ', button('重新读取最新版本', () => void openEditor(activeDetail.slug), 'quiet'));
        }
        saveBtn.disabled = false;
      }
    });

    box.append(form, dryRunHost);

    // 6. Immutable version history & rollback (edit mode only).
    if (isEdit && Array.isArray(activeDetail.versions) && activeDetail.versions.length) {
      const verSec = element('div', '', 'project-board-subsection');
      verSec.setAttribute('data-testid', 'board-ext-versions');
      verSec.append(
        element('h3', '不可变版本历史与回滚'),
        note('每次修改入口命令或文件都会生成新的不可变版本，可随时查看任意历史源码、试跑或一键回滚。'),
      );
      const verList = element('div', '', 'board-ext-version-list');
      const verErr = element('p', '', 'view-error');
      verErr.setAttribute('role', 'alert');

      for (const ver of activeDetail.versions) {
        const row = element('div', '', 'board-ext-version-row');
        const info = element('div', '', 'board-ext-version-info');
        const badges = element('div', '', 'board-ext-item-title');
        badges.append(element('strong', `v${ver.version}`));
        if (ver.version === activeDetail.active_version) {
          badges.append(element('span', '当前生效', 'status status-success'));
        }
        badges.append(
          element('code', ver.entry_command, 'project-board-tab-slug'),
          element('span', `${ver.file_count} 文件 · ${boardExtensionFormatBytes(ver.total_bytes)}`, 'muted'),
          element('span', timestamp(ver.created_at), 'muted'),
        );
        info.append(badges);
        if (ver.summary) info.append(note(ver.summary));

        const vActions = element('div', '', 'board-ext-actions');
        vActions.append(button('载入源码', async () => {
          verErr.textContent = '';
          try {
            const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(activeDetail.slug)}/versions/${ver.version}`);
            if (!live()) return;
            state.entry_command = res.version.entry_command;
            entryCmdInput.value = state.entry_command;
            state.files = (res.version.files || []).map(f => ({ ...f, executable: Boolean(f.executable) }));
            state.selectedFileIdx = 0;
            renderFileEditor();
            formStatus.textContent = `已将 v${ver.version} 源码载入编辑器草稿（尚未保存）。`;
          } catch (err) {
            if (!live()) return;
            verErr.textContent = boardExtensionErrorMessage(err);
          }
        }, 'quiet'));

        vActions.append(button('试跑此版本', async () => {
          verErr.textContent = '';
          formStatus.textContent = `正在试跑历史版本 v${ver.version}…`;
          try {
            const res = await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(activeDetail.slug)}/runs`, 'POST', {
              mode: 'dry_run',
              version: ver.version,
            });
            if (!live()) return;
            formStatus.textContent = `v${ver.version} 试跑完成。`;
            lastRunResult = res.run || null;
            if (lastRunResult) dryRunHost.replaceChildren(renderBoardRunResultPanel(lastRunResult));
          else dryRunHost.replaceChildren();
          } catch (err) {
            if (!live()) return;
            formStatus.textContent = '';
            verErr.textContent = boardExtensionErrorMessage(err);
          }
        }, 'quiet'));

        if (ver.version !== activeDetail.active_version) {
          vActions.append(button('回滚至此版本', async () => {
            if (!await askConfirm({
              title: `回滚扩展到 v${ver.version}？`,
              body: [`将把 ${activeDetail.slug} 的生效版本从 v${activeDetail.active_version} 切换为 v${ver.version}。`, '下次定时/Webhook 或手动采集将执行 v' + ver.version + '。'],
              action: '确认回滚',
            })) return;
            verErr.textContent = '';
            try {
              await api(`/api/repositories/${encodeURIComponent(repoId)}/board/extensions/${encodeURIComponent(activeDetail.slug)}/rollback`, 'POST', {
                expected_revision: activeDetail.revision,
                version: ver.version,
              });
              if (!live()) return;
              await openEditor(activeDetail.slug, `已回滚至 v${ver.version}。`);
            } catch (err) {
              if (!live()) return;
              verErr.textContent = boardExtensionErrorMessage(err);
            }
          }, 'quiet'));
        }

        row.append(info, vActions);
        verList.append(row);
      }
      verSec.append(verErr, verList);
      box.append(verSec);
    }

    return box;
  };

  const renderRunsView = () => {
    const ext = extensions.find(e => e.slug === activeSlug);
    const box = card(`扩展运行记录：${ext ? ext.title : activeSlug}`, 'h2');
    box.setAttribute('data-testid', 'board-extension-runs');

    const topBar = element('div', '', 'board-ext-editor-bar');
    topBar.append(
      button('← 返回扩展列表', () => void loadList(), 'quiet'),
      button('刷新记录', () => void openRuns(activeSlug, lastRunResult), 'quiet'),
    );
    box.append(topBar);

    if (lastRunResult) {
      box.append(renderBoardRunResultPanel(lastRunResult));
    }

    if (!activeRuns.length) {
      box.append(consoleState('暂无运行记录', '该扩展尚未执行过采集或试跑。', { tone: 'neutral' }));
      return box;
    }

    const list = element('div', '', 'board-ext-run-list');
    for (const run of activeRuns) {
      if (lastRunResult && run.id === lastRunResult.id) continue;
      list.append(renderBoardRunResultPanel(run));
    }
    if (list.childElementCount) box.append(list);
    return box;
  };

  const render = () => {
    if (mode === 'editor') root.replaceChildren(renderEditorView());
    else if (mode === 'runs') root.replaceChildren(renderRunsView());
    else root.replaceChildren(renderListView());
  };

  const loadingCard = card('自定义扩展页签', 'h2');
  loadingCard.append(consoleState('正在读取扩展列表', '正在加载本项目的自定义公开看板扩展。', { tone: 'loading' }));
  root.append(loadingCard);
  void loadList();
  return root;
}
