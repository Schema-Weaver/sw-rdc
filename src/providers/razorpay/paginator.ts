/**
 * Pagination and deep-`skip` mitigation.
 *
 * Razorpay rejects very large `skip` values on historical pulls. Rather than
 * failing — or worse, re-fetching split windows and double-counting records —
 * the paginator narrows the inclusive `[from, to]` window using the timestamp
 * of the last record it has already yielded, then continues at a small skip
 * inside that narrowed window.
 *
 * Example (newest-first results):
 *
 *   page N ends at 2026-10-18T12:00:00Z and skip would become 1000
 *   -> continue with `to = 2026-10-18T12:00:00Z` and
 *      `skip = <records already yielded at that exact second>`
 *
 * This preserves every record exactly once as long as the upstream endpoint
 * orders by its timestamp field (Razorpay does) and the ordering within a
 * single second is stable. If the window cannot be narrowed further (for
 * example a single second with >1000 records, or no `from`/`to` bounds), the
 * paginator raises a clear `UPSTREAM_ERROR` instead of looping.
 */

import { ConnectorError, isConnectorError } from '../../errors.js';
import { daysInMonth } from '../../core/dates.js';

export interface PageResult<T> {
  items: T[];
  rawCount: number;
}

export interface PaginationController {
  pages: number;
  truncated: boolean;
  warnings: string[];
}

export interface PageRequest {
  skip: number;
  count: number;
  from?: number;
  to?: number;
}

export interface IteratePagesOptions<T> {
  fetchPage: (request: PageRequest) => Promise<PageResult<T>>;
  pageSize: number;
  maxPages: number;
  from?: number;
  to?: number;
  controller?: PaginationController;
  /** Extract the upstream sort timestamp (Unix seconds) from a record. */
  getTimestamp?: (item: T) => number | undefined;
  /**
   * Upstream ordering. Razorpay list endpoints are newest-first (`desc`).
   * When omitted, the paginator infers it from the first page that contains
   * at least two distinct timestamps.
   */
  sortOrder?: 'asc' | 'desc';
}

export interface ReconPageRequest {
  skip: number;
  count: number;
  year: number;
  month: number;
  day: number;
}

export interface IterateReconPagesOptions<T> {
  fetchPage: (request: ReconPageRequest) => Promise<PageResult<T>>;
  year: number;
  month: number;
  day?: number;
  pageSize: number;
  maxPages: number;
  controller?: PaginationController;
}

const HARD_PAGE_CEILING = 50;
const STANDARD_COUNT_MAX = 100;
const RECON_COUNT_MAX = 1000;
const DEEP_SKIP_THRESHOLD = 1000;

export function createPaginationController(): PaginationController {
  return { pages: 0, truncated: false, warnings: [] };
}

export function clampCount(
  value: number | undefined,
  max: number,
  fallback: number,
): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(numeric)));
}

export function isSkipLimitError(error: unknown): boolean {
  if (!isConnectorError(error)) return false;
  if (error.statusCode !== 400) return false;
  const text = `${error.message} ${safeJson(error.details)}`.toLowerCase();
  if (!text.includes('skip')) return false;
  return (
    text.includes('limit') ||
    text.includes('max') ||
    text.includes('1000') ||
    text.includes('too large') ||
    text.includes('exceed')
  );
}

/**
 * Yield pages sequentially in upstream order. The consumer must process and
 * drop each page before requesting the next one; the paginator never retains
 * page arrays.
 */
export async function* iteratePages<T>(
  options: IteratePagesOptions<T>,
): AsyncGenerator<PageResult<T>> {
  const controller = options.controller ?? createPaginationController();
  const pageSize = clampCount(options.pageSize, STANDARD_COUNT_MAX, 100);
  const maxPages = Math.min(
    HARD_PAGE_CEILING,
    Math.max(1, Math.trunc(options.maxPages)),
  );

  let windowFrom = options.from;
  let windowTo = options.to;
  let skip = 0;
  let order: 'asc' | 'desc' | undefined = options.sortOrder;
  let boundaryTimestamp: number | undefined;
  let boundarySeen = 0;

  const getTimestamp = options.getTimestamp;

  while (true) {
    if (controller.pages >= maxPages) {
      controller.truncated = true;
      return;
    }

    let page: PageResult<T>;
    try {
      page = await options.fetchPage({
        skip,
        count: pageSize,
        from: windowFrom,
        to: windowTo,
      });
    } catch (error) {
      if (
        isSkipLimitError(error) &&
        canNarrow(order, boundaryTimestamp, windowFrom, windowTo, boundarySeen)
      ) {
        ({ windowFrom, windowTo, skip } = narrow(
          order as 'asc' | 'desc',
          boundaryTimestamp as number,
          windowFrom,
          windowTo,
          boundarySeen,
        ));
        boundaryTimestamp = undefined;
        boundarySeen = 0;
        controller.warnings.push(
          `Razorpay rejected deep skip; continued in a narrowed window ending at ${new Date(
            (order === 'desc' ? (windowTo as number) : (windowFrom as number)) *
              1000,
          ).toISOString()}.`,
        );
        continue;
      }
      throw error;
    }

    controller.pages += 1;
    yield page;

    const items = page.items;
    if (items.length === 0) return;

    if (getTimestamp) {
      const timestamps = items.map((item) => getTimestamp(item));
      if (!order) {
        const first = timestamps.find(
          (value): value is number => typeof value === 'number',
        );
        const last = [...timestamps]
          .reverse()
          .find((value): value is number => typeof value === 'number');
        if (first !== undefined && last !== undefined && first !== last) {
          order = first > last ? 'desc' : 'asc';
        }
      }

      const lastTimestamp = timestamps[timestamps.length - 1];
      if (typeof lastTimestamp === 'number') {
        let trailing = 0;
        for (let index = timestamps.length - 1; index >= 0; index -= 1) {
          if (timestamps[index] === lastTimestamp) trailing += 1;
          else break;
        }
        if (boundaryTimestamp === lastTimestamp) {
          boundarySeen += trailing;
        } else {
          boundaryTimestamp = lastTimestamp;
          boundarySeen = trailing;
        }
      }
    }

    if (items.length < pageSize) return;

    skip += pageSize;

    if (skip < DEEP_SKIP_THRESHOLD) continue;

    // Proactively narrow only when doing so strictly reduces the window.
    // Otherwise keep paginating; the upstream may still accept the skip, and
    // the error path above will handle a rejection.
    if (
      canNarrow(order, boundaryTimestamp, windowFrom, windowTo, boundarySeen)
    ) {
      ({ windowFrom, windowTo, skip } = narrow(
        order as 'asc' | 'desc',
        boundaryTimestamp as number,
        windowFrom,
        windowTo,
        boundarySeen,
      ));
      boundaryTimestamp = undefined;
      boundarySeen = 0;
      controller.warnings.push(
        `Narrowed pagination window to ${formatBoundary(
          order as 'asc' | 'desc',
          windowFrom,
          windowTo,
        )} after reaching the Razorpay deep-skip threshold.`,
      );
    }
  }
}

/**
 * Settlement recon reports are month/day based rather than Unix-window based.
 * When the caller omits `day`, iterate the month one day at a time so no single
 * day can silently hit the deep-skip ceiling.
 */
export async function* iterateReconPages<T>(
  options: IterateReconPagesOptions<T>,
): AsyncGenerator<PageResult<T>> {
  const controller = options.controller ?? createPaginationController();
  const pageSize = clampCount(options.pageSize, RECON_COUNT_MAX, 1000);
  const maxPages = Math.min(
    HARD_PAGE_CEILING,
    Math.max(1, Math.trunc(options.maxPages)),
  );

  const days = options.day
    ? [options.day]
    : Array.from(
        { length: daysInMonth(options.year, options.month) },
        (_, index) => index + 1,
      );

  for (const day of days) {
    let skip = 0;

    while (true) {
      if (controller.pages >= maxPages) {
        controller.truncated = true;
        return;
      }

      if (skip >= DEEP_SKIP_THRESHOLD) {
        throw new ConnectorError(
          'UPSTREAM_ERROR',
          `Settlement reconciliation for ${options.year}-${String(
            options.month,
          ).padStart(2, '0')}-${String(day).padStart(
            2,
            '0',
          )} exceeds the safe skip limit. Pass an explicit day or narrow the report.`,
          { statusCode: 400, retryable: false },
        );
      }

      const page = await options.fetchPage({
        skip,
        count: pageSize,
        year: options.year,
        month: options.month,
        day,
      });

      controller.pages += 1;
      yield page;

      if (page.items.length < pageSize) break;
      skip += pageSize;
    }
  }
}

function canNarrow(
  order: 'asc' | 'desc' | undefined,
  boundaryTimestamp: number | undefined,
  windowFrom: number | undefined,
  windowTo: number | undefined,
  boundarySeen: number,
): boolean {
  if (!order) return false;
  if (typeof boundaryTimestamp !== 'number') return false;
  if (typeof windowFrom !== 'number' || typeof windowTo !== 'number') {
    return false;
  }
  if (boundarySeen <= 0) return false;
  if (boundaryTimestamp < windowFrom || boundaryTimestamp > windowTo) {
    return false;
  }
  // Strictly reducing the window is the only way to reset skip safely.
  return order === 'desc'
    ? boundaryTimestamp < windowTo
    : boundaryTimestamp > windowFrom;
}

function narrow(
  order: 'asc' | 'desc',
  boundaryTimestamp: number,
  windowFrom: number | undefined,
  windowTo: number | undefined,
  boundarySeen: number,
): {
  windowFrom: number | undefined;
  windowTo: number | undefined;
  skip: number;
} {
  if (order === 'desc') {
    return {
      windowFrom,
      windowTo: boundaryTimestamp,
      skip: boundarySeen,
    };
  }
  return {
    windowFrom: boundaryTimestamp,
    windowTo,
    skip: boundarySeen,
  };
}

function formatBoundary(
  order: 'asc' | 'desc',
  from: number | undefined,
  to: number | undefined,
): string {
  const boundary = order === 'desc' ? to : from;
  if (typeof boundary !== 'number') return 'the remaining range';
  return new Date(boundary * 1000).toISOString();
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '';
  }
}
