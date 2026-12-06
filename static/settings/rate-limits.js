// GitHub's hourly request windows per credential, grouped by account: the App's own (JWT), each installation (an
// organization or user, shared by every repository and task agent there) and a bot account's user.
const windowNames = { core: 'REST', graphql: 'GraphQL', search: () => t('settings.github.rate_window_search') };
const PACING_SVG_NS = 'http://www.w3.org/2000/svg';

function rateLimitWindowName(resource) {
  const entry = windowNames[resource];
  return typeof entry === 'function' ? entry() : (entry || resource);
}

function pacingBucketLabel(bucket) {
  if (bucket.kind === 'app') return t('settings.github.rate_who_app');
  if (bucket.kind === 'user') return t('settings.github.rate_who_user', { owner: bucket.owner || t('settings.github.rate_login_unknown') });
  if (bucket.kind === 'oauth') return t('settings.github.rate_who_oauth');
  if (bucket.kind === 'anonymous') return t('settings.github.rate_who_anonymous');
  return bucket.owner
    ? t('settings.github.rate_who_install_owner', { owner: bucket.owner, id: bucket.installation_id || bucket.key })
    : t('settings.github.rate_who_install', { id: bucket.installation_id || bucket.key });
}

function pacingSvgEl(tag, attrs = {}) {
  const node = document.createElementNS(PACING_SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  return node;
}

function formatPacingDuration(ms) {
  if (!ms || ms <= 0) return t('settings.github.pacing_unlimited');
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`;
}

function formatPacingCap(limit) {
  return limit && limit > 0 ? String(limit) : t('settings.github.pacing_unlimited');
}

function formatPacingClock(ms) {
  return timestamp(new Date(ms).toISOString()).slice(11, 19);
}

function formatPacingMinute(ms) {
  return timestamp(new Date(ms).toISOString()).slice(11, 16);
}

function pacingNiceCeiling(peak) {
  const raw = Math.max(4, Number(peak) || 0);
  const exp = Math.pow(10, Math.floor(Math.log10(raw)));
  const scaled = raw / exp;
  let nice;
  if (scaled <= 1) nice = 1;
  else if (scaled <= 2) nice = 2;
  else if (scaled <= 4) nice = 4;
  else if (scaled <= 5) nice = 5;
  else if (scaled <= 8) nice = 8;
  else nice = 10;
  return Math.max(4, Math.ceil(nice * exp));
}

/**
 * Pure geometry helper for the 60-minute GitHub pacing & throttling stacked bar chart.
 * Produces deterministic coordinates for unit testing and strict-CSP SVG rendering.
 */
function computePacingChartGeometry(timeline, options = {}) {
  const width = options.width ?? 680;
  const height = options.height ?? 180;
  const padLeft = options.padLeft ?? 38;
  const padRight = options.padRight ?? 14;
  const padTop = options.padTop ?? 14;
  const padBottom = options.padBottom ?? 26;
  const plotW = Math.max(60, width - padLeft - padRight);
  const plotH = Math.max(40, height - padTop - padBottom);
  const points = Array.isArray(timeline) ? timeline : [];
  const count = Math.max(1, points.length);
  let peak = 0;
  let totalActivity = 0;
  for (const pt of points) {
    const writes = Math.max(0, Number(pt?.writes) || 0);
    const reads = Math.max(0, Number(pt?.reads) || 0);
    const throttle = Math.max(0, (Number(pt?.deferred) || 0) + (Number(pt?.blocked) || 0));
    const sum = writes + reads + throttle;
    if (sum > peak) peak = sum;
    totalActivity += sum;
  }
  const yMax = pacingNiceCeiling(peak);
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map(frac => {
    const value = Math.round(yMax * frac);
    const y = Math.round((padTop + plotH * (1 - frac)) * 100) / 100;
    return { value, y };
  });
  const slotW = plotW / count;
  const barW = Math.max(2, Math.round((slotW * 0.72) * 100) / 100);
  const barInset = (slotW - barW) / 2;
  const baselineY = padTop + plotH;
  const bars = points.map((pt, idx) => {
    const writes = Math.max(0, Number(pt?.writes) || 0);
    const reads = Math.max(0, Number(pt?.reads) || 0);
    const pointsUsed = Math.max(0, Number(pt?.points) || 0);
    const deferred = Math.max(0, Number(pt?.deferred) || 0);
    const blocked = Math.max(0, Number(pt?.blocked) || 0);
    const throttle = deferred + blocked;
    const xSlot = Math.round((padLeft + idx * slotW) * 100) / 100;
    const x = Math.round((xSlot + barInset) * 100) / 100;
    const readH = reads > 0 ? Math.max(2, Math.round(((reads / yMax) * plotH) * 100) / 100) : 0;
    const writeH = writes > 0 ? Math.max(2, Math.round(((writes / yMax) * plotH) * 100) / 100) : 0;
    const throttleH = throttle > 0 ? Math.max(3, Math.round(((throttle / yMax) * plotH) * 100) / 100) : 0;
    const clampedReadH = Math.min(plotH, readH);
    const readY = Math.round((baselineY - clampedReadH) * 100) / 100;
    const clampedWriteH = Math.min(Math.max(0, readY - padTop), writeH);
    const writeY = Math.round((readY - clampedWriteH) * 100) / 100;
    const clampedThrottleH = Math.min(Math.max(0, writeY - padTop), throttleH);
    const throttleY = Math.round((writeY - clampedThrottleH) * 100) / 100;
    return {
      index: idx,
      minute: Number(pt?.minute) || 0,
      writes,
      reads,
      points: pointsUsed,
      deferred,
      blocked,
      throttle,
      xSlot,
      slotW: Math.round(slotW * 100) / 100,
      x,
      barW,
      readY,
      readH: clampedReadH,
      writeY,
      writeH: clampedWriteH,
      throttleY,
      throttleH: clampedThrottleH,
    };
  });
  const tickIndices = points.length >= 5
    ? [0, Math.floor((points.length - 1) * 0.25), Math.floor((points.length - 1) * 0.5), Math.floor((points.length - 1) * 0.75), points.length - 1]
    : points.map((_, idx) => idx);
  const xTicks = [...new Set(tickIndices)].map(idx => {
    const bar = bars[idx];
    const isLast = idx === points.length - 1;
    const x = bar ? Math.round((bar.xSlot + bar.slotW / 2) * 100) / 100 : padLeft;
    return {
      index: idx,
      minute: bar ? bar.minute : 0,
      x,
      isLast,
      anchor: idx === 0 ? 'start' : isLast ? 'end' : 'middle',
    };
  });
  return { width, height, padLeft, padRight, padTop, padBottom, plotW, plotH, baselineY, yMax, yTicks, xTicks, bars, totalActivity };
}

function renderPacingMeter(label, value, limit) {
  const hasLimit = Number.isFinite(limit) && limit > 0;
  const ratio = hasLimit ? Math.min(1, Math.max(0, value / limit)) : 0;
  const pct = Math.round(ratio * 100);
  const fillWidth = value > 0 && hasLimit ? Math.max(3, pct) : 0;
  const tone = !hasLimit ? '' : ratio >= 0.9 ? ' is-danger' : ratio >= 0.7 ? ' is-warn' : '';
  const wrap = element('div', '', 'pacing-meter-item');
  const head = element('div', '', 'pacing-meter-head');
  const valueText = hasLimit ? `${value} / ${limit} (${pct}%)` : `${value} / ${t('settings.github.pacing_unlimited')}`;
  head.append(element('span', label, 'pacing-meter-label'), element('strong', valueText, 'pacing-meter-value'));
  const svg = pacingSvgEl('svg', {
    class: 'pacing-meter-svg',
    viewBox: '0 0 400 8',
    preserveAspectRatio: 'none',
    role: 'img',
    'aria-label': `${label}: ${valueText}`,
  });
  svg.append(pacingSvgEl('rect', { class: 'pacing-meter-track', x: 0, y: 0, width: 400, height: 8, rx: 4 }));
  if (fillWidth > 0) {
    svg.append(pacingSvgEl('rect', { class: `pacing-meter-fill${tone}`, x: 0, y: 0, width: Math.min(400, Math.round(fillWidth * 4)), height: 8, rx: 4 }));
  }
  wrap.append(head, svg);
  return wrap;
}

function renderPacingTimelineChart(timeline) {
  const geom = computePacingChartGeometry(timeline);
  const box = element('div', '', 'pacing-chart-card');
  const head = element('div', '', 'pacing-chart-head');
  const legend = element('div', '', 'pacing-legend');
  const legendItem = (cls, label) => {
    const span = element('span', '', 'pacing-legend-item');
    span.append(element('span', '', `pacing-swatch ${cls}`), element('span', label));
    return span;
  };
  legend.append(
    legendItem('is-write', t('settings.github.pacing_legend_write')),
    legendItem('is-read', t('settings.github.pacing_legend_read')),
    legendItem('is-throttle', t('settings.github.pacing_legend_throttle')),
  );
  head.append(element('h3', t('settings.github.pacing_chart_heading'), 'pacing-subhead'), legend);

  const svg = pacingSvgEl('svg', {
    class: 'pacing-timeline-svg',
    viewBox: `0 0 ${geom.width} ${geom.height}`,
    role: 'img',
    'aria-label': t('settings.github.pacing_chart_aria'),
  });
  for (const tick of geom.yTicks) {
    svg.append(pacingSvgEl('line', {
      class: tick.value === 0 ? 'pacing-axis-line' : 'pacing-grid-line',
      x1: geom.padLeft,
      y1: tick.y,
      x2: geom.width - geom.padRight,
      y2: tick.y,
    }));
    const lbl = pacingSvgEl('text', {
      class: 'pacing-axis-label',
      x: geom.padLeft - 6,
      y: tick.y + 4,
      'text-anchor': 'end',
    });
    lbl.textContent = String(tick.value);
    svg.append(lbl);
  }

  const detail = element('p', geom.totalActivity ? t('settings.github.pacing_chart_hint') : t('settings.github.pacing_chart_empty'), 'pacing-chart-detail');
  detail.setAttribute('aria-live', 'polite');

  const announceBar = bar => {
    detail.textContent = t('settings.github.pacing_chart_detail', {
      time: bar.minute ? formatPacingMinute(bar.minute) : '—',
      writes: bar.writes,
      reads: bar.reads,
      points: bar.points,
      deferred: bar.deferred,
      blocked: bar.blocked,
    });
  };

  for (const bar of geom.bars) {
    const group = pacingSvgEl('g', { class: 'pacing-bar-group' });
    if (bar.readH > 0) {
      group.append(pacingSvgEl('rect', { class: 'pacing-bar-read', x: bar.x, y: bar.readY, width: bar.barW, height: bar.readH, rx: 1.5 }));
    }
    if (bar.writeH > 0) {
      group.append(pacingSvgEl('rect', { class: 'pacing-bar-write', x: bar.x, y: bar.writeY, width: bar.barW, height: bar.writeH, rx: 1.5 }));
    }
    if (bar.throttleH > 0) {
      group.append(pacingSvgEl('rect', { class: 'pacing-bar-throttle', x: bar.x, y: bar.throttleY, width: bar.barW, height: bar.throttleH, rx: 1.5 }));
    }
    const hit = pacingSvgEl('rect', {
      class: 'pacing-bar-hit',
      x: bar.xSlot,
      y: geom.padTop,
      width: bar.slotW,
      height: geom.plotH,
      tabindex: 0,
      role: 'button',
      'aria-label': t('settings.github.pacing_chart_detail', {
        time: bar.minute ? formatPacingMinute(bar.minute) : '—',
        writes: bar.writes,
        reads: bar.reads,
        points: bar.points,
        deferred: bar.deferred,
        blocked: bar.blocked,
      }),
    });
    const title = pacingSvgEl('title');
    title.textContent = hit.getAttribute('aria-label');
    hit.append(title);
    hit.addEventListener('mouseenter', () => announceBar(bar));
    hit.addEventListener('focus', () => announceBar(bar));
    group.append(hit);
    svg.append(group);
  }

  for (const tick of geom.xTicks) {
    const lbl = pacingSvgEl('text', {
      class: 'pacing-axis-label',
      x: tick.x,
      y: geom.height - 6,
      'text-anchor': tick.anchor,
    });
    lbl.textContent = tick.isLast
      ? t('settings.github.pacing_chart_now')
      : tick.minute ? formatPacingMinute(tick.minute) : '';
    svg.append(lbl);
  }

  const scroll = element('div', '', 'pacing-chart-scroll');
  scroll.append(svg);
  box.append(head, scroll, detail);
  return box;
}

function pacingBucketStatusBadge(bucket, now) {
  if (bucket.blocked_until && bucket.blocked_until > now) {
    return badge(t('settings.github.rate_status_blocked', { time: formatPacingClock(bucket.blocked_until) }), 'danger');
  }
  const p = bucket.pacing || {};
  if (p.next_write_at && p.next_write_at > now) {
    return badge(t('settings.github.pacing_status_pacing', { time: formatPacingClock(p.next_write_at) }), 'warning');
  }
  if ((p.queued_writes || 0) > 0 || (p.queued_reads || 0) > 0) {
    return badge(t('settings.github.pacing_status_queued', { writes: p.queued_writes || 0, reads: p.queued_reads || 0 }), 'info');
  }
  if (p.active_write || (p.active_reads || 0) > 0) {
    return badge(t('settings.github.pacing_status_active'), 'info');
  }
  return badge(t('settings.github.pacing_status_idle'), 'success');
}

function pacingStatusBody(view, redraw, onLimitsRefreshed) {
  const nodes = [];
  const head = element('div', '', 'pacing-toolbar');
  const intro = note(t('settings.github.pacing_intro'));
  const refreshBtn = button(t('settings.github.pacing_refresh'), async () => {
    refreshBtn.disabled = true;
    try {
      view.limits = await api('/api/github/rate-limits');
      redraw(t('settings.github.pacing_refreshed'));
      if (typeof onLimitsRefreshed === 'function') onLimitsRefreshed();
    } catch (err) {
      refreshBtn.disabled = false;
      errLine.textContent = readErrorText(err);
    }
  }, 'quiet');
  const errLine = element('p', '', 'view-error');
  errLine.setAttribute('role', 'alert');
  head.append(intro, refreshBtn);
  nodes.push(head, errLine);

  const pacing = view.limits?.pacing;
  if (!pacing) {
    nodes.push(element('p', t('settings.github.pacing_unavailable'), 'view-error'));
    return nodes;
  }

  const limits = pacing.limits || {};
  const totals = pacing.totals || {};
  const now = Number(view.limits?.now) || Date.now();

  // Policy chips showing live control-plane soft caps.
  const policy = element('div', '', 'pacing-policy');
  for (const chipText of [
    t('settings.github.pacing_policy_interval', { value: formatPacingDuration(limits.min_write_interval_ms) }),
    t('settings.github.pacing_policy_writes_min', { value: formatPacingCap(limits.max_writes_per_minute) }),
    t('settings.github.pacing_policy_writes_hour', { value: formatPacingCap(limits.max_writes_per_hour) }),
    t('settings.github.pacing_policy_points_min', { value: formatPacingCap(limits.max_points_per_minute) }),
    t('settings.github.pacing_policy_read_conc', { value: formatPacingCap(limits.max_read_concurrency) }),
    t('settings.github.pacing_policy_wait', { value: formatPacingDuration(limits.max_inline_wait_ms) }),
  ]) {
    policy.append(element('span', chipText, 'pacing-chip'));
  }
  nodes.push(policy);

  // 4 numeric KPI cards matching the GitHub connections summary grid.
  const kpis = element('div', '', 'gh-summary-grid pacing-kpis');
  const kpiCard = (label, value, sub, tone = '') => {
    const box = element('div', '', `gh-stat${tone ? ' ' + tone : ''}`);
    box.append(
      element('span', label, 'gh-stat-label'),
      element('strong', value, 'gh-stat-value'),
      element('span', sub, 'gh-stat-sub muted'),
    );
    return box;
  };
  const hasThrottleAlert = (totals.blocked_buckets || 0) > 0 || (totals.waiting_tasks || 0) > 0 || (totals.deferred_last_hour || 0) > 0 || (totals.blocked_last_hour || 0) > 0;
  kpis.append(
    kpiCard(
      t('settings.github.pacing_kpi_writes_queue'),
      t('settings.github.pacing_kpi_writes_queue_val', { queued: totals.queued_writes || 0 }),
      t('settings.github.pacing_kpi_writes_queue_sub', { active: totals.active_writes || 0 }),
      (totals.queued_writes || 0) > 0 ? 'gh-stat-warning' : '',
    ),
    kpiCard(
      t('settings.github.pacing_kpi_reads_queue'),
      t('settings.github.pacing_kpi_reads_queue_val', { active: totals.active_reads || 0, limit: formatPacingCap(limits.max_read_concurrency) }),
      t('settings.github.pacing_kpi_reads_queue_sub', { queued: totals.queued_reads || 0 }),
      (totals.queued_reads || 0) > 0 ? 'gh-stat-warning' : '',
    ),
    kpiCard(
      t('settings.github.pacing_kpi_minute'),
      t('settings.github.pacing_kpi_minute_val', { points: totals.points_last_minute || 0 }),
      t('settings.github.pacing_kpi_minute_sub', { writes: totals.writes_last_minute || 0, reads: totals.reads_last_minute || 0 }),
    ),
    kpiCard(
      t('settings.github.pacing_kpi_hour'),
      t('settings.github.pacing_kpi_hour_val', { writes: totals.writes_last_hour || 0 }),
      (totals.blocked_buckets || 0) > 0 || (totals.waiting_tasks || 0) > 0
        ? t('settings.github.pacing_kpi_hour_blocked', { buckets: totals.blocked_buckets || 0, tasks: totals.waiting_tasks || 0 })
        : t('settings.github.pacing_kpi_hour_sub', {
          reads: totals.reads_last_hour || 0,
          deferred: totals.deferred_last_hour || 0,
          blocked: totals.blocked_last_hour || 0,
        }),
      hasThrottleAlert ? 'gh-stat-warning' : '',
    ),
  );
  nodes.push(kpis);

  // 60-minute SVG cadence & throttling chart.
  nodes.push(renderPacingTimelineChart(pacing.timeline || []));

  // Per-bucket live water-level meter cards (wrapped in a section div so `.side-card > h2` stays the only direct heading).
  const buckets = Array.isArray(pacing.buckets) ? pacing.buckets : [];
  const bucketsWrap = element('div', '', 'pacing-buckets-section');
  bucketsWrap.append(element('h3', t('settings.github.pacing_buckets_heading', { count: buckets.length }), 'pacing-subhead'));
  if (!buckets.length) {
    bucketsWrap.append(note(t('settings.github.pacing_buckets_empty')));
  } else {
    const list = element('div', '', 'pacing-bucket-list');
    for (const bucket of buckets) {
      const p = bucket.pacing || {};
      const lim = p.limits || limits;
      const card = element('div', '', `pacing-bucket-card${bucket.blocked_until && bucket.blocked_until > now ? ' is-blocked' : ''}`);
      const cardHead = element('div', '', 'pacing-bucket-head');
      const titleGroup = element('div', '', 'pacing-bucket-title');
      titleGroup.append(element('strong', pacingBucketLabel(bucket), 'pacing-bucket-name'));
      if (bucket.account_name) titleGroup.append(element('span', bucket.account_name, 'pacing-chip'));
      const statusWrap = element('div', '', 'pacing-bucket-status');
      statusWrap.append(pacingBucketStatusBadge(bucket, now));
      if (bucket.waiting_tasks) {
        statusWrap.append(element('span', t('settings.github.rate_waiting_tasks', { count: bucket.waiting_tasks }), 'muted'));
      }
      cardHead.append(titleGroup, statusWrap);

      const queueMeta = element('p', t('settings.github.pacing_bucket_queue', {
        activeWrite: p.active_write ? 1 : 0,
        queuedWrites: p.queued_writes || 0,
        activeReads: p.active_reads || 0,
        queuedReads: p.queued_reads || 0,
        deferred: p.deferred_last_hour || 0,
        blocked: p.blocked_last_hour || 0,
      }), 'pacing-bucket-meta muted');

      const meters = element('div', '', 'pacing-meters');
      meters.append(
        renderPacingMeter(t('settings.github.pacing_meter_writes_min'), p.writes_last_minute || 0, lim.max_writes_per_minute),
        renderPacingMeter(t('settings.github.pacing_meter_writes_hour'), p.writes_last_hour || 0, lim.max_writes_per_hour),
        renderPacingMeter(t('settings.github.pacing_meter_points_min'), p.points_last_minute || 0, lim.max_points_per_minute),
        renderPacingMeter(t('settings.github.pacing_meter_reads_conc'), p.active_reads || 0, lim.max_read_concurrency),
      );
      card.append(cardHead, queueMeta, meters);
      list.append(card);
    }
    bucketsWrap.append(list);
  }
  nodes.push(bucketsWrap);
  nodes.push(note(t('settings.github.pacing_updated_at', { time: timestamp(new Date(now).toISOString()) })));
  return nodes;
}

function rateLimitBody(view, redraw, onLimitsProbed) {
  const nodes = [note(t('settings.github.rate_intro'))];
  if (!view.limits) { nodes.push(element('p', t('settings.github.rate_unavailable'), 'view-error')); return nodes; }
  for (const account of view.accounts) {
    const recorded = view.limits.accounts.find(row => row.account_id === account.id), head = element('div', '', 'actions settings-list-head');
    const probe = button(t('settings.github.rate_probe'), async () => {
      probe.disabled = true;
      try {
        view.limits = await api(`/api/accounts/${account.id}/rate-limits/probe`, 'POST', {});
        redraw(t('settings.github.rate_probed', { name: account.name }));
        if (typeof onLimitsProbed === 'function') onLimitsProbed();
      } catch (err) { probe.disabled = false; message.textContent = readErrorText(err); }
    }, ''), message = element('p', '', 'view-error');
    message.setAttribute('role', 'alert');
    const accountKind = account.type === 'github_app' ? 'GitHub App' : t('settings.github.rate_token_kind');
    const headingText = t('settings.github.rate_account_heading', { name: account.name, kind: accountKind });
    head.append(element('h3', headingText, 'rate-account'), probe); nodes.push(head, message);
    if (!recorded?.buckets.length) { nodes.push(note(t('settings.github.rate_empty'))); continue; }
    const captions = [
      t('settings.github.rate_col_subject'),
      t('settings.github.rate_col_quota'),
      t('settings.github.rate_col_used'),
      t('settings.github.rate_col_remaining'),
      t('settings.github.rate_col_reset'),
      t('settings.github.rate_col_status'),
    ];
    const table = element('table', '', 'rule-table rate-table'), headRow = element('tr', '');
    for (const caption of captions) headRow.append(element('th', caption));
    const thead = document.createElement('thead'), body = document.createElement('tbody'); thead.append(headRow); table.append(thead, body);
    for (const bucket of recorded.buckets) for (const window of bucket.windows) {
      const row = element('tr', ''), cell = (label, value) => { const td = element('td', ''); td.dataset.label = label; td.append(value); row.append(td); };
      const who = pacingBucketLabel(bucket);
      const share = window.quota ? window.remaining / window.quota : 1, meter = element('span', '', 'rate-meter'), fill = element('span', '');
      fill.style.width = `${Math.round(Math.min(1, window.used / (window.quota || 1)) * 100)}%`; if (share < 0.1) fill.className = 'low'; meter.append(fill);
      const status = window.resource === 'core' && bucket.blocked_until
        ? badge(t('settings.github.rate_status_blocked', { time: timestamp(new Date(bucket.blocked_until).toISOString()).slice(11, 19) }), 'danger')
        : window.expired
          ? badge(t('settings.github.rate_status_expired'), '')
          : share < 0.1
            ? badge(t('settings.github.rate_status_low'), 'warning')
            : badge(t('settings.github.rate_status_ok'), 'success');
      const state = element('span', ''); state.append(status);
      if (window.resource === 'core' && bucket.waiting_tasks) state.append(' ', element('span', t('settings.github.rate_waiting_tasks', { count: bucket.waiting_tasks }), 'muted'));
      cell(captions[0], `${who} · ${rateLimitWindowName(window.resource)}`);
      cell(captions[1], String(window.quota)); const used = element('span', String(window.used)); used.append(' ', meter); cell(captions[2], used);
      cell(captions[3], String(window.remaining)); cell(captions[4], window.reset_at ? timestamp(new Date(window.reset_at).toISOString()) : '—'); cell(captions[5], state);
      body.append(row);
    }
    const wrap = element('div', '', 'rule-table-wrap'); wrap.append(table); nodes.push(wrap);
    const observed = recorded.buckets.flatMap(b => b.windows.map(w => w.observed_at)).sort().at(-1);
    if (observed) nodes.push(note(t('settings.github.rate_last_read', { time: timestamp(observed) })));
  }
  if (!view.accounts.length) nodes.push(note(t('settings.github.empty_accounts')));
  return nodes;
}
