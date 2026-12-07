// Pure SVG geometry & DOM renderers for the Repository Overview 6-dimension health radar and 12-run trend chart (#1564).
// Zero external chart libraries, zero inline styles (strict CSP compliant), all colors via static/overview.css + static/shell.css tokens.

const SVG_NS = 'http://www.w3.org/2000/svg';

const CARETAKING_RADAR_DIMENSIONS = [
  { key: 'docs', name: '文档清晰度', defaultTarget: 80 },
  { key: 'dx', name: '开发友好度', defaultTarget: 80 },
  { key: 'architecture', name: '架构清晰度', defaultTarget: 80 },
  { key: 'testing', name: '测试完备度', defaultTarget: 80 },
  { key: 'ci_delivery', name: 'CI 与交付健康', defaultTarget: 80 },
  { key: 'security_hygiene', name: '安全与仓库卫生', defaultTarget: 80 },
];

const CARETAKING_LEVEL_LABELS = {
  1: 'L1 起步',
  2: 'L2 初步',
  3: 'L3 可用',
  4: 'L4 稳健',
  5: 'L5 卓越',
};

function clampScore(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function roundCoord(value) {
  return Math.round(value * 100) / 100;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  return node;
}

/**
 * Pure geometry computation for the 6-dimension health radar.
 * `score === null` dimensions render as hollow "未知" markers and are skipped from the filled score polygon
 * so an unmeasured dimension never pulls the radar polygon to 0.
 */
function computeRadarGeometry(dimensions, options = {}) {
  const width = options.width ?? 380;
  const height = options.height ?? 316;
  const cx = options.cx ?? width / 2;
  const cy = options.cy ?? height / 2 + 2;
  const radius = options.radius ?? 98;
  const labelOffset = options.labelOffset ?? 24;
  const byKey = new Map((Array.isArray(dimensions) ? dimensions : []).map(d => [d.key, d]));

  const axes = CARETAKING_RADAR_DIMENSIONS.map((meta, idx) => {
    const item = byKey.get(meta.key) || {};
    const angle = -Math.PI / 2 + (idx * Math.PI * 2) / CARETAKING_RADAR_DIMENSIONS.length;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const score = clampScore(item.score, null);
    const targetScore = clampScore(item.target_score, meta.defaultTarget);
    const outerX = roundCoord(cx + radius * cos);
    const outerY = roundCoord(cy + radius * sin);
    const targetR = (targetScore / 100) * radius;
    const targetX = roundCoord(cx + targetR * cos);
    const targetY = roundCoord(cy + targetR * sin);
    const scoreR = score !== null ? (score / 100) * radius : null;
    const scoreX = scoreR !== null ? roundCoord(cx + scoreR * cos) : null;
    const scoreY = scoreR !== null ? roundCoord(cy + scoreR * sin) : null;
    // Unknown dimensions place a hollow marker along the mid-spoke (clearly distinct from score 0 at center).
    const unknownR = radius * 0.52;
    const unknownX = roundCoord(cx + unknownR * cos);
    const unknownY = roundCoord(cy + unknownR * sin);
    const lx = roundCoord(cx + (radius + labelOffset) * cos);
    const ly = roundCoord(cy + (radius + labelOffset) * sin);
    const anchor = Math.abs(cos) < 0.2 ? 'middle' : cos > 0 ? 'start' : 'end';
    return {
      key: meta.key,
      name: item.name || meta.name,
      score,
      level: item.level ?? null,
      targetScore,
      delta: item.delta ?? null,
      angle,
      outerX,
      outerY,
      targetX,
      targetY,
      scoreX,
      scoreY,
      unknownX,
      unknownY,
      labelX: lx,
      labelY: ly,
      anchor,
    };
  });

  const rings = [20, 40, 60, 80, 100].map((levelScore, idx) => {
    const r = (levelScore / 100) * radius;
    const points = axes.map(a => `${roundCoord(cx + r * Math.cos(a.angle))},${roundCoord(cy + r * Math.sin(a.angle))}`).join(' ');
    return { level: idx + 1, score: levelScore, radius: r, points };
  });

  const targetPoints = axes.map(a => `${a.targetX},${a.targetY}`).join(' ');
  const knownAxes = axes.filter(a => a.score !== null);
  const unknownAxes = axes.filter(a => a.score === null);
  const scorePoints = knownAxes.map(a => `${a.scoreX},${a.scoreY}`).join(' ');

  return {
    width,
    height,
    cx,
    cy,
    radius,
    rings,
    axes,
    targetPoints,
    knownAxes,
    unknownAxes,
    scorePoints,
    hasScorePolygon: knownAxes.length >= 3,
    hasScoreLine: knownAxes.length === 2,
  };
}

/**
 * Pure geometry computation for the 12-run overall score trend sparkline.
 * Breaks line segments across null scores instead of interpolating zeros.
 */
function computeTrendGeometry(trend, options = {}) {
  const width = options.width ?? 340;
  const height = options.height ?? 96;
  const padLeft = options.padLeft ?? 28;
  const padRight = options.padRight ?? 14;
  const padTop = options.padTop ?? 12;
  const padBottom = options.padBottom ?? 20;
  const plotW = Math.max(10, width - padLeft - padRight);
  const plotH = Math.max(10, height - padTop - padBottom);
  const rows = Array.isArray(trend) ? trend.slice(-12) : [];

  const points = rows.map((row, idx) => {
    const score = clampScore(row?.overall_score, null);
    const x = rows.length <= 1
      ? roundCoord(padLeft + plotW / 2)
      : roundCoord(padLeft + (idx / (rows.length - 1)) * plotW);
    const y = score !== null ? roundCoord(padTop + ((100 - score) / 100) * plotH) : null;
    return {
      run_id: row?.run_id || `run-${idx}`,
      evaluated_at: row?.evaluated_at || '',
      score,
      x,
      y,
    };
  });

  const segments = [];
  let current = [];
  for (const pt of points) {
    if (pt.score !== null) {
      current.push(pt);
    } else if (current.length) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length) segments.push(current);

  const guides = [100, 80, 50, 0].map(value => ({
    value,
    y: roundCoord(padTop + ((100 - value) / 100) * plotH),
  }));

  return {
    width,
    height,
    padLeft,
    padRight,
    padTop,
    padBottom,
    points,
    segments,
    guides,
  };
}

function renderHealthRadarSvg(dimensions, options = {}) {
  const geom = computeRadarGeometry(dimensions, options);
  const selectedKey = options.selectedDimension || null;
  const onSelect = typeof options.onSelectDimension === 'function' ? options.onSelectDimension : null;

  const svg = svgEl('svg', {
    class: 'overview-radar-svg',
    viewBox: `0 0 ${geom.width} ${geom.height}`,
    role: 'img',
    'aria-label': '仓库六维工程健康度雷达图',
  });
  svg.dataset.testid = 'caretaking-health-radar';

  const titleEl = svgEl('title');
  const summaryParts = geom.axes.map(a => `${a.name} ${a.score === null ? '未知' : `${a.score}分`}`);
  titleEl.textContent = `仓库健康雷达：${summaryParts.join('，')}`;
  svg.append(titleEl);

  // 1. Concentric L1..L5 grid rings
  const gridGroup = svgEl('g', { class: 'radar-grid' });
  for (const ring of geom.rings) {
    gridGroup.append(svgEl('polygon', {
      points: ring.points,
      class: ring.score === 80 ? 'radar-ring radar-ring-mid' : 'radar-ring',
    }));
  }
  for (const axis of geom.axes) {
    gridGroup.append(svgEl('line', {
      x1: geom.cx,
      y1: geom.cy,
      x2: axis.outerX,
      y2: axis.outerY,
      class: selectedKey === axis.key ? 'radar-axis radar-axis-active' : 'radar-axis',
    }));
  }
  svg.append(gridGroup);

  // 2. Target score dashed polygon
  svg.append(svgEl('polygon', {
    points: geom.targetPoints,
    class: 'radar-target-poly',
  }));

  // 3. Current score polygon (only known dimensions, never pulling null to 0)
  if (geom.hasScorePolygon) {
    svg.append(svgEl('polygon', {
      points: geom.scorePoints,
      class: 'radar-score-poly',
    }));
  } else if (geom.hasScoreLine) {
    svg.append(svgEl('polyline', {
      points: geom.scorePoints,
      class: 'radar-score-line',
    }));
  }

  // 4. Vertices & clickable axis labels
  const markersGroup = svgEl('g', { class: 'radar-markers' });
  for (const axis of geom.axes) {
    const isSelected = selectedKey === axis.key;
    const isUnknown = axis.score === null;
    const axisGroup = svgEl('g', {
      class: `radar-axis-node${isSelected ? ' is-selected' : ''}${isUnknown ? ' is-unknown' : ''}`,
      tabindex: onSelect ? '0' : undefined,
      role: onSelect ? 'button' : undefined,
      'aria-pressed': onSelect ? String(isSelected) : undefined,
      'aria-label': `${axis.name}：${isUnknown ? '未知' : `${axis.score} 分`}，目标 ${axis.targetScore} 分`,
    });
    axisGroup.dataset.radarDimension = axis.key;
    if (isUnknown) axisGroup.dataset.radarUnknown = '1';

    if (onSelect) {
      axisGroup.addEventListener('click', () => onSelect(axis.key));
      axisGroup.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(axis.key);
        }
      });
    }

    if (isUnknown) {
      axisGroup.append(svgEl('circle', {
        cx: axis.unknownX,
        cy: axis.unknownY,
        r: 5.5,
        class: 'radar-dot radar-dot-unknown',
      }));
    } else {
      axisGroup.append(svgEl('circle', {
        cx: axis.scoreX,
        cy: axis.scoreY,
        r: isSelected ? 6 : 4.5,
        class: 'radar-dot radar-dot-known',
      }));
    }

    const labelText = svgEl('text', {
      x: axis.labelX,
      y: axis.labelY - 4,
      'text-anchor': axis.anchor,
      class: 'radar-label-name',
    });
    labelText.textContent = axis.name;

    const valueText = svgEl('text', {
      x: axis.labelX,
      y: axis.labelY + 11,
      'text-anchor': axis.anchor,
      class: isUnknown ? 'radar-label-score is-unknown' : 'radar-label-score',
    });
    valueText.textContent = isUnknown ? '未知' : `${axis.score} / ${axis.targetScore}`;

    axisGroup.append(labelText, valueText);
    markersGroup.append(axisGroup);
  }
  svg.append(markersGroup);

  return svg;
}

function renderHealthTrendSvg(trend, options = {}) {
  const geom = computeTrendGeometry(trend, options);
  const svg = svgEl('svg', {
    class: 'overview-trend-svg',
    viewBox: `0 0 ${geom.width} ${geom.height}`,
    role: 'img',
    'aria-label': '最近 12 次综合健康度趋势图',
  });
  svg.dataset.testid = 'caretaking-health-trend';

  const titleEl = svgEl('title');
  const knownCount = geom.points.filter(p => p.score !== null).length;
  titleEl.textContent = knownCount
    ? `近 ${geom.points.length} 次评估综合分趋势，最新 ${geom.points.at(-1)?.score ?? '未知'} 分`
    : '暂无历史评估趋势';
  svg.append(titleEl);

  for (const guide of geom.guides) {
    svg.append(svgEl('line', {
      x1: geom.padLeft,
      y1: guide.y,
      x2: geom.width - geom.padRight,
      y2: guide.y,
      class: guide.value === 80 ? 'trend-guide trend-guide-target' : 'trend-guide',
    }));
    if (guide.value === 100 || guide.value === 50 || guide.value === 0) {
      const tick = svgEl('text', {
        x: geom.padLeft - 5,
        y: guide.y + 3,
        'text-anchor': 'end',
        class: 'trend-tick',
      });
      tick.textContent = String(guide.value);
      svg.append(tick);
    }
  }

  for (const segment of geom.segments) {
    if (segment.length >= 2) {
      const pts = segment.map(p => `${p.x},${p.y}`).join(' ');
      svg.append(svgEl('polyline', {
        points: pts,
        class: 'trend-line',
      }));
    }
  }

  for (const pt of geom.points) {
    if (pt.score === null) continue;
    const dot = svgEl('circle', {
      cx: pt.x,
      cy: pt.y,
      r: 3.5,
      class: 'trend-dot',
    });
    const tip = svgEl('title');
    tip.textContent = `${pt.evaluated_at ? pt.evaluated_at.slice(0, 10) : pt.run_id}：${pt.score} 分`;
    dot.append(tip);
    svg.append(dot);
  }

  return svg;
}

const CARETAKING_SEVERITY_LABELS = {
  high: '高优先级',
  medium: '中优先级',
  low: '低优先级',
};

const CARETAKING_FINDING_STATE_LABELS = {
  open: '待处理',
  adopted: '已采纳',
  snoozed: '已延后',
  dismissed: '已忽略',
  resolved: '已解决',
};

function clipPromptText(value, maxLen) {
  const text = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

const CARETAKING_FINDING_TOPIC_PREFIX = 'caretaking_finding:';

/**
 * Builds the stable per-finding management conversation topic key within a repository scope.
 * Ensures clicking "与助手聊一聊" creates a dedicated new conversation by default and resumes it if discussed before.
 */
function buildCaretakingFindingTopicKey(finding) {
  const fingerprint = String(finding?.fingerprint ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  if (!fingerprint) return null;
  const maxFingerprintLen = 240 - CARETAKING_FINDING_TOPIC_PREFIX.length;
  return `${CARETAKING_FINDING_TOPIC_PREFIX}${fingerprint.slice(0, maxFingerprintLen)}`;
}

/**
 * Builds a concise initial sidebar title for a dedicated caretaking finding discussion session.
 */
function buildCaretakingFindingConversationTitle(finding) {
  const title = clipPromptText(finding?.title, 96);
  return title || null;
}

/**
 * Builds the prefilled management assistant prompt for open multi-angle discussion about a caretaking finding.
 * Strictly prefill-only (#1123): never auto-adopts as a goal and never auto-sends without human confirmation.
 */
function buildCaretakingFindingDiscussionPrompt(finding, repoFullName, options = {}) {
  const repoLabel = repoFullName ? `仓库 ${repoFullName}` : '本仓库';
  const title = clipPromptText(finding?.title, 200) || '未命名发现';
  const dimKey = String(finding?.dimension || '').trim();
  const dimensionLabel = clipPromptText(
    options?.dimensionLabel
      || CARETAKING_RADAR_DIMENSIONS.find(d => d.key === dimKey)?.name
      || dimKey,
    60,
  );
  const sevKey = String(finding?.severity || '').trim();
  const severityLabel = CARETAKING_SEVERITY_LABELS[sevKey] || sevKey || '未标注';

  const rawState = String(finding?.state || 'open').trim() || 'open';
  const snoozedUntil = typeof finding?.snoozed_until === 'string' && finding.snoozed_until.trim()
    ? finding.snoozed_until.trim().slice(0, 10)
    : '';
  const stateBase = rawState === 'snoozed' && snoozedUntil
    ? `已延后至 ${snoozedUntil}`
    : (CARETAKING_FINDING_STATE_LABELS[rawState] || rawState);

  const goalId = clipPromptText(finding?.goal_id || options?.goal?.id, 80);
  const goalTitle = clipPromptText(options?.goal?.title, 120);
  const stateLabel = goalId
    ? `${stateBase}（已关联内部目标：${goalId}${goalTitle ? `「${goalTitle}」` : ''}）`
    : (rawState === 'adopted' ? stateBase : `${stateBase}（暂未采纳为内部目标）`);

  const fingerprint = clipPromptText(finding?.fingerprint, 200);
  const primaryRef = clipPromptText(finding?.primary_ref, 200);
  const runId = clipPromptText(options?.runId, 80);
  const detail = clipPromptText(finding?.detail, 1000);
  const suggestion = clipPromptText(finding?.suggestion, 600);
  const dismissReason = clipPromptText(finding?.dismiss_reason, 300);

  const metaParts = [];
  if (dimensionLabel) metaParts.push(`维度：${dimensionLabel}`);
  metaParts.push(`严重级别：${severityLabel}`);

  const idParts = [];
  if (fingerprint) idParts.push(`fingerprint=\`${fingerprint}\``);
  if (primaryRef) idParts.push(`primary_ref=\`${primaryRef}\``);
  if (runId) idParts.push(`评估运行：\`${runId}\``);

  const lines = [
    `我想针对${repoLabel}「仓库概览 → 发现与改进建议」中的这条发现，和你展开多层面开放讨论：`,
    `- 标题：${title}`,
    `- ${metaParts.join('｜')}`,
    `- 当前状态：${stateLabel}`,
  ];
  if (idParts.length) lines.push(`- 定位标识：${idParts.join('，')}`);
  if (detail) lines.push(`- 问题描述：${detail}`);
  if (suggestion) lines.push(`- 评估建议：${suggestion}`);
  if (dismissReason) lines.push(`- 忽略原因：${dismissReason}`);

  const rawEvidence = Array.isArray(finding?.evidence) ? finding.evidence : [];
  const validEvidence = rawEvidence
    .map(ev => {
      if (!ev || typeof ev !== 'object') return null;
      const kind = clipPromptText(ev.kind, 40);
      const ref = clipPromptText(ev.ref, 180);
      const note = clipPromptText(ev.note, 240);
      if (!kind && !ref && !note) return null;
      const head = kind && ref ? `[${kind}] ${ref}` : (ref || (kind ? `[${kind}]` : ''));
      return head && note ? `${head} — ${note}` : (head || note);
    })
    .filter(Boolean);
  if (validEvidence.length) {
    const maxEvidence = 6;
    lines.push('- 核心证据：');
    for (const item of validEvidence.slice(0, maxEvidence)) {
      lines.push(`  - ${item}`);
    }
    if (validEvidence.length > maxEvidence) {
      lines.push(`  - ……其余 ${validEvidence.length - maxEvidence} 条证据可通过 management_query 读取最新评估快照查看。`);
    }
  }

  lines.push(
    '',
    '请结合本仓库最新代码、历史背景与「仓库概览」评估记录（可按需调用只读查询如 management_query 的 get_repo_overview / get_caretaking_run 或代码检索），不要一上来就创建 Issue 或采纳为内部目标，先和我一起从多个层面讨论这个话题：',
    '1. 事实与影响面核实：对照最新代码与现状，这条发现是否仍然成立、真实影响范围和触发场景是什么；',
    '2. 根因与架构/工程权衡：问题背后的设计或工程原因是什么，是否存在刻意取舍、历史约束或连带风险；',
    '3. 不同改进方案与优先级对比：有哪些不同层面的应对思路（例如局部修复、架构调整、补齐测试/文档、流程或门禁改进，或暂不处理），各自投入产出与优先级如何；',
    '4. 后续动作判断：讨论清楚后再由我决定是否采纳为内部目标、延后/忽略、拆解落地步骤，或创建 GitHub Issue。',
    '',
    '约定：在我明确同意之前，不要擅自创建 Issue、修改目标或发现状态，也不要执行任何写操作。请先给出你的初步核查判断和几个值得深入讨论的切入点。',
    '',
    '我想先重点聊的角度（可补充或直接发送）：',
  );

  return lines.join('\n');
}

/**
 * Builds the Design Doc §4.2 prefilled management assistant prompt for creating an Issue from a goal.
 * Strictly prefill-only (#1123): never auto-sent without the user pressing Send.
 */
function buildCaretakingIssuePrompt(goal, repoFullName) {
  const goalId = String(goal?.id || '');
  const title = String(goal?.title || '未命名目标');
  const repoLabel = repoFullName ? `仓库 ${repoFullName}` : '本仓库';
  return [
    `请根据${repoLabel}「仓库概览」中的内部目标（ID：${goalId}，标题：「${title}」）在 GitHub 上直接创建一条清晰、可执行的 Issue：`,
    '1. 先通过 management_query 读取该目标的完整背景、证据与当前关联记录；',
    `2. 检索仓库现有开放与近期关闭的 Issue/PR 做查重；若已有高度重复的开放 Issue，不要重复创建，也不要擅自在已有 Issue 下发评论，直接将该 Issue 关联回目标 ${goalId} 并告诉我；`,
    `3. 若无重复，参考本仓库最新代码、已有标签和近期高质量 Issue 的自然风格（不要套用生硬固定模板），直接创建 Issue，并立即通过 overview.goal_link 将新建的 Issue 编号回链到目标 ${goalId}；`,
    '4. 完成后把 Issue 链接和简要说明回复给我。',
  ].join('\n');
}
