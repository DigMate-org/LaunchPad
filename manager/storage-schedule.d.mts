export interface StorageScanSchedule {
  time: string;
  timezone: string;
}

export const DEFAULT_STORAGE_SCAN_TIME: string;
export const DEFAULT_STORAGE_SCAN_TIMEZONE: string;
export const DEFAULT_STORAGE_SCAN_WINDOW_MS: number;
export const STORAGE_SCAN_TIME_PATTERN: RegExp;

export function validStorageScanTime(value: unknown): boolean;
export function validStorageScanTimezone(value: unknown): boolean;
export function defaultStorageScanSchedule(env?: Record<string, string | undefined>): StorageScanSchedule;
export function normalizeStorageScanSchedule(input: unknown, fallback?: Partial<StorageScanSchedule>): StorageScanSchedule;
export function parseStorageScanScheduleInput(input: unknown, fallback?: Partial<StorageScanSchedule>): StorageScanSchedule;
export function latestScheduledSlotMs(nowMs: number, schedule?: Partial<StorageScanSchedule>): number;
export function nextScheduledSlotMs(nowMs: number, schedule?: Partial<StorageScanSchedule>): number;
export function isDailyScanDue(
  lastRunAtMs: number,
  nowMs: number,
  schedule?: Partial<StorageScanSchedule>,
  options?: { windowMs?: number; allowInitial?: boolean },
): boolean;
