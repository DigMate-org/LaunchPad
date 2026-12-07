// Daily disk-scan schedule shared by the control plane (src/app/storage.ts) and manager (manager/projects.mjs).
// All heavy background disk walks (project volume storage_scan, Docker /system/df, directory storageFootprint)
// run once per day in a bounded trigger window starting at the configured local wall-clock time
// (default 04:00 Asia/Shanghai), never re-triggering unexpectedly on daytime restarts or deploys.

export const DEFAULT_STORAGE_SCAN_TIME = '04:00';
export const DEFAULT_STORAGE_SCAN_TIMEZONE = 'Asia/Shanghai';
export const DEFAULT_STORAGE_SCAN_WINDOW_MS = 2 * 3600_000;
export const STORAGE_SCAN_TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

const formatters = new Map();

function formatterFor(timezone) {
  let formatter = formatters.get(timezone);
  if (formatter) return formatter;
  formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  if (formatters.size >= 64) formatters.clear();
  formatters.set(timezone, formatter);
  return formatter;
}

export function validStorageScanTime(value) {
  return typeof value === 'string' && STORAGE_SCAN_TIME_PATTERN.test(value.trim());
}

export function validStorageScanTimezone(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 100) return false;
  try {
    formatterFor(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function defaultStorageScanSchedule(env = process.env) {
  const rawTime = env?.BOT_STORAGE_SCAN_TIME;
  const rawTimezone = env?.BOT_STORAGE_SCAN_TIMEZONE;
  return {
    time: validStorageScanTime(rawTime) ? String(rawTime).trim() : DEFAULT_STORAGE_SCAN_TIME,
    timezone: validStorageScanTimezone(rawTimezone) ? String(rawTimezone).trim() : DEFAULT_STORAGE_SCAN_TIMEZONE,
  };
}

export function normalizeStorageScanSchedule(input, fallback = defaultStorageScanSchedule()) {
  const base = {
    time: validStorageScanTime(fallback?.time) ? String(fallback.time).trim() : DEFAULT_STORAGE_SCAN_TIME,
    timezone: validStorageScanTimezone(fallback?.timezone) ? String(fallback.timezone).trim() : DEFAULT_STORAGE_SCAN_TIMEZONE,
  };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base;
  return {
    time: validStorageScanTime(input.time) ? String(input.time).trim() : base.time,
    timezone: validStorageScanTimezone(input.timezone) ? String(input.timezone).trim() : base.timezone,
  };
}

function scheduleError(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

export function parseStorageScanScheduleInput(input, fallback = defaultStorageScanSchedule()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw scheduleError('invalid_storage_scan_schedule');
  const keys = Object.keys(input);
  if (!keys.length || keys.some(key => key !== 'time' && key !== 'timezone')) {
    throw scheduleError('invalid_storage_scan_schedule');
  }
  const base = normalizeStorageScanSchedule(fallback);
  let time = base.time;
  if (input.time !== undefined) {
    if (!validStorageScanTime(input.time)) throw scheduleError('invalid_storage_scan_time');
    time = String(input.time).trim();
  }
  let timezone = base.timezone;
  if (input.timezone !== undefined) {
    if (!validStorageScanTimezone(input.timezone)) throw scheduleError('invalid_storage_scan_timezone');
    timezone = String(input.timezone).trim();
  }
  return { time, timezone };
}

function localParts(atMs, timezone) {
  const parts = Object.fromEntries(formatterFor(timezone).formatToParts(atMs).map(v => [v.type, v.value]));
  return [Number(parts.year), Number(parts.month), Number(parts.day), Number(parts.hour) % 24, Number(parts.minute)];
}

const wall = parts => Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4]);

function utcMsForLocalWall(year, month, day, hour, minute, timezone) {
  const midnight = Date.UTC(year, month - 1, day);
  const local = Date.UTC(year, month - 1, day, hour, minute);
  const offsets = new Set();
  for (const delta of [-36, -12, 0, 12, 36]) {
    const at = midnight + delta * 3600_000;
    offsets.add(wall(localParts(at, timezone)) - at);
  }
  const candidates = [...offsets]
    .map(offset => local - offset)
    .filter(at => wall(localParts(at, timezone)) === local);
  if (candidates.length) return Math.min(...candidates);
  // Spring-forward DST gap: resolve to the earliest valid UTC minute at or after the skipped wall-clock time.
  const sorted = [...offsets].sort((a, b) => a - b);
  const start = Math.floor((local - sorted[sorted.length - 1] - 3600_000) / 60_000) * 60_000;
  const end = local - sorted[0] + 3600_000;
  for (let at = start; at <= end; at += 60_000) {
    if (wall(localParts(at, timezone)) >= local) return at;
  }
  return local - sorted[0];
}

function parseTimeParts(time) {
  const match = STORAGE_SCAN_TIME_PATTERN.exec(time);
  return match ? [Number(match[1]), Number(match[2])] : [4, 0];
}

function surroundingSlots(nowMs, schedule) {
  const normalized = normalizeStorageScanSchedule(schedule);
  const [hour, minute] = parseTimeParts(normalized.time);
  const [year, month, day] = localParts(nowMs, normalized.timezone);
  const baseDay = Date.UTC(year, month - 1, day);
  const slots = [];
  for (const dayOffset of [-1, 0, 1, 2]) {
    const date = new Date(baseDay + dayOffset * 86400_000);
    slots.push(utcMsForLocalWall(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute, normalized.timezone));
  }
  slots.sort((a, b) => a - b);
  return slots;
}

export function latestScheduledSlotMs(nowMs, schedule) {
  const slots = surroundingSlots(nowMs, schedule);
  let latest = slots[0];
  for (const slot of slots) if (slot <= nowMs) latest = slot;
  return latest;
}

export function nextScheduledSlotMs(nowMs, schedule) {
  const slots = surroundingSlots(nowMs, schedule);
  for (const slot of slots) if (slot > nowMs) return slot;
  return slots[slots.length - 1];
}

export function isDailyScanDue(lastRunAtMs, nowMs, schedule, { windowMs = DEFAULT_STORAGE_SCAN_WINDOW_MS, allowInitial = true } = {}) {
  const hasPrior = typeof lastRunAtMs === 'number' && Number.isFinite(lastRunAtMs) && lastRunAtMs > 0;
  if (!hasPrior) return Boolean(allowInitial);
  const slotMs = latestScheduledSlotMs(nowMs, schedule);
  if (lastRunAtMs >= slotMs) return false;
  return nowMs - slotMs >= 0 && nowMs - slotMs < windowMs;
}
