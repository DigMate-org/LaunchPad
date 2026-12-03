import { hasPresignedUrlParameter } from './security-scan.js';

export const BOARD_TAB_SCHEMA = 'launchpad.board-tab/v1';

export type BoardTone = 'good' | 'warn' | 'bad' | 'neutral';
export type BoardCellStatus = 'pass' | 'fail' | 'warn' | 'skip' | 'unknown' | 'neutral';
export type BoardSectionType = 'kpi_strip' | 'timeseries' | 'matrix' | 'grouped_table' | 'breakdown_tree';

export interface BoardTabValidationError {
  path: string;
  code: string;
  message: string;
}

export interface BoardTabValidationSummary {
  schema: typeof BOARD_TAB_SCHEMA;
  generated_at: string;
  section_count: number;
  section_types: BoardSectionType[];
  filter_count: number;
}

export type BoardTabValidationResult =
  | { ok: true; summary: BoardTabValidationSummary }
  | { ok: false; errors: BoardTabValidationError[] };

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FILTER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_TONES = new Set<BoardTone>(['good', 'warn', 'bad', 'neutral']);
const VALID_CELL_STATUSES = new Set<BoardCellStatus>(['pass', 'fail', 'warn', 'skip', 'unknown', 'neutral']);
const MAX_ERRORS = 25;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates URLs appearing inside declarative board tab payloads.
 * Allows https/http URLs without presigned query tokens, or clean relative paths (e.g. `./pages/report.html`).
 */
export function isSafePublicBoardUrl(value: unknown): { ok: true } | { ok: false; reason: string } {
  if (typeof value !== 'string') return { ok: false, reason: 'url must be a string' };
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return { ok: false, reason: 'url is empty, too long, or contains control/whitespace characters' };
  }
  const presigned = hasPresignedUrlParameter(trimmed);
  if (presigned) return { ok: false, reason: `presigned URL parameter blocked (${presigned})` };

  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { ok: false, reason: 'unsupported URL protocol' };
      }
      if (parsed.username || parsed.password) {
        return { ok: false, reason: 'credentials in URL userinfo are forbidden' };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: 'malformed URL' };
    }
  }
  if (trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return { ok: false, reason: 'only https://, http://, or relative links are allowed' };
  }
  if (trimmed.includes('\\') || trimmed.split('/').some(seg => seg === '..')) {
    return { ok: false, reason: 'relative URL must not contain traversal' };
  }
  return { ok: true };
}

function checkString(
  errors: BoardTabValidationError[],
  value: unknown,
  path: string,
  options: { required?: boolean; min?: number; max: number; pattern?: RegExp; patternMsg?: string },
): string | undefined {
  if (value === undefined || value === null) {
    if (options.required) errors.push({ path, code: 'required', message: `${path} is required` });
    return undefined;
  }
  if (typeof value !== 'string') {
    errors.push({ path, code: 'invalid_type', message: `${path} must be a string` });
    return undefined;
  }
  const min = options.min ?? 0;
  if (value.length < min || value.length > options.max) {
    errors.push({ path, code: 'invalid_length', message: `${path} length must be ${min}..${options.max}` });
    return undefined;
  }
  if (options.pattern && !options.pattern.test(value)) {
    errors.push({ path, code: 'invalid_format', message: options.patternMsg || `${path} has invalid format` });
    return undefined;
  }
  return value;
}

function checkTone(errors: BoardTabValidationError[], value: unknown, path: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'string' || !VALID_TONES.has(value as BoardTone)) {
    errors.push({ path, code: 'invalid_enum', message: `${path} must be one of good, warn, bad, neutral` });
  }
}

function checkOptionalUrl(errors: BoardTabValidationError[], value: unknown, path: string): void {
  if (value === undefined || value === null || value === '') return;
  const checked = isSafePublicBoardUrl(value);
  if (!checked.ok) {
    errors.push({ path, code: 'invalid_url', message: `${path}: ${checked.reason}` });
  }
}

function validateKpiStrip(errors: BoardTabValidationError[], sec: Record<string, unknown>, base: string): void {
  if (!Array.isArray(sec.items) || sec.items.length < 1 || sec.items.length > 24) {
    errors.push({ path: `${base}.items`, code: 'invalid_array', message: `${base}.items must contain 1..24 items` });
    return;
  }
  for (let i = 0; i < sec.items.length && errors.length < MAX_ERRORS; i++) {
    const item = sec.items[i];
    const p = `${base}.items[${i}]`;
    if (!isPlainObject(item)) {
      errors.push({ path: p, code: 'invalid_type', message: `${p} must be an object` });
      continue;
    }
    checkString(errors, item.label, `${p}.label`, { required: true, min: 1, max: 80 });
    if (typeof item.value !== 'string' && !(typeof item.value === 'number' && Number.isFinite(item.value))) {
      errors.push({ path: `${p}.value`, code: 'invalid_type', message: `${p}.value must be a string or finite number` });
    } else if (typeof item.value === 'string' && item.value.length > 80) {
      errors.push({ path: `${p}.value`, code: 'invalid_length', message: `${p}.value must be <= 80 chars` });
    }
    checkString(errors, item.unit, `${p}.unit`, { max: 24 });
    checkString(errors, item.delta, `${p}.delta`, { max: 48 });
    checkTone(errors, item.tone, `${p}.tone`);
    checkString(errors, item.detail, `${p}.detail`, { max: 500 });
    checkOptionalUrl(errors, item.url, `${p}.url`);
  }
}

function validateTimeseries(errors: BoardTabValidationError[], sec: Record<string, unknown>, base: string): void {
  if (!Array.isArray(sec.x_labels) || sec.x_labels.length > 366) {
    errors.push({ path: `${base}.x_labels`, code: 'invalid_array', message: `${base}.x_labels must be an array of 0..366 labels` });
    return;
  }
  for (let i = 0; i < sec.x_labels.length && errors.length < MAX_ERRORS; i++) {
    checkString(errors, sec.x_labels[i], `${base}.x_labels[${i}]`, { required: true, min: 1, max: 64 });
  }
  if (!Array.isArray(sec.series) || sec.series.length < 1 || sec.series.length > 16) {
    errors.push({ path: `${base}.series`, code: 'invalid_array', message: `${base}.series must contain 1..16 series` });
    return;
  }
  const len = sec.x_labels.length;
  for (let i = 0; i < sec.series.length && errors.length < MAX_ERRORS; i++) {
    const s = sec.series[i];
    const p = `${base}.series[${i}]`;
    if (!isPlainObject(s)) {
      errors.push({ path: p, code: 'invalid_type', message: `${p} must be an object` });
      continue;
    }
    checkString(errors, s.name, `${p}.name`, { required: true, min: 1, max: 80 });
    checkString(errors, s.unit, `${p}.unit`, { max: 24 });
    checkTone(errors, s.tone, `${p}.tone`);
    if (!Array.isArray(s.values) || s.values.length !== len) {
      errors.push({ path: `${p}.values`, code: 'length_mismatch', message: `${p}.values length must match x_labels (${len})` });
      continue;
    }
    for (let j = 0; j < s.values.length && errors.length < MAX_ERRORS; j++) {
      const v = s.values[j];
      if (v !== null && !(typeof v === 'number' && Number.isFinite(v))) {
        errors.push({ path: `${p}.values[${j}]`, code: 'invalid_type', message: `${p}.values[${j}] must be a finite number or null` });
      }
    }
  }
  if (sec.runs !== undefined) {
    if (!Array.isArray(sec.runs) || sec.runs.length !== len) {
      errors.push({ path: `${base}.runs`, code: 'length_mismatch', message: `${base}.runs length must match x_labels (${len})` });
    } else {
      for (let i = 0; i < sec.runs.length && errors.length < MAX_ERRORS; i++) {
        const r = sec.runs[i];
        if (r === null) continue;
        const p = `${base}.runs[${i}]`;
        if (!isPlainObject(r)) {
          errors.push({ path: p, code: 'invalid_type', message: `${p} must be an object or null` });
          continue;
        }
        checkString(errors, r.conclusion, `${p}.conclusion`, { max: 32 });
        checkString(errors, r.sha, `${p}.sha`, { max: 64 });
        checkString(errors, r.detail, `${p}.detail`, { max: 500 });
        checkOptionalUrl(errors, r.url, `${p}.url`);
      }
    }
  }
}

function validateMatrix(errors: BoardTabValidationError[], sec: Record<string, unknown>, base: string): void {
  if (!Array.isArray(sec.columns) || sec.columns.length > 120) {
    errors.push({ path: `${base}.columns`, code: 'invalid_array', message: `${base}.columns must be an array of 0..120 strings` });
    return;
  }
  for (let i = 0; i < sec.columns.length && errors.length < MAX_ERRORS; i++) {
    checkString(errors, sec.columns[i], `${base}.columns[${i}]`, { required: true, min: 1, max: 64 });
  }
  if (!Array.isArray(sec.rows) || sec.rows.length > 500) {
    errors.push({ path: `${base}.rows`, code: 'invalid_array', message: `${base}.rows must be an array of 0..500 rows` });
    return;
  }
  const colCount = sec.columns.length;
  for (let i = 0; i < sec.rows.length && errors.length < MAX_ERRORS; i++) {
    const row = sec.rows[i];
    const p = `${base}.rows[${i}]`;
    if (!isPlainObject(row)) {
      errors.push({ path: p, code: 'invalid_type', message: `${p} must be an object` });
      continue;
    }
    checkString(errors, row.group, `${p}.group`, { max: 120 });
    checkString(errors, row.name, `${p}.name`, { required: true, min: 1, max: 200 });
    checkString(errors, row.meta, `${p}.meta`, { max: 200 });
    if (!Array.isArray(row.cells) || row.cells.length !== colCount) {
      errors.push({ path: `${p}.cells`, code: 'length_mismatch', message: `${p}.cells length must match columns (${colCount})` });
      continue;
    }
    for (let j = 0; j < row.cells.length && errors.length < MAX_ERRORS; j++) {
      const cell = row.cells[j];
      if (cell === null) continue;
      const cp = `${p}.cells[${j}]`;
      if (!isPlainObject(cell)) {
        errors.push({ path: cp, code: 'invalid_type', message: `${cp} must be an object or null` });
        continue;
      }
      if (cell.status !== undefined && cell.status !== null) {
        if (typeof cell.status !== 'string' || !VALID_CELL_STATUSES.has(cell.status as BoardCellStatus)) {
          errors.push({ path: `${cp}.status`, code: 'invalid_enum', message: `${cp}.status must be pass/fail/warn/skip/unknown/neutral` });
        }
      }
      checkString(errors, cell.text, `${cp}.text`, { max: 64 });
      checkString(errors, cell.detail, `${cp}.detail`, { max: 1000 });
      checkOptionalUrl(errors, cell.url, `${cp}.url`);
    }
  }
}

function validateGroupedTable(errors: BoardTabValidationError[], sec: Record<string, unknown>, base: string): void {
  if (!Array.isArray(sec.groups) || sec.groups.length > 50) {
    errors.push({ path: `${base}.groups`, code: 'invalid_array', message: `${base}.groups must be an array of 0..50 groups` });
    return;
  }
  for (let i = 0; i < sec.groups.length && errors.length < MAX_ERRORS; i++) {
    const g = sec.groups[i];
    const p = `${base}.groups[${i}]`;
    if (!isPlainObject(g)) {
      errors.push({ path: p, code: 'invalid_type', message: `${p} must be an object` });
      continue;
    }
    checkString(errors, g.name, `${p}.name`, { required: true, min: 1, max: 120 });
    checkTone(errors, g.tone, `${p}.tone`);
    if (!Array.isArray(g.columns) || g.columns.length < 1 || g.columns.length > 20) {
      errors.push({ path: `${p}.columns`, code: 'invalid_array', message: `${p}.columns must contain 1..20 column labels` });
      continue;
    }
    for (let c = 0; c < g.columns.length && errors.length < MAX_ERRORS; c++) {
      checkString(errors, g.columns[c], `${p}.columns[${c}]`, { required: true, min: 1, max: 80 });
    }
    if (!Array.isArray(g.rows) || g.rows.length > 1000) {
      errors.push({ path: `${p}.rows`, code: 'invalid_array', message: `${p}.rows must be an array of 0..1000 rows` });
      continue;
    }
    const colCount = g.columns.length;
    for (let r = 0; r < g.rows.length && errors.length < MAX_ERRORS; r++) {
      const row = g.rows[r];
      const rp = `${p}.rows[${r}]`;
      if (!Array.isArray(row) || row.length !== colCount) {
        errors.push({ path: rp, code: 'length_mismatch', message: `${rp} must be an array of length ${colCount}` });
        continue;
      }
      for (let c = 0; c < row.length && errors.length < MAX_ERRORS; c++) {
        const cell = row[c];
        const cp = `${rp}[${c}]`;
        if (cell === null || typeof cell === 'boolean' || (typeof cell === 'number' && Number.isFinite(cell))) continue;
        if (typeof cell === 'string') {
          if (cell.length > 500) errors.push({ path: cp, code: 'invalid_length', message: `${cp} exceeds 500 chars` });
          continue;
        }
        if (isPlainObject(cell)) {
          checkString(errors, cell.text, `${cp}.text`, { required: true, min: 1, max: 300 });
          checkOptionalUrl(errors, cell.url, `${cp}.url`);
          checkTone(errors, cell.tone, `${cp}.tone`);
          checkString(errors, cell.detail, `${cp}.detail`, { max: 500 });
          continue;
        }
        errors.push({ path: cp, code: 'invalid_type', message: `${cp} must be a primitive or link cell object` });
      }
    }
  }
}

function validateBreakdownTree(errors: BoardTabValidationError[], sec: Record<string, unknown>, base: string): void {
  if (!Array.isArray(sec.metrics) || sec.metrics.length < 1 || sec.metrics.length > 12) {
    errors.push({ path: `${base}.metrics`, code: 'invalid_array', message: `${base}.metrics must contain 1..12 metrics` });
    return;
  }
  const metricIds = new Set<string>();
  for (let i = 0; i < sec.metrics.length && errors.length < MAX_ERRORS; i++) {
    const m = sec.metrics[i];
    const mp = `${base}.metrics[${i}]`;
    if (typeof m === 'string') {
      const id = checkString(errors, m, mp, { required: true, min: 1, max: 48 });
      if (id) metricIds.add(id);
    } else if (isPlainObject(m)) {
      const id = checkString(errors, m.id, `${mp}.id`, { required: true, min: 1, max: 48 });
      checkString(errors, m.label, `${mp}.label`, { required: true, min: 1, max: 80 });
      checkString(errors, m.unit, `${mp}.unit`, { max: 24 });
      if (id) metricIds.add(id);
    } else {
      errors.push({ path: mp, code: 'invalid_type', message: `${mp} must be a string or metric object` });
    }
  }
  if (!Array.isArray(sec.entries)) {
    errors.push({ path: `${base}.entries`, code: 'invalid_array', message: `${base}.entries must be an array` });
    return;
  }
  let totalNodes = 0;
  const walk = (nodes: unknown[], prefix: string, depth: number): void => {
    if (depth > 12) {
      errors.push({ path: prefix, code: 'max_depth', message: `${prefix} exceeds max tree depth 12` });
      return;
    }
    for (let i = 0; i < nodes.length && errors.length < MAX_ERRORS; i++) {
      if (++totalNodes > 5000) {
        errors.push({ path: prefix, code: 'max_entries', message: `${base}.entries exceeds max 5000 nodes` });
        return;
      }
      const node = nodes[i];
      const np = `${prefix}[${i}]`;
      if (!isPlainObject(node)) {
        errors.push({ path: np, code: 'invalid_type', message: `${np} must be an object` });
        continue;
      }
      checkString(errors, node.path, `${np}.path`, { required: true, min: 1, max: 300 });
      checkString(errors, node.label, `${np}.label`, { max: 160 });
      checkTone(errors, node.tone, `${np}.tone`);
      checkOptionalUrl(errors, node.url, `${np}.url`);
      if (!isPlainObject(node.values)) {
        errors.push({ path: `${np}.values`, code: 'invalid_type', message: `${np}.values must be an object` });
      } else {
        for (const [k, v] of Object.entries(node.values)) {
          if (errors.length >= MAX_ERRORS) break;
          if (metricIds.size && !metricIds.has(k)) {
            errors.push({ path: `${np}.values.${k}`, code: 'unknown_metric', message: `unknown metric ${k}` });
          } else if (v !== null && typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v))) {
            errors.push({ path: `${np}.values.${k}`, code: 'invalid_type', message: `${np}.values.${k} must be finite number, string, or null` });
          } else if (typeof v === 'string' && v.length > 64) {
            errors.push({ path: `${np}.values.${k}`, code: 'invalid_length', message: `${np}.values.${k} exceeds 64 chars` });
          }
        }
      }
      if (node.children !== undefined) {
        if (!Array.isArray(node.children)) {
          errors.push({ path: `${np}.children`, code: 'invalid_array', message: `${np}.children must be an array` });
        } else {
          walk(node.children, `${np}.children`, depth + 1);
        }
      }
    }
  };
  walk(sec.entries, `${base}.entries`, 1);
}

/**
 * Validates a declarative extension output document (`tab.json`) against `launchpad.board-tab/v1`.
 */
export function validateBoardTabDocument(doc: unknown): BoardTabValidationResult {
  const errors: BoardTabValidationError[] = [];
  if (!isPlainObject(doc)) {
    return { ok: false, errors: [{ path: '$', code: 'invalid_type', message: 'tab.json root must be a JSON object' }] };
  }
  if (doc.schema !== BOARD_TAB_SCHEMA) {
    errors.push({ path: 'schema', code: 'invalid_schema', message: `schema must equal "${BOARD_TAB_SCHEMA}"` });
  }
  const generatedAt = checkString(errors, doc.generated_at, 'generated_at', { required: true, min: 1, max: 64 });
  if (generatedAt && Number.isNaN(Date.parse(generatedAt))) {
    errors.push({ path: 'generated_at', code: 'invalid_timestamp', message: 'generated_at must be a valid ISO-8601 timestamp' });
  }
  checkString(errors, doc.summary, 'summary', { max: 2000 });

  let filterCount = 0;
  if (doc.filters !== undefined) {
    if (!Array.isArray(doc.filters) || doc.filters.length > 20) {
      errors.push({ path: 'filters', code: 'invalid_array', message: 'filters must be an array of 0..20 items' });
    } else {
      const seenFilterIds = new Set<string>();
      filterCount = doc.filters.length;
      for (let i = 0; i < doc.filters.length && errors.length < MAX_ERRORS; i++) {
        const f = doc.filters[i];
        const fp = `filters[${i}]`;
        if (!isPlainObject(f)) {
          errors.push({ path: fp, code: 'invalid_type', message: `${fp} must be an object` });
          continue;
        }
        const fid = checkString(errors, f.id, `${fp}.id`, { required: true, min: 1, max: 32, pattern: FILTER_ID_RE });
        if (fid) {
          if (seenFilterIds.has(fid)) errors.push({ path: `${fp}.id`, code: 'duplicate_id', message: `duplicate filter id: ${fid}` });
          seenFilterIds.add(fid);
        }
        checkString(errors, f.label, `${fp}.label`, { required: true, min: 1, max: 80 });
        if (!Array.isArray(f.options) || f.options.length < 1 || f.options.length > 100) {
          errors.push({ path: `${fp}.options`, code: 'invalid_array', message: `${fp}.options must contain 1..100 strings` });
        } else {
          for (let j = 0; j < f.options.length && errors.length < MAX_ERRORS; j++) {
            checkString(errors, f.options[j], `${fp}.options[${j}]`, { required: true, min: 1, max: 120 });
          }
          if (f.default !== undefined && (typeof f.default !== 'string' || !f.options.includes(f.default))) {
            errors.push({ path: `${fp}.default`, code: 'invalid_default', message: `${fp}.default must be one of options` });
          }
        }
      }
    }
  }

  const sectionTypes: BoardSectionType[] = [];
  if (!Array.isArray(doc.sections) || doc.sections.length > 50) {
    errors.push({ path: 'sections', code: 'invalid_array', message: 'sections must be an array of 0..50 sections' });
  } else {
    const seenSectionIds = new Set<string>();
    for (let i = 0; i < doc.sections.length && errors.length < MAX_ERRORS; i++) {
      const sec = doc.sections[i];
      const sp = `sections[${i}]`;
      if (!isPlainObject(sec)) {
        errors.push({ path: sp, code: 'invalid_type', message: `${sp} must be an object` });
        continue;
      }
      const sid = checkString(errors, sec.id, `${sp}.id`, { required: true, min: 1, max: 64, pattern: ID_RE });
      if (sid) {
        if (seenSectionIds.has(sid)) errors.push({ path: `${sp}.id`, code: 'duplicate_id', message: `duplicate section id: ${sid}` });
        seenSectionIds.add(sid);
      }
      checkString(errors, sec.title, `${sp}.title`, { required: true, min: 1, max: 160 });
      checkString(errors, sec.description, `${sp}.description`, { max: 1000 });
      if (sec.filter_values !== undefined) {
        if (!isPlainObject(sec.filter_values)) {
          errors.push({ path: `${sp}.filter_values`, code: 'invalid_type', message: `${sp}.filter_values must be an object` });
        }
      }
      const type = sec.type;
      switch (type) {
        case 'kpi_strip':
          sectionTypes.push(type);
          validateKpiStrip(errors, sec, sp);
          break;
        case 'timeseries':
          sectionTypes.push(type);
          validateTimeseries(errors, sec, sp);
          break;
        case 'matrix':
          sectionTypes.push(type);
          validateMatrix(errors, sec, sp);
          break;
        case 'grouped_table':
          sectionTypes.push(type);
          validateGroupedTable(errors, sec, sp);
          break;
        case 'breakdown_tree':
          sectionTypes.push(type);
          validateBreakdownTree(errors, sec, sp);
          break;
        default:
          errors.push({
            path: `${sp}.type`,
            code: 'invalid_section_type',
            message: `${sp}.type must be one of kpi_strip, timeseries, matrix, grouped_table, breakdown_tree`,
          });
      }
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    summary: {
      schema: BOARD_TAB_SCHEMA,
      generated_at: generatedAt!,
      section_count: sectionTypes.length,
      section_types: sectionTypes,
      filter_count: filterCount,
    },
  };
}
