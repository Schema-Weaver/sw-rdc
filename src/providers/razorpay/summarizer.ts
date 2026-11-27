/**
 * Zero-retention streaming rollups for Razorpay resources.
 *
 * Pages are consumed sequentially and each page array is released before the
 * next one is requested. Only a `Map` of group accumulators survives, so raw
 * transactions, customers, and card data are never cached or returned.
 */

import { ConnectorError } from '../../errors.js';
import type { AppliedPeriod, AppliedWindow } from '../../types.js';
import {
  formatTimeBucket,
  resolveTimeRange,
  type TimeBucket,
} from '../../core/dates.js';
import { toMajorUnits } from '../../core/money.js';
import { maskContact, maskEmail, redactSensitiveText } from '../../core/redact.js';
import {
  createPaginationController,
  iteratePages,
  iterateReconPages,
  type PageRequest,
  type PageResult,
  type PaginationController,
  type ReconPageRequest,
} from './paginator.js';

export const SUMMARY_RESOURCES = [
  'payments',
  'orders',
  'refunds',
  'settlements',
  'settlement_recon',
  'subscriptions',
  'invoices',
  'disputes',
  'customers',
] as const;

export type SummarizeResource = (typeof SUMMARY_RESOURCES)[number];

export const SUMMARY_METRICS = [
  'count',
  'sum:amount',
  'avg:amount',
  'min:amount',
  'max:amount',
  'sum:fee',
  'sum:tax',
  'sum:credit',
  'sum:debit',
] as const;

export type SummaryMetric = (typeof SUMMARY_METRICS)[number];

export type FilterValue =
  | string
  | number
  | boolean
  | Array<string | number>;

export type SummaryMetrics = Record<string, number | null>;

export interface SummaryBucket {
  key: Record<string, unknown>;
  metrics: SummaryMetrics;
  records: number;
}

export interface SummarizeResult {
  resource: SummarizeResource;
  buckets: SummaryBucket[];
  totals: SummaryMetrics;
  scannedCount: number;
  matchedCount: number;
  truncated: boolean;
  pagesProcessed: number;
  maxPages: number;
  pageSize: number;
  appliedWindow: AppliedWindow | null;
  appliedPeriod: AppliedPeriod | null;
  groupBy: string[];
  timeBucket: TimeBucket | null;
  metrics: SummaryMetric[];
  currencyDefault: string;
  warnings: string[];
}

export interface SummarizeResourceOptions {
  resource: SummarizeResource;
  from?: string | number;
  to?: string | number;
  year?: number;
  month?: number;
  day?: number;
  where?: Record<string, FilterValue>;
  groupBy?: string[];
  timeBucket?: TimeBucket;
  metrics?: SummaryMetric[];
  maxPages?: number;
  pageSize?: number;
  /** Required for time-range resources; not used for `settlement_recon`. */
  fetchPage?: (
    request: PageRequest,
  ) => Promise<PageResult<Record<string, unknown>>>;
  fetchReconPage?: (
    request: ReconPageRequest,
  ) => Promise<PageResult<Record<string, unknown>>>;
  currencyDefault?: string;
  includeUnmaskedPii?: boolean;
  defaultDays?: number;
  now?: Date;
  controller?: PaginationController;
}

const DEFAULT_MAX_PAGES = 20;
const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_RECON_PAGE_SIZE = 1000;
const DEFAULT_METRICS: SummaryMetric[] = ['count', 'sum:amount'];
const DEFAULT_CURRENCY = 'INR';
const MAX_GROUP_BY = 3;

const TIMESTAMP_FIELDS = ['created_at', 'settled_at', 'paid_at', 'date'] as const;
const MONEY_METRIC_FIELDS = new Set([
  'amount',
  'fee',
  'tax',
  'credit',
  'debit',
]);

interface FieldAccumulator {
  sum: number;
  min: number;
  max: number;
  count: number;
}

interface BucketState {
  key: Record<string, unknown>;
  records: number;
  currency: string;
  fields: Map<string, FieldAccumulator>;
}

export async function summarizeResource(
  options: SummarizeResourceOptions,
): Promise<SummarizeResult> {
  const resource = options.resource;
  const isRecon = resource === 'settlement_recon';
  const metrics = normalizeMetrics(options.metrics);
  const groupBy = (options.groupBy ?? []).slice(0, MAX_GROUP_BY);
  const timeBucket = options.timeBucket ?? null;
  const currencyDefault = (options.currencyDefault ?? DEFAULT_CURRENCY).toUpperCase();
  const controller = options.controller ?? createPaginationController();
  const maxPages = clampPages(options.maxPages);
  const pageSize = clampPageSize(
    options.pageSize,
    isRecon ? DEFAULT_RECON_PAGE_SIZE : DEFAULT_PAGE_SIZE,
    isRecon,
  );

  const warnings: string[] = [];
  let appliedWindow: AppliedWindow | null = null;
  let appliedPeriod: AppliedPeriod | null = null;

  let windowFrom: number | undefined;
  let windowTo: number | undefined;

  if (isRecon) {
    if (
      !Number.isInteger(options.year) ||
      !Number.isInteger(options.month) ||
      (options.year as number) < 2000 ||
      (options.year as number) > 2100 ||
      (options.month as number) < 1 ||
      (options.month as number) > 12
    ) {
      throw new ConnectorError(
        'INVALID_ARGS',
        'settlement_recon requires year (2000-2100) and month (1-12).',
      );
    }
    appliedPeriod = {
      year: options.year,
      month: options.month,
      ...(options.day !== undefined ? { day: options.day } : {}),
    };
  } else {
    const range = resolveTimeRange({
      from: options.from,
      to: options.to,
      now: options.now,
      defaultDays: options.defaultDays ?? 30,
    });
    windowFrom = range.from;
    windowTo = range.to;
    appliedWindow =
      windowFrom !== undefined || windowTo !== undefined
        ? { from: windowFrom, to: windowTo }
        : null;
    if (options.from === undefined && options.to === undefined) {
      warnings.push(
        'No time range supplied; defaulted to the last 30 days.',
      );
    }
  }

  if (!isRecon && (!options.fetchPage || typeof options.fetchPage !== 'function')) {
    throw new ConnectorError(
      'INVALID_ARGS',
      'A fetchPage implementation is required for time-range resources.',
    );
  }
  if (isRecon && (!options.fetchReconPage || typeof options.fetchReconPage !== 'function')) {
    throw new ConnectorError(
      'INVALID_ARGS',
      'A fetchReconPage implementation is required for settlement_recon.',
    );
  }

  const buckets = new Map<string, BucketState>();
  const totals = createBucketState({}, currencyDefault);
  let scannedCount = 0;
  let matchedCount = 0;

  const consume = (items: Record<string, unknown>[]): void => {
    for (const item of items) {
      scannedCount += 1;
      if (!matchesWhere(item, options.where)) continue;
      matchedCount += 1;

      const key = buildBucketKey(
        item,
        groupBy,
        timeBucket,
        options.includeUnmaskedPii ?? false,
      );
      const serialized = stableKey(key);
      let bucket = buckets.get(serialized);
      if (!bucket) {
        bucket = createBucketState(key, itemCurrency(item, currencyDefault));
        buckets.set(serialized, bucket);
      }

      applyMetrics(bucket, item, metrics);
      applyMetrics(totals, item, metrics);
    }
  };

  if (isRecon) {
    for await (const page of iterateReconPages({
      fetchPage: options.fetchReconPage as (
        request: ReconPageRequest,
      ) => Promise<PageResult<Record<string, unknown>>>,
      year: options.year as number,
      month: options.month as number,
      day: options.day,
      pageSize,
      maxPages,
      controller,
    })) {
      consume(page.items);
    }
  } else {
    for await (const page of iteratePages({
      fetchPage: options.fetchPage as (
        request: PageRequest,
      ) => Promise<PageResult<Record<string, unknown>>>,
      pageSize,
      maxPages,
      from: windowFrom,
      to: windowTo,
      controller,
      getTimestamp: extractItemTimestamp,
      sortOrder: 'desc',
    })) {
      consume(page.items);
    }
  }

  if (controller.truncated) {
    warnings.push(
      `Reached maxPages=${maxPages}; summary is truncated. Increase maxPages or narrow the time range for a complete rollup.`,
    );
  }
  warnings.push(...controller.warnings);

  const outputBuckets: SummaryBucket[] = [];
  for (const state of buckets.values()) {
    outputBuckets.push(finalizeBucket(state, metrics));
  }

  return {
    resource,
    buckets: outputBuckets,
    totals: finalizeMetrics(totals, metrics),
    scannedCount,
    matchedCount,
    truncated: controller.truncated,
    pagesProcessed: controller.pages,
    maxPages,
    pageSize,
    appliedWindow,
    appliedPeriod,
    groupBy,
    timeBucket,
    metrics,
    currencyDefault,
    warnings,
  };
}

function normalizeMetrics(
  metrics: SummaryMetric[] | undefined,
): SummaryMetric[] {
  if (!metrics || metrics.length === 0) return [...DEFAULT_METRICS];
  return [...new Set(metrics)];
}

function clampPages(value: number | undefined): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULT_MAX_PAGES;
  return Math.min(50, Math.max(1, Math.trunc(numeric)));
}

function clampPageSize(
  value: number | undefined,
  fallback: number,
  recon: boolean,
): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  const max = recon ? 1000 : 100;
  return Math.min(max, Math.max(1, Math.trunc(numeric)));
}

function createBucketState(
  key: Record<string, unknown>,
  currency: string,
): BucketState {
  return {
    key,
    records: 0,
    currency,
    fields: new Map(),
  };
}

function applyMetrics(
  state: BucketState,
  item: Record<string, unknown>,
  metrics: SummaryMetric[],
): void {
  state.records += 1;

  // Several metrics can target the same field (sum/avg/min/max of `amount`).
  // Accumulate each field exactly once per record so `sum` is never inflated.
  const seenFields = new Set<string>();
  for (const metric of metrics) {
    const field = metricField(metric);
    if (!field || seenFields.has(field)) continue;
    seenFields.add(field);

    const value = numericValue(getPath(item, field));
    if (value === undefined) continue;

    let accumulator = state.fields.get(field);
    if (!accumulator) {
      accumulator = {
        sum: 0,
        min: Number.POSITIVE_INFINITY,
        max: Number.NEGATIVE_INFINITY,
        count: 0,
      };
      state.fields.set(field, accumulator);
    }
    accumulator.sum += value;
    accumulator.min = Math.min(accumulator.min, value);
    accumulator.max = Math.max(accumulator.max, value);
    accumulator.count += 1;
  }
}

function finalizeBucket(
  state: BucketState,
  metrics: SummaryMetric[],
): SummaryBucket {
  return {
    key: state.key,
    metrics: finalizeMetrics(state, metrics),
    records: state.records,
  };
}

function finalizeMetrics(
  state: BucketState,
  metrics: SummaryMetric[],
): SummaryMetrics {
  const output: SummaryMetrics = {};
  for (const metric of metrics) {
    if (metric === 'count') {
      output.count = state.records;
      continue;
    }

    const [operation, field] = metric.split(':') as [
      'sum' | 'avg' | 'min' | 'max',
      string,
    ];
    const accumulator = state.fields.get(field);
    if (!accumulator || accumulator.count === 0) {
      output[metric] = null;
    } else if (operation === 'sum') {
      output[metric] = accumulator.sum;
    } else if (operation === 'avg') {
      output[metric] = round(accumulator.sum / accumulator.count, 2);
    } else if (operation === 'min') {
      output[metric] = accumulator.min;
    } else {
      output[metric] = accumulator.max;
    }

    const value = output[metric];
    if (
      typeof value === 'number' &&
      MONEY_METRIC_FIELDS.has(field) &&
      Number.isFinite(value)
    ) {
      output[`${metric}_major`] = toMajorUnits(value, state.currency);
    }
  }
  return output;
}

function metricField(metric: SummaryMetric): string | null {
  if (metric === 'count') return null;
  const index = metric.indexOf(':');
  return index >= 0 ? metric.slice(index + 1) : null;
}

function buildBucketKey(
  item: Record<string, unknown>,
  groupBy: string[],
  timeBucket: TimeBucket | null,
  includeUnmaskedPii: boolean,
): Record<string, unknown> {
  const key: Record<string, unknown> = {};
  for (const field of groupBy) {
    key[field] = sanitizeGroupValue(
      field,
      getPath(item, field),
      includeUnmaskedPii,
    );
  }
  if (timeBucket) {
    const timestamp = extractItemTimestamp(item);
    key.time_bucket =
      timestamp === undefined
        ? 'unknown'
        : formatTimeBucket(timestamp, timeBucket);
  }
  return key;
}

function sanitizeGroupValue(
  field: string,
  value: unknown,
  includeUnmaskedPii: boolean,
): unknown {
  if (value === undefined || value === null) return null;

  const lower = field.toLowerCase();
  if (!includeUnmaskedPii && /(^|_)email$/.test(lower)) {
    return maskEmail(value);
  }
  if (!includeUnmaskedPii && /(^|_)(contact|phone|mobile)$/.test(lower)) {
    return maskContact(value);
  }

  if (typeof value === 'string') {
    const redacted = includeUnmaskedPii
      ? value
      : redactSensitiveText(value);
    return redacted.length > 200 ? `${redacted.slice(0, 200)}…` : redacted;
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  try {
    const serialized = JSON.stringify(value);
    return serialized.length > 200
      ? `${serialized.slice(0, 200)}…`
      : serialized;
  } catch {
    return String(value);
  }
}

function matchesWhere(
  item: Record<string, unknown>,
  where: Record<string, FilterValue> | undefined,
): boolean {
  if (!where) return true;
  for (const [field, expected] of Object.entries(where)) {
    const actual = getPath(item, field);
    if (Array.isArray(expected)) {
      if (!expected.some((candidate) => valuesEqual(actual, candidate))) {
        return false;
      }
    } else if (!valuesEqual(actual, expected)) {
      return false;
    }
  }
  return true;
}

function valuesEqual(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (actual === null || actual === undefined) return false;
  if (typeof actual === 'object' || typeof expected === 'object') {
    try {
      return JSON.stringify(actual) === JSON.stringify(expected);
    } catch {
      return false;
    }
  }
  return String(actual) === String(expected);
}

function getPath(value: unknown, path: string): unknown {
  if (!path.includes('.')) {
    return isRecord(value) ? value[path] : undefined;
  }
  let current: unknown = value;
  for (const segment of path.split('.')) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

export function extractItemTimestamp(
  item: Record<string, unknown>,
): number | undefined {
  for (const field of TIMESTAMP_FIELDS) {
    const value = item[field];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) {
      return Number(value);
    }
  }
  return undefined;
}

function numericValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : undefined;
  }
  return undefined;
}

function itemCurrency(
  item: Record<string, unknown>,
  fallback: string,
): string {
  return typeof item.currency === 'string' && item.currency.length > 0
    ? item.currency.toUpperCase()
    : fallback;
}

function stableKey(key: Record<string, unknown>): string {
  try {
    return JSON.stringify(key);
  } catch {
    return String(key);
  }
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
