/* Declarative public-board extension renderer for `launchpad.board-tab/v1` (#1541).
 * Zero external dependencies, fail-safe per-section isolation, strict URL allowlist. */
(() => {
  'use strict';

  const PRESIGNED_URL_PATTERNS = [
    /[?&]X-Amz-Signature=[^&\s"'<>]+/i,
    /[?&]X-Amz-Credential=[^&\s"'<>]+/i,
    /[?&]X-Amz-Security-Token=[^&\s"'<>]+/i,
    /[?&]AWSAccessKeyId=[^&\s"'<>]+/i,
    /[?&]OSSAccessKeyId=[^&\s"'<>]+/i,
    /[?&]X-Obs-Signature=[^&\s"'<>]+/i,
    /[?&]X-Obs-Security-Token=[^&\s"'<>]+/i,
    /[?&]X-Goog-Signature=[^&\s"'<>]+/i,
    /[?&]X-Goog-Credential=[^&\s"'<>]+/i,
    /[?&]q-signature=[^&\s"'<>]+/i,
    /[?&](?:AccessKeyId=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*Signature=[^&\s"'<>]+|Signature=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*AccessKeyId=[^&\s"'<>]+)/i,
    /[?&](?:Expires=\d{9,12}&(?:[^&\s"'<>]+&)*Signature=[^&\s"'<>]+|Signature=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*Expires=\d{9,12})/i,
    /[?&](?:sv=\d{4}-\d{2}-\d{2}&(?:[^&\s"'<>]+&)*sig=[^&\s"'<>]+|sig=[^&\s"'<>]+&(?:[^&\s"'<>]+&)*sv=\d{4}-\d{2}-\d{2})/i,
  ];

  const SERIES_COLORS = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'];
  const TONE_CSS_VAR = { good: 'good', warn: 'warning', bad: 'critical', neutral: 's1' };
  const TONE_CLASS = { good: 'good', warn: 'warn', bad: 'bad', neutral: '' };
  const CELL_STATUS_META = {
    pass: { label: '通过', mark: '✓', cls: 'pass' },
    fail: { label: '失败', mark: '✕', cls: 'fail' },
    warn: { label: '告警', mark: '!', cls: 'warn' },
    skip: { label: '跳过', mark: '−', cls: 'skip' },
    unknown: { label: '未知', mark: '?', cls: 'unknown' },
    neutral: { label: '中性', mark: '·', cls: 'neutral' },
  };

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtNum = (v) => {
    if (v == null || v === '') return '—';
    if (typeof v === 'number' && Number.isFinite(v)) return v.toLocaleString('zh-CN', { maximumFractionDigits: 3 });
    return esc(v);
  };

  /**
   * Validates URLs from declarative tab.json payloads on the client as defense in depth.
   * Permits https/http (without embedded userinfo or presigned tokens) or clean relative paths.
   */
  function safeUrl(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
    let decoded = trimmed;
    try { decoded = decodeURIComponent(trimmed); } catch { /* keep raw */ }
    for (const re of PRESIGNED_URL_PATTERNS) {
      if (re.test(trimmed) || re.test(decoded)) return null;
    }
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      try {
        const parsed = new URL(trimmed);
        if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return null;
        return trimmed;
      } catch {
        return null;
      }
    }
    if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
    const pathOnly = trimmed.split(/[?#]/)[0];
    if (trimmed.includes('\\') || pathOnly.split('/').some((seg) => seg === '..' || /^%2e%2e$/i.test(seg) || /^%2e\.$/i.test(seg) || /^\.%2e$/i.test(seg))) return null;
    return trimmed;
  }

  function safeLink(href, innerHtml, cls = '') {
    const safe = safeUrl(href);
    if (!safe) return innerHtml;
    const isExternal = safe.startsWith('https://') || safe.startsWith('http://');
    const target = isExternal ? ' target="_blank" rel="noopener noreferrer"' : ' target="_blank" rel="noopener"';
    return `<a href="${esc(safe)}"${cls ? ` class="${esc(cls)}"` : ''}${target}>${innerHtml}</a>`;
  }

  function createExtUiState() {
    return {
      filters: {},
      tableSearch: {},
      tableSort: {},
      matrixSearch: {},
      matrixStatus: {},
      treeSearch: {},
      treeCollapsed: {},
      tsHidden: {},
      details: new Map(),
    };
  }

  function ensureFilters(doc, ui) {
    const defs = Array.isArray(doc?.filters) ? doc.filters : [];
    const active = {};
    for (const f of defs) {
      if (!f || typeof f.id !== 'string' || !Array.isArray(f.options) || !f.options.length) continue;
      const prev = ui.filters[f.id];
      const val = prev !== undefined && f.options.includes(prev)
        ? prev
        : (f.default !== undefined && f.options.includes(f.default) ? f.default : f.options[0]);
      ui.filters[f.id] = val;
      active[f.id] = val;
    }
    return active;
  }

  function sectionMatchesFilters(sec, activeFilters) {
    const fv = sec?.filter_values;
    if (!fv || typeof fv !== 'object' || Array.isArray(fv)) return true;
    for (const [key, expected] of Object.entries(fv)) {
      if (!(key in activeFilters)) continue;
      const selected = activeFilters[key];
      if (selected === '*' || selected === 'all') continue;
      if (Array.isArray(expected)) {
        if (!expected.map(String).includes(String(selected))) return false;
      } else if (String(expected) !== String(selected)) {
        return false;
      }
    }
    return true;
  }

  function registerDetail(ui, payload) {
    const id = `d${ui.details.size + 1}`;
    ui.details.set(id, payload);
    return id;
  }

  function renderKpiStrip(sec) {
    const items = Array.isArray(sec.items) ? sec.items : [];
    if (!items.length) return '<div class="empty">暂无指标数据</div>';
    return `<div class="tiles">${items.map((item) => {
      const tone = TONE_CLASS[item.tone] || '';
      const deltaHtml = item.delta ? `<span class="ext-delta ${tone}">${esc(item.delta)}</span>` : '';
      const valHtml = typeof item.value === 'number' && Number.isFinite(item.value)
        ? item.value.toLocaleString('zh-CN', { maximumFractionDigits: 3 })
        : esc(item.value);
      const unitHtml = item.unit ? `<small>${esc(item.unit)}</small>` : '';
      const footHtml = item.detail ? `<div class="foot">${esc(item.detail)}</div>` : '';
      const inner = `<div class="label"><span>${esc(item.label)}</span>${deltaHtml}</div>`
        + `<div class="value num">${valHtml}${unitHtml}</div>${footHtml}`;
      const safe = safeUrl(item.url);
      const tipAttr = item.detail ? ` data-tip="${esc(item.detail)}"` : '';
      return `<div class="tile ${tone}"${tipAttr}>${safe ? safeLink(safe, inner) : inner}</div>`;
    }).join('')}</div>`;
  }

  function seriesColorVar(series, idx) {
    if (series?.tone && TONE_CSS_VAR[series.tone]) return TONE_CSS_VAR[series.tone];
    return SERIES_COLORS[idx % SERIES_COLORS.length];
  }

  function renderTimeseriesSection(slug, sec, ui) {
    const labels = Array.isArray(sec.x_labels) ? sec.x_labels : [];
    const series = Array.isArray(sec.series) ? sec.series : [];
    const runs = Array.isArray(sec.runs) ? sec.runs : null;
    if (!labels.length || !series.length) return '<div class="empty">暂无时序数据</div>';
    if (!ui.tsHidden[sec.id]) ui.tsHidden[sec.id] = new Set();
    const hidden = ui.tsHidden[sec.id];

    const legend = `<div class="trend-legend" role="group" aria-label="${esc(sec.title)} 曲线开关">${series.map((s, idx) => {
      const color = seriesColorVar(s, idx);
      const shown = !hidden.has(idx);
      return `<button type="button" class="trend-toggle" data-ext-slug="${esc(slug)}" data-ext-ts-sec="${esc(sec.id)}" data-ext-ts-series="${idx}" aria-pressed="${shown}"><span class="trend-key" style="--c: var(--${color})"></span>${esc(s.name)}${s.unit ? ` (${esc(s.unit)})` : ''}</button>`;
    }).join('')}</div>`;

    const runsStrip = runs && runs.some(Boolean)
      ? `<div class="ext-runs-strip" aria-label="对应运行状态">${runs.map((r, i) => {
          if (!r) return `<span class="ext-run-dot neutral" data-tip="${esc(labels[i])}：无运行记录"></span>`;
          const concl = String(r.conclusion || '').toLowerCase();
          const cls = concl === 'success' ? 'pass' : (concl === 'failure' || concl === 'timed_out' || concl === 'error') ? 'fail' : concl ? 'warn' : 'neutral';
          const parts = [labels[i]];
          if (r.conclusion) parts.push(`结论：${r.conclusion}`);
          if (r.sha) parts.push(`提交：${r.sha}`);
          if (r.detail) parts.push(r.detail);
          const safe = safeUrl(r.url);
          const dot = `<span class="ext-run-dot ${cls}" data-tip="${esc(parts.join('\n'))}">${esc(r.sha ? r.sha.slice(0, 5) : labels[i])}</span>`;
          return safe ? safeLink(safe, dot, 'ext-run-link') : dot;
        }).join('')}</div>`
      : '';

    const tableRows = labels.map((label, i) => {
      const r = runs?.[i];
      const runCell = runs
        ? `<td>${r ? (safeUrl(r.url) ? safeLink(r.url, esc(r.conclusion || r.sha || '查看')) : esc(r.conclusion || r.sha || '—')) : '—'}</td>`
        : '';
      return `<tr><td>${esc(label)}</td>${series.map((s) => `<td class="num">${s.values?.[i] == null ? '—' : `${fmtNum(s.values[i])}${s.unit ? ` ${esc(s.unit)}` : ''}`}</td>`).join('')}${runCell}</tr>`;
    }).reverse().join('');

    const detailsTable = `<details class="trend-table"><summary>明细数据（${labels.length} 个点）</summary><div class="table-wrap"><table><thead><tr><th>时间 / 批次</th>${series.map((s) => `<th class="num">${esc(s.name)}${s.unit ? ` (${esc(s.unit)})` : ''}</th>`).join('')}${runs ? '<th>运行</th>' : ''}</tr></thead><tbody>${tableRows}</tbody></table></div></details>`;

    return `${legend}<div class="ext-ts-host" data-ext-ts-host="${esc(slug)}" data-ext-ts-id="${esc(sec.id)}"></div>${runsStrip}${detailsTable}`;
  }

  function niceBounds(values) {
    let min = Infinity;
    let max = -Infinity;
    for (const v of values) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1, ticks: [0, 1] };
    if (min >= 0) min = 0;
    if (max <= min) max = min + 1;
    const span = max - min;
    const power = 10 ** Math.floor(Math.log10(span / 4 || 1));
    const step = [1, 2, 5, 10].map((u) => u * power).find((s) => span / s <= 4) || span;
    const lo = Math.floor(min / step) * step;
    const hi = Math.ceil(max / step) * step;
    const ticks = [];
    for (let v = lo; v <= hi + step * 1e-6 && ticks.length < 8; v += step) {
      ticks.push(Number(v.toFixed(6)));
    }
    return { min: lo, max: hi, ticks };
  }

  function drawTimeseriesChart(host, sec, ui, showTip) {
    const labels = Array.isArray(sec.x_labels) ? sec.x_labels : [];
    const series = Array.isArray(sec.series) ? sec.series : [];
    const runs = Array.isArray(sec.runs) ? sec.runs : null;
    const hidden = ui.tsHidden[sec.id] || new Set();
    const visible = series.map((s, idx) => ({ s, idx, color: seriesColorVar(s, idx) })).filter((entry) => !hidden.has(entry.idx));
    if (!visible.length) {
      host.innerHTML = '<div class="muted trend-none">所有曲线已隐藏，点击上方图例按钮重新显示。</div>';
      return;
    }
    const vals = visible.flatMap(({ s }) => (s.values || []).filter((v) => typeof v === 'number' && Number.isFinite(v)));
    if (!vals.length) {
      host.innerHTML = '<div class="empty">所选曲线暂无有效数值</div>';
      return;
    }
    const { min, max, ticks } = niceBounds(vals);
    const width = Math.max(260, Math.floor(host.clientWidth || 720));
    const height = 210;
    const top = 14;
    const bottom = 28;
    const maxTickChars = Math.max(...ticks.map((t) => String(t).length), 2);
    const left = Math.min(84, maxTickChars * 7 + 16);
    const right = 16;
    const count = labels.length;
    const stepX = count > 1 ? (width - left - right) / (count - 1) : 0;
    const xAt = (i) => (count > 1 ? left + i * stepX : (left + width - right) / 2);
    const yAt = (v) => top + (1 - (v - min) / Math.max(1e-9, max - min)) * (height - top - bottom);

    const grid = ticks.map((t) => {
      const y = yAt(t).toFixed(1);
      return `<line class="trend-grid" x1="${left}" x2="${width - right}" y1="${y}" y2="${y}"></line><text class="trend-tick" x="${left - 6}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end">${esc(fmtNum(t))}</text>`;
    }).join('');

    const every = Math.max(1, Math.ceil((count * 58) / Math.max(1, width - left - right)));
    const xTicks = [];
    for (let i = count - 1; i >= 0; i -= every) xTicks.push(i);
    if (count > 1 && xTicks[xTicks.length - 1] !== 0 && xTicks[xTicks.length - 1] > every / 2) xTicks.push(0);
    const axis = xTicks.map((i) => `<text class="trend-tick" x="${xAt(i).toFixed(1)}" y="${height - 8}" text-anchor="middle">${esc(labels[i])}</text>`).join('');

    const lines = visible.map(({ s, color }) => {
      const segments = [];
      let current = [];
      const dots = [];
      for (let i = 0; i < count; i++) {
        const v = s.values?.[i];
        if (typeof v === 'number' && Number.isFinite(v)) {
          const pt = `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`;
          current.push(pt);
          if (stepX >= 10 || count <= 14) {
            dots.push(`<circle class="trend-dot" cx="${xAt(i).toFixed(1)}" cy="${yAt(v).toFixed(1)}" r="3" style="--c: var(--${color})"></circle>`);
          }
        } else if (current.length) {
          segments.push(current);
          current = [];
        }
      }
      if (current.length) segments.push(current);
      const polylines = segments
        .filter((seg) => seg.length >= 2)
        .map((seg) => `<polyline class="trend-line" points="${seg.join(' ')}" style="--c: var(--${color})"></polyline>`)
        .join('');
      const soloDots = segments
        .filter((seg) => seg.length === 1)
        .map((seg) => {
          const [cx, cy] = seg[0].split(',');
          return `<circle class="trend-dot" cx="${cx}" cy="${cy}" r="3.5" style="--c: var(--${color})"></circle>`;
        })
        .join('');
      return polylines + dots.join('') + soloDots;
    }).join('');

    const marks = visible.map(({ idx, color }) => `<circle class="trend-focus" r="4.5" style="--c: var(--${color})" data-ext-ts-mark="${idx}"></circle>`).join('');
    host.innerHTML = `<svg class="trend-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(sec.title)}">${grid}${axis}${lines}<line class="trend-cross" y1="${top}" y2="${height - bottom}"></line>${marks}<rect class="trend-hit" x="${left}" y="0" width="${Math.max(1, width - left - right)}" height="${height}" tabindex="0" data-ext-ts-hit aria-label="${esc(sec.title)}：用鼠标或左右方向键查看逐点数值"></rect></svg>`;

    const svg = host.querySelector('.trend-svg');
    const hit = host.querySelector('[data-ext-ts-hit]');
    if (!svg || !hit) return;

    const pick = (i) => {
      const idx = Math.max(0, Math.min(count - 1, i));
      host.dataset.extTsIndex = String(idx);
      const x = xAt(idx);
      const cross = svg.querySelector('.trend-cross');
      if (cross) {
        cross.setAttribute('x1', x.toFixed(1));
        cross.setAttribute('x2', x.toFixed(1));
        cross.classList.add('on');
      }
      visible.forEach(({ s, idx: sIdx }) => {
        const mark = svg.querySelector(`[data-ext-ts-mark="${sIdx}"]`);
        if (!mark) return;
        const v = s.values?.[idx];
        if (typeof v === 'number' && Number.isFinite(v)) {
          mark.setAttribute('cx', x.toFixed(1));
          mark.setAttribute('cy', yAt(v).toFixed(1));
          mark.classList.add('on');
        } else {
          mark.classList.remove('on');
        }
      });
      const linesTip = [labels[idx]];
      for (const { s } of visible) {
        const v = s.values?.[idx];
        linesTip.push(`${s.name}：${v == null ? '—' : `${fmtNum(v)}${s.unit ? ` ${s.unit}` : ''}`}`);
      }
      const r = runs?.[idx];
      if (r) {
        const rParts = [r.conclusion, r.sha, r.detail].filter(Boolean);
        if (rParts.length) linesTip.push(`运行：${rParts.join(' · ')}`);
      }
      hit.dataset.tip = linesTip.join('\n');
    };
    const clear = () => svg.querySelectorAll('.trend-cross, [data-ext-ts-mark]').forEach((el) => el.classList.remove('on'));

    hit.addEventListener('mousemove', (ev) => {
      const box = hit.getBoundingClientRect();
      const ratio = (ev.clientX - box.left) / Math.max(1, box.width);
      pick(Math.round(ratio * Math.max(0, count - 1)));
    });
    hit.addEventListener('mouseleave', clear);
    hit.addEventListener('focus', () => {
      pick(Number(host.dataset.extTsIndex ?? (count - 1)));
      if (typeof showTip === 'function') showTip(hit);
    });
    hit.addEventListener('blur', clear);
    hit.addEventListener('keydown', (ev) => {
      const move = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[ev.key];
      if (move == null) return;
      ev.preventDefault();
      const cur = Number(host.dataset.extTsIndex ?? (count - 1));
      pick(Number.isFinite(move) ? cur + move : move < 0 ? 0 : count - 1);
      if (typeof showTip === 'function') showTip(hit);
    });
  }

  function renderMatrixSection(slug, sec, ui) {
    const columns = Array.isArray(sec.columns) ? sec.columns : [];
    const allRows = Array.isArray(sec.rows) ? sec.rows : [];
    if (!columns.length && !allRows.length) return '<div class="empty">暂无矩阵数据</div>';

    const query = (ui.matrixSearch[sec.id] || '').trim().toLowerCase();
    const statusFilter = ui.matrixStatus[sec.id] || '';
    const rows = allRows.filter((row) => {
      if (query) {
        const hay = `${row.group || ''} ${row.name || ''} ${row.meta || ''}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      if (statusFilter === 'fail') {
        return (row.cells || []).some((c) => c && c.status === 'fail');
      }
      if (statusFilter === 'warn') {
        return (row.cells || []).some((c) => c && (c.status === 'fail' || c.status === 'warn'));
      }
      return true;
    });

    const toolbar = `<div class="ext-toolbar">
      <input type="search" data-ext-slug="${esc(slug)}" data-ext-matrix-q="${esc(sec.id)}" placeholder="搜索场景 / 分组" value="${esc(ui.matrixSearch[sec.id] || '')}" aria-label="搜索矩阵行">
      <div class="seg" role="group" aria-label="状态筛选">
        ${[['', '全部'], ['fail', '含失败'], ['warn', '含告警/失败']].map(([val, label]) =>
          `<button type="button" class="${statusFilter === val ? 'on' : ''}" data-ext-slug="${esc(slug)}" data-ext-matrix-status="${esc(sec.id)}" data-val="${val}" aria-pressed="${statusFilter === val}">${label}</button>`
        ).join('')}
      </div>
      <span class="muted small">${rows.length} / ${allRows.length} 行</span>
    </div>`;

    if (!rows.length) return `${toolbar}<div class="empty">没有符合筛选条件的矩阵行</div>`;

    const thead = `<thead><tr><th class="ext-matrix-sticky">项目 / 场景</th>${columns.map((c) => `<th class="ext-matrix-col">${esc(c)}</th>`).join('')}</tr></thead>`;
    let lastGroup = null;
    const bodyParts = [];
    for (const row of rows) {
      const grp = row.group ? String(row.group) : '';
      if (grp && grp !== lastGroup) {
        bodyParts.push(`<tr class="ext-matrix-group"><td colspan="${columns.length + 1}">${esc(grp)}</td></tr>`);
        lastGroup = grp;
      }
      const cellsHtml = columns.map((colLabel, j) => {
        const cell = row.cells?.[j];
        if (!cell) return '<td class="ext-matrix-td"><span class="ext-cell empty">—</span></td>';
        const st = CELL_STATUS_META[cell.status] || CELL_STATUS_META.neutral;
        const text = cell.text != null && cell.text !== '' ? esc(cell.text) : st.mark;
        const tipLines = [`${row.name} · ${colLabel}`, `状态：${st.label}${cell.text ? ` (${cell.text})` : ''}`];
        if (cell.detail) tipLines.push(cell.detail);
        const tipAttr = ` data-tip="${esc(tipLines.join('\n'))}"`;
        const safe = safeUrl(cell.url);
        if (cell.detail) {
          const detailId = registerDetail(ui, {
            title: `${row.name} · ${colLabel}`,
            subtitle: [row.group, row.meta].filter(Boolean).join(' · '),
            statusLabel: st.label,
            statusClass: st.cls,
            valueText: cell.text || '',
            detail: cell.detail,
            url: safe,
          });
          return `<td class="ext-matrix-td"><button type="button" class="ext-cell ${st.cls} interactive" data-ext-slug="${esc(slug)}" data-ext-detail="${detailId}"${tipAttr}>${text}</button></td>`;
        }
        if (safe) {
          return `<td class="ext-matrix-td">${safeLink(safe, text, `ext-cell ${st.cls} interactive`)}</td>`;
        }
        return `<td class="ext-matrix-td"><span class="ext-cell ${st.cls}"${tipAttr}>${text}</span></td>`;
      }).join('');
      const metaHtml = row.meta ? `<div class="sub">${esc(row.meta)}</div>` : '';
      bodyParts.push(`<tr><td class="ext-matrix-sticky"><div class="ext-matrix-name">${esc(row.name)}</div>${metaHtml}</td>${cellsHtml}</tr>`);
    }
    return `${toolbar}<div class="table-wrap ext-matrix-wrap"><table class="ext-matrix">${thead}<tbody>${bodyParts.join('')}</tbody></table></div>`;
  }

  function cellRawValue(cell) {
    if (cell == null) return '';
    if (typeof cell === 'object') return cell.text ?? '';
    return cell;
  }

  function renderGroupedTableSection(slug, sec, ui) {
    const groups = Array.isArray(sec.groups) ? sec.groups : [];
    if (!groups.length) return '<div class="empty">暂无分组表格数据</div>';
    const q = (ui.tableSearch[sec.id] || '').trim().toLowerCase();
    const toolbar = `<div class="ext-toolbar">
      <input type="search" data-ext-slug="${esc(slug)}" data-ext-table-q="${esc(sec.id)}" placeholder="搜索表格内容" value="${esc(ui.tableSearch[sec.id] || '')}" aria-label="搜索分组表格">
    </div>`;

    const groupHtml = groups.map((g, gIdx) => {
      const cols = Array.isArray(g.columns) ? g.columns : [];
      const rawRows = Array.isArray(g.rows) ? g.rows : [];
      let rows = rawRows;
      if (q) {
        rows = rawRows.filter((r) => r.some((cell) => {
          const text = typeof cell === 'object' && cell !== null
            ? `${cell.text || ''} ${cell.detail || ''}`
            : String(cell ?? '');
          return text.toLowerCase().includes(q);
        }));
      }
      const sortKey = `${sec.id}:${gIdx}`;
      const sort = ui.tableSort[sortKey];
      if (sort && sort.col >= 0 && sort.col < cols.length) {
        rows = rows.slice().sort((a, b) => {
          const va = cellRawValue(a[sort.col]);
          const vb = cellRawValue(b[sort.col]);
          const na = typeof va === 'number' ? va : Number(va);
          const nb = typeof vb === 'number' ? vb : Number(vb);
          let cmp;
          if (va !== '' && vb !== '' && Number.isFinite(na) && Number.isFinite(nb)) {
            cmp = na - nb;
          } else {
            cmp = String(va).localeCompare(String(vb), 'zh-CN');
          }
          return sort.dir === 'desc' ? -cmp : cmp;
        });
      }

      const tone = TONE_CLASS[g.tone] || '';
      const thead = `<thead><tr>${cols.map((c, cIdx) => {
        const indicator = sort && sort.col === cIdx ? (sort.dir === 'desc' ? ' ▼' : ' ▲') : '';
        return `<th class="sortable" data-ext-slug="${esc(slug)}" data-ext-sort="${esc(sortKey)}" data-ext-col="${cIdx}">${esc(c)}${indicator}</th>`;
      }).join('')}</tr></thead>`;

      const tbody = rows.length
        ? `<tbody>${rows.map((r) => `<tr>${cols.map((_, cIdx) => {
            const cell = r[cIdx];
            if (cell == null) return '<td class="muted">—</td>';
            if (typeof cell === 'boolean') return `<td>${cell ? '是' : '否'}</td>`;
            if (typeof cell === 'number') return `<td class="num">${fmtNum(cell)}</td>`;
            if (typeof cell === 'string') return `<td>${esc(cell)}</td>`;
            if (typeof cell === 'object') {
              const cTone = TONE_CLASS[cell.tone] || '';
              const safe = safeUrl(cell.url);
              const tipAttr = cell.detail ? ` data-tip="${esc(cell.detail)}"` : '';
              let content = cTone
                ? `<span class="badge ${cTone}"${tipAttr}>${esc(cell.text)}</span>`
                : `<span${tipAttr}>${esc(cell.text)}</span>`;
              if (safe) content = safeLink(safe, content);
              if (cell.detail) {
                const detailId = registerDetail(ui, {
                  title: `${g.name} · ${cols[cIdx] || ''}`,
                  subtitle: '',
                  statusLabel: cell.tone || '',
                  statusClass: cTone === 'good' ? 'pass' : cTone === 'bad' ? 'fail' : cTone === 'warn' ? 'warn' : 'neutral',
                  valueText: cell.text || '',
                  detail: cell.detail,
                  url: safe,
                });
                content += ` <button type="button" class="ext-inline-detail" data-ext-slug="${esc(slug)}" data-ext-detail="${detailId}" aria-label="查看详情">详情</button>`;
              }
              return `<td>${content}</td>`;
            }
            return `<td>${esc(cell)}</td>`;
          }).join('')}</tr>`).join('')}</tbody>`
        : '';

      return `<div class="ext-group ${tone}">
        <div class="ext-group-head">
          <h4>${esc(g.name)}</h4>
          <span class="badge ${tone || 'none'}">${rows.length}${q ? ` / ${rawRows.length}` : ''} 条</span>
        </div>
        ${rows.length ? `<div class="table-wrap"><table>${thead}${tbody}</table></div>` : '<div class="empty">该分组下无匹配记录</div>'}
      </div>`;
    }).join('');

    return `${toolbar}<div class="ext-groups">${groupHtml}</div>`;
  }

  function normalizeMetrics(metrics) {
    return (Array.isArray(metrics) ? metrics : []).map((m) => (
      typeof m === 'string' ? { id: m, label: m, unit: '' } : { id: m.id, label: m.label || m.id, unit: m.unit || '' }
    ));
  }

  function filterTree(nodes, q) {
    if (!q) return nodes;
    const out = [];
    for (const node of nodes) {
      const selfMatch = `${node.path || ''} ${node.label || ''}`.toLowerCase().includes(q);
      const children = Array.isArray(node.children) ? filterTree(node.children, q) : [];
      if (selfMatch || children.length) {
        out.push({ ...node, children: selfMatch ? (node.children || []) : children });
      }
    }
    return out;
  }

  function renderBreakdownTreeSection(slug, sec, ui) {
    const metrics = normalizeMetrics(sec.metrics);
    const entries = Array.isArray(sec.entries) ? sec.entries : [];
    if (!entries.length) return '<div class="empty">暂无目录树数据</div>';
    const q = (ui.treeSearch[sec.id] || '').trim().toLowerCase();
    const filtered = filterTree(entries, q);

    const toolbar = `<div class="ext-toolbar">
      <input type="search" data-ext-slug="${esc(slug)}" data-ext-tree-q="${esc(sec.id)}" placeholder="搜索路径或模块名" value="${esc(ui.treeSearch[sec.id] || '')}" aria-label="搜索目录树">
    </div>`;
    if (!filtered.length) return `${toolbar}<div class="empty">没有匹配的目录或文件</div>`;

    const rows = [];
    const walk = (nodes, depth) => {
      for (const node of nodes) {
        const hasChildren = Array.isArray(node.children) && node.children.length > 0;
        const stateKey = `${sec.id}:${node.path}`;
        const collapsed = !q && Boolean(ui.treeCollapsed[stateKey]);
        const nameText = node.label || node.path.split('/').pop() || node.path;
        const safe = safeUrl(node.url);
        const toggleBtn = hasChildren
          ? `<button type="button" class="ext-tree-toggle" data-ext-slug="${esc(slug)}" data-ext-tree-toggle="${esc(stateKey)}" aria-expanded="${!collapsed}" aria-label="${collapsed ? '展开' : '折叠'} ${esc(nameText)}">${collapsed ? '▸' : '▾'}</button>`
          : '<span class="ext-tree-spacer" aria-hidden="true"></span>';
        const tone = TONE_CLASS[node.tone] || '';
        const labelHtml = safe ? safeLink(safe, esc(nameText)) : `<span class="${tone ? `${tone}-text` : ''}">${esc(nameText)}</span>`;

        const metricCells = metrics.map((m) => {
          const val = node.values?.[m.id];
          if (val == null) return '<td class="num muted">—</td>';
          if (typeof val === 'number' && Number.isFinite(val)) {
            const isPct = m.unit === '%' && val >= 0 && val <= 100;
            const barTone = isPct ? (val >= 80 ? 'good' : val >= 50 ? 'warn' : 'bad') : '';
            const bar = isPct ? `<span class="ratio ${barTone}"><span style="width:${val}%"></span></span>` : '';
            return `<td class="num">${bar}${fmtNum(val)}${m.unit ? esc(m.unit) : ''}</td>`;
          }
          return `<td class="num">${esc(val)}</td>`;
        }).join('');

        rows.push(`<tr><td class="ext-tree-path" style="--depth:${depth}" title="${esc(node.path)}">${toggleBtn}${labelHtml}</td>${metricCells}</tr>`);
        if (hasChildren && !collapsed) walk(node.children, depth + 1);
      }
    };
    walk(filtered, 0);

    return `${toolbar}<div class="table-wrap"><table class="ext-tree"><thead><tr><th>路径 / 模块</th>${metrics.map((m) => `<th class="num">${esc(m.label)}${m.unit && m.unit !== '%' ? ` (${esc(m.unit)})` : ''}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  }

  const CUSTOM_APP_MIN_HEIGHT = 240;
  const CUSTOM_APP_MAX_HEIGHT = 20000;
  const CUSTOM_APP_DEFAULT_HEIGHT = 560;

  /**
   * Validates custom_app entry paths strictly: must stay relative to this repository's
   * `./apps/<slug>/` directory on the independent public-board origin.
   */
  function safeCustomAppUrl(raw, slug) {
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(slug)) return null;
    const base = safeUrl(raw);
    if (!base) return null;
    if (base.startsWith('http://') || base.startsWith('https://') || base.startsWith('/')) return null;
    const normalized = base.startsWith('./') ? base : `./${base}`;
    const expectedPrefix = `./apps/${slug}/`;
    if (!normalized.startsWith(expectedPrefix)) return null;
    return normalized;
  }

  /**
   * Sanitizes a sub-route hash segment exchanged between the single-repo shell and a custom_app iframe.
   * Returns `''` for empty hash, a clean relative sub-hash string, or `null` if invalid/unsafe.
   */
  function sanitizeCustomAppSubHash(raw) {
    if (raw == null) return '';
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim().replace(/^[#/]+/, '');
    if (!trimmed) return '';
    if (trimmed.length > 256 || /[\x00-\x1f\x7f\s\\]/.test(trimmed)) return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
    if (trimmed.split('/').some((seg) => seg === '..' || /^%2e%2e$/i.test(seg))) return null;
    return trimmed;
  }

  function clampFrameHeight(raw) {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
    return Math.round(Math.max(CUSTOM_APP_MIN_HEIGHT, Math.min(CUSTOM_APP_MAX_HEIGHT, raw)));
  }

  /**
   * Validates an incoming `postMessage` payload from a mounted custom_app iframe.
   * Supports `board:resize` (height in CSS px) and `board:hash` (sub-route anchor sync).
   */
  function parseCustomAppMessage(data, expectedSlug) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.slug !== undefined && String(data.slug) !== String(expectedSlug)) return null;
    if (data.type === 'board:resize') {
      const height = clampFrameHeight(data.height);
      return height == null ? null : { type: 'board:resize', height };
    }
    if (data.type === 'board:hash') {
      if (typeof data.hash !== 'string') return null;
      const hash = sanitizeCustomAppSubHash(data.hash);
      return hash === null ? null : { type: 'board:hash', hash, push: data.push === true };
    }
    return null;
  }

  function buildCustomAppFrameUrl(extMeta, opts = {}) {
    const safeBase = safeCustomAppUrl(extMeta?.app_path, extMeta?.slug);
    if (!safeBase) return null;
    const params = [];
    if (Number.isSafeInteger(Number(extMeta.active_version)) && Number(extMeta.active_version) > 0) {
      params.push(`v=${encodeURIComponent(String(extMeta.active_version))}`);
    }
    if (extMeta.last_collected_at) {
      params.push(`ts=${encodeURIComponent(String(extMeta.last_collected_at))}`);
    }
    if (opts.reloadNonce) {
      params.push(`r=${encodeURIComponent(String(opts.reloadNonce))}`);
    }
    const sep = safeBase.includes('?') ? '&' : '?';
    const withQuery = params.length ? `${safeBase}${sep}${params.join('&')}` : safeBase;
    const subHash = sanitizeCustomAppSubHash(opts.subHash);
    return subHash ? `${withQuery}#${subHash}` : withQuery;
  }

  function renderExtensionBanners(extMeta, extState) {
    const banners = [];
    if (extMeta.last_status === 'failed' || extMeta.last_status === 'rejected') {
      const errDetail = extMeta.last_error ? `：${esc(extMeta.last_error)}` : '';
      banners.push(`<div class="banner warn ext-banner"><span class="icon">⚠</span><div><div class="title">最近一次扩展采集${extMeta.last_status === 'rejected' ? '未通过校验' : '失败'}</div><div>系统已保留上次健康快照${errDetail}</div></div></div>`);
    }
    if (extState.error) {
      banners.push(`<div class="banner error ext-banner"><span class="icon">⛔</span><div><div class="title">无法读取扩展数据</div><div>${esc(extState.error)}</div></div><div class="banner-actions"><button type="button" class="btn small" data-ext-retry="${esc(extMeta.slug)}">重试</button></div></div>`);
    }
    return banners.join('');
  }

  function renderExtensionTab(extMeta, extState, helpers = {}) {
    const dateFn = helpers.date || ((iso) => iso || '—');
    const agoFn = helpers.ago || (() => '');
    const ui = extState.ui || (extState.ui = createExtUiState());
    ui.details.clear();

    const bannersHtml = renderExtensionBanners(extMeta, extState);

    if (extMeta.render_mode === 'custom_app') {
      if (helpers.independentOrigin !== true) {
        return `${bannersHtml}<div class="banner warn ext-banner"><span class="icon">🔒</span><div><div class="title">${esc(extMeta.title)} 需要独立公开看板域名</div><div>当前看板正运行在共享控制台域名下，基于同源隔离策略已禁止嵌入自定义静态子应用；请先在控制台「全局设置 → 公网接入」配置并验证独立公开看板域名。</div></div></div>`;
      }
      if (!extMeta.published || !extMeta.app_path) {
        return `${bannersHtml}<div class="banner info ext-banner"><span class="icon">ℹ</span><div><div class="title">${esc(extMeta.title)} 尚未发布静态子应用</div><div>请在控制台触发采集发布（需要独立公开看板域名）。</div></div></div>`;
      }
      const frameSrc = buildCustomAppFrameUrl(extMeta, {
        subHash: helpers.subHash || '',
        reloadNonce: helpers.reloadNonce || 0,
      });
      const openHref = buildCustomAppFrameUrl(extMeta, { subHash: helpers.subHash || '' });
      if (!frameSrc || !openHref) {
        return `${bannersHtml}<div class="banner error ext-banner"><span class="icon">⛔</span><div><div class="title">子应用入口路径无效</div><div>自定义静态子应用入口必须位于同仓相对目录 <code>./apps/${esc(extMeta.slug)}/</code> 下。</div></div></div>`;
      }
      const collectedMeta = extMeta.last_collected_at
        ? `数据更新于 ${dateFn(new Date(Number(extMeta.last_collected_at)).toISOString())}${agoFn(new Date(Number(extMeta.last_collected_at)).toISOString()) ? `（${agoFn(new Date(Number(extMeta.last_collected_at)).toISOString())}）` : ''}`
        : '';
      const frameKey = `${extMeta.active_version}:${extMeta.last_collected_at ?? ''}:${helpers.reloadNonce || 0}:1`;
      const initialHeight = clampFrameHeight(extState.appHeight) || CUSTOM_APP_DEFAULT_HEIGHT;
      const openLinkHtml = `<a class="btn small" data-ext-app-open="${esc(extMeta.slug)}" href="${esc(openHref)}" target="_blank" rel="noopener">在新标签页打开 ↗</a>`;
      return `<div class="ext-app-banner-slot">${bannersHtml}</div>`
        + `<div class="ext-app-bar">`
        + `<div class="ext-app-title"><h2>${esc(extMeta.title)}</h2><span class="badge info">自定义子应用 v${esc(extMeta.active_version)}</span>${collectedMeta ? `<span class="muted small">${esc(collectedMeta)}</span>` : ''}</div>`
        + `<div class="ext-app-actions"><button type="button" class="btn small" data-ext-app-reload="${esc(extMeta.slug)}">重新加载</button>${openLinkHtml}</div>`
        + `</div>`
        + `<div class="ext-app-frame-wrap">`
        + `<div class="ext-app-loading" data-ext-app-loading="${esc(extMeta.slug)}"><span class="spinner"></span>正在载入子应用…</div>`
        + `<iframe class="ext-app-frame" data-ext-app-frame="${esc(extMeta.slug)}" data-ext-app-key="${esc(frameKey)}" src="${esc(frameSrc)}" title="${esc(extMeta.title)}（自定义静态子应用）" referrerpolicy="same-origin" loading="lazy" style="height:${initialHeight}px"></iframe>`
        + `</div>`;
    }

    if (!extMeta.published) {
      return `${bannersHtml}<div class="banner info ext-banner"><span class="icon">⏳</span><div><div class="title">${esc(extMeta.title)} 尚未发布数据</div><div>该声明式扩展已启用（v${esc(extMeta.active_version)}），等待首次定时/Webhook 采集，或在控制台点击「立即采集」。</div></div></div>`;
    }
    if (extState.loading && !extState.doc) {
      return `${bannersHtml}<div class="skeleton"><span class="spinner"></span>正在载入「${esc(extMeta.title)}」数据…</div>`;
    }
    const doc = extState.doc;
    if (!doc || typeof doc !== 'object') {
      return `${bannersHtml}<div class="empty">暂无可渲染的扩展内容</div>`;
    }
    if (doc.schema !== 'launchpad.board-tab/v1') {
      return `${bannersHtml}<div class="banner error ext-banner"><span class="icon">⛔</span><div><div class="title">不支持的扩展协议版本</div><div>收到 <code>${esc(doc.schema || 'unknown')}</code>，预期 <code>launchpad.board-tab/v1</code>。</div></div></div>`;
    }

    const activeFilters = ensureFilters(doc, ui);
    const allSections = Array.isArray(doc.sections) ? doc.sections : [];
    const visibleSections = allSections.filter((sec) => sectionMatchesFilters(sec, activeFilters));

    const headerMeta = [
      doc.generated_at ? `数据生成于 ${dateFn(doc.generated_at)}${agoFn(doc.generated_at) ? `（${agoFn(doc.generated_at)}）` : ''}` : '',
      `v${extMeta.active_version}`,
    ].filter(Boolean).join(' · ');

    const headerHtml = `<div class="ext-header">
      <div>
        <h2>${esc(extMeta.title)}</h2>
        ${doc.summary ? `<p class="ext-summary">${esc(doc.summary)}</p>` : ''}
      </div>
      <div class="ext-meta muted small">${esc(headerMeta)}</div>
    </div>`;

    const filtersBar = Array.isArray(doc.filters) && doc.filters.length
      ? `<div class="filters ext-filters" role="region" aria-label="扩展筛选">${doc.filters.map((f) =>
          `<label>${esc(f.label)} <select data-ext-slug="${esc(extMeta.slug)}" data-ext-filter="${esc(f.id)}">${(f.options || []).map((opt) =>
            `<option value="${esc(opt)}"${activeFilters[f.id] === opt ? ' selected' : ''}>${esc(opt)}</option>`
          ).join('')}</select></label>`
        ).join('')}</div>`
      : '';

    const tocHtml = visibleSections.length >= 2
      ? `<nav class="ext-toc" aria-label="页内分区跳转">${visibleSections.map((sec) =>
          `<button type="button" class="ext-toc-btn" data-ext-jump="ext-${esc(extMeta.slug)}-sec-${esc(sec.id)}">${esc(sec.title)}</button>`
        ).join('')}</nav>`
      : '';

    const sectionsHtml = visibleSections.length
      ? visibleSections.map((sec) => {
          const domId = `ext-${extMeta.slug}-sec-${sec.id}`;
          let inner;
          try {
            switch (sec.type) {
              case 'kpi_strip': inner = renderKpiStrip(sec); break;
              case 'timeseries': inner = renderTimeseriesSection(extMeta.slug, sec, ui); break;
              case 'matrix': inner = renderMatrixSection(extMeta.slug, sec, ui); break;
              case 'grouped_table': inner = renderGroupedTableSection(extMeta.slug, sec, ui); break;
              case 'breakdown_tree': inner = renderBreakdownTreeSection(extMeta.slug, sec, ui); break;
              default: inner = `<div class="muted">不支持的区块类型：<code>${esc(sec.type)}</code></div>`;
            }
          } catch (err) {
            console.error(err);
            inner = `<div class="banner error ext-banner"><span class="icon">⛔</span><div><div class="title">该区块渲染出错</div><div class="mono">${esc(err?.message || String(err))}</div></div></div>`;
          }
          return `<section class="card ext-section" id="${esc(domId)}" data-ext-section="${esc(sec.id)}" data-ext-type="${esc(sec.type)}">
            <div class="ext-section-head">
              <h3>${esc(sec.title)}</h3>
              ${sec.description ? `<p class="muted small">${esc(sec.description)}</p>` : ''}
            </div>
            ${inner}
          </section>`;
        }).join('')
      : '<div class="card"><div class="empty">当前筛选条件下没有可展示的区块</div></div>';

    return `${bannersHtml}${headerHtml}${filtersBar}${tocHtml}<div class="ext-sections">${sectionsHtml}</div>`;
  }

  function drawCharts(root, slug, extState, showTip) {
    if (!root || !extState?.doc?.sections || !extState.ui) return;
    const byId = new Map(extState.doc.sections.map((s) => [s.id, s]));
    root.querySelectorAll(`[data-ext-ts-host="${CSS.escape ? CSS.escape(slug) : slug}"]`).forEach((host) => {
      const sec = byId.get(host.dataset.extTsId);
      if (sec) drawTimeseriesChart(host, sec, extState.ui, showTip);
    });
  }

  function renderDetailDrawer(drawerEl, payload) {
    if (!drawerEl || !payload) return;
    const statusBadge = payload.statusLabel
      ? `<span class="badge ${payload.statusClass === 'pass' ? 'good' : payload.statusClass === 'fail' ? 'bad' : payload.statusClass === 'warn' ? 'warn' : ''}">${esc(payload.statusLabel)}</span>`
      : '';
    const linkHtml = payload.url ? `<p style="margin-top:12px">${safeLink(payload.url, '打开关联链接 ↗', 'btn primary')}</p>` : '';
    drawerEl.innerHTML = `<div class="drawer-head">
        ${statusBadge}
        <span class="grow"></span>
        <button type="button" class="btn small" data-ext-drawer-close aria-label="关闭详情">关闭</button>
      </div>
      <h3 class="drawer-title">${esc(payload.title)}</h3>
      ${payload.subtitle ? `<div class="drawer-meta">${esc(payload.subtitle)}</div>` : ''}
      ${payload.valueText ? `<div class="drawer-meta">取值：<code>${esc(payload.valueText)}</code></div>` : ''}
      <h4>详细说明</h4>
      <div class="md"><pre>${esc(payload.detail)}</pre></div>
      ${linkHtml}`;
    drawerEl.classList.remove('hidden');
  }

  window.GSBDeclarative = {
    safeUrl,
    safeCustomAppUrl,
    sanitizeCustomAppSubHash,
    clampFrameHeight,
    parseCustomAppMessage,
    buildCustomAppFrameUrl,
    renderExtensionBanners,
    createExtUiState,
    renderExtensionTab,
    drawCharts,
    renderDetailDrawer,
  };
})();
