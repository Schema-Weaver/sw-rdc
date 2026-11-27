/**
 * Razorpay uses Unix timestamps in **seconds** everywhere. These helpers
 * normalize ISO dates, ISO datetimes, relative presets, and numeric values
 * into integer Unix seconds, and provide inclusive window utilities for
 * pagination bisection.
 */

import { ConnectorError } from '../errors.js';

export interface TimeRange {
  from?: number;
  to?: number;
}

export type DateBoundary = 'start' | 'end' | 'exact';

export interface ParseUnixSecondsOptions {
  now?: Date;
  boundary?: DateBoundary;
}

export interface ResolveTimeRangeOptions {
  from?: string | number;
  to?: string | number;
  now?: Date;
  /** When set, missing bounds are filled with a trailing window of this size. */
  defaultDays?: number;
}

const RELATIVE_DAY_PRESETS: Record<string, number> = {
  last_7_days: 7,
  last_30_days: 30,
  last_90_days: 90,
};

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_LOCAL_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/;

export function nowUnixSeconds(now: Date = new Date()): number {
  return Math.floor(now.getTime() / 1000);
}

export function startOfUtcDay(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
}

export function endOfUtcDay(date: Date): Date {
  return new Date(startOfUtcDay(date).getTime() + 86_400_000 - 1);
}

export function startOfUtcMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

export function endOfUtcMonth(date: Date): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) - 1,
  );
}

/**
 * Parse a value into integer Unix seconds.
 *
 * Accepted inputs:
 * - `1792281600` (seconds) or `1792281600000` (milliseconds)
 * - `"1792281600"` or `"1792281600000"`
 * - `"2026-10-18"` (UTC day; `boundary: 'end'` makes it inclusive)
 * - `"2026-10-18T12:30:00Z"` / offset-aware ISO datetime
 * - `"last_7_days"`, `"last_30_days"`, `"last_90_days"`, `"this_month"`,
 *   `"last_month"`, `"today"`, `"yesterday"`
 */
export function parseUnixSeconds(
  value: string | number,
  options: ParseUnixSecondsOptions = {},
): number {
  const now = options.now ?? new Date();
  const boundary = options.boundary ?? 'exact';
  const nowSeconds = nowUnixSeconds(now);

  if (typeof value === 'number') {
    return normalizeNumericTimestamp(value);
  }

  const raw = value.trim();
  if (raw.length === 0) {
    throw invalidTimestamp(value);
  }

  const preset = raw.toLowerCase().replace(/[\s-]+/g, '_');
  if (preset in RELATIVE_DAY_PRESETS) {
    return nowSeconds - RELATIVE_DAY_PRESETS[preset] * 86_400;
  }

  switch (preset) {
    case 'today':
      return boundary === 'end'
        ? Math.floor(endOfUtcDay(now).getTime() / 1000)
        : Math.floor(startOfUtcDay(now).getTime() / 1000);
    case 'yesterday': {
      const yesterday = new Date(now.getTime() - 86_400_000);
      return boundary === 'start'
        ? Math.floor(startOfUtcDay(yesterday).getTime() / 1000)
        : Math.floor(endOfUtcDay(yesterday).getTime() / 1000);
    }
    case 'this_month':
      return boundary === 'end'
        ? nowSeconds
        : Math.floor(startOfUtcMonth(now).getTime() / 1000);
    case 'last_month': {
      const lastMonth = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15),
      );
      return boundary === 'start'
        ? Math.floor(startOfUtcMonth(lastMonth).getTime() / 1000)
        : Math.floor(endOfUtcMonth(lastMonth).getTime() / 1000);
    }
    default:
      break;
  }

  if (/^-?\d+$/.test(raw)) {
    return normalizeNumericTimestamp(Number(raw));
  }

  if (DATE_ONLY_RE.test(raw)) {
    const [year, month, day] = raw.split('-').map(Number);
    const start = Date.UTC(year, month - 1, day);
    const seconds = Math.floor(start / 1000);
    return boundary === 'end' ? seconds + 86_399 : seconds;
  }

  const normalized = ISO_LOCAL_DATETIME_RE.test(raw) ? `${raw}Z` : raw;
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    throw invalidTimestamp(value);
  }
  return Math.floor(parsed / 1000);
}

/**
 * Resolve an optional `from` / `to` pair into an inclusive Unix-second range.
 * Throws `INVALID_ARGS` when `from` is later than `to`.
 */
export function resolveTimeRange(
  options: ResolveTimeRangeOptions = {},
): TimeRange {
  const now = options.now ?? new Date();
  const nowSeconds = nowUnixSeconds(now);

  let from =
    options.from !== undefined
      ? parseUnixSeconds(options.from, { now, boundary: 'start' })
      : undefined;
  let to =
    options.to !== undefined
      ? parseUnixSeconds(options.to, { now, boundary: 'end' })
      : undefined;

  if (from === undefined && to === undefined) {
    if (options.defaultDays !== undefined) {
      to = nowSeconds;
      from = to - options.defaultDays * 86_400;
    }
  } else if (from === undefined && to !== undefined) {
    if (options.defaultDays !== undefined) {
      from = to - options.defaultDays * 86_400;
    }
  } else if (from !== undefined && to === undefined) {
    to = nowSeconds;
  }

  if (from !== undefined && to !== undefined && from > to) {
    throw new ConnectorError(
      'INVALID_ARGS',
      `Invalid time range: from (${from}) is later than to (${to}).`,
      { details: { from, to } },
    );
  }

  return { from, to };
}

/**
 * Split an inclusive Unix-second window into two inclusive halves.
 * Returns `[]` when the window cannot be split further.
 */
export function splitWindow(from: number, to: number): TimeRange[] {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    return [];
  }
  const mid = Math.floor((from + to) / 2);
  return [
    { from, to: mid },
    { from: mid + 1, to },
  ];
}

export function monthBounds(
  year: number,
  month: number,
): { from: number; to: number } {
  const from = Date.UTC(year, month - 1, 1);
  const to = Date.UTC(year, month, 1) - 1;
  return {
    from: Math.floor(from / 1000),
    to: Math.floor(to / 1000),
  };
}

export function dayBounds(
  year: number,
  month: number,
  day: number,
): { from: number; to: number } {
  const from = Date.UTC(year, month - 1, day);
  const to = from + 86_400_000 - 1;
  return {
    from: Math.floor(from / 1000),
    to: Math.floor(to / 1000),
  };
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export type TimeBucket = 'hour' | 'day' | 'week' | 'month';

/** Format a Unix-second timestamp into a stable UTC bucket label. */
export function formatTimeBucket(
  unixSeconds: number,
  bucket: TimeBucket,
): string {
  const date = new Date(unixSeconds * 1000);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const hour = String(date.getUTCHours()).padStart(2, '0');

  switch (bucket) {
    case 'hour':
      return `${year}-${month}-${day}T${hour}:00Z`;
    case 'day':
      return `${year}-${month}-${day}`;
    case 'week': {
      const monday = new Date(
        Date.UTC(year, date.getUTCMonth(), date.getUTCDate()),
      );
      const weekday = monday.getUTCDay();
      const offset = (weekday + 6) % 7;
      monday.setUTCDate(monday.getUTCDate() - offset);
      return monday.toISOString().slice(0, 10);
    }
    case 'month':
      return `${year}-${month}`;
    default:
      return `${year}-${month}-${day}`;
  }
}

function normalizeNumericTimestamp(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw invalidTimestamp(value);
  }
  // Razorpay expects seconds. Values above 1e11 are unambiguously milliseconds.
  const seconds = value > 1e11 ? Math.floor(value / 1000) : Math.floor(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw invalidTimestamp(value);
  }
  return seconds;
}

function invalidTimestamp(value: unknown): ConnectorError {
  return new ConnectorError(
    'INVALID_ARGS',
    `Invalid timestamp: ${String(value)}. Use Unix seconds, an ISO date/datetime, or a relative preset such as "last_30_days".`,
    { details: { value } },
  );
}
