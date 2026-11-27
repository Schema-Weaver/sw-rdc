/**
 * Allow-listed read-only tool dispatcher.
 *
 * The executor is the only place that turns tool arguments into Razorpay API
 * paths. Raw URLs are never accepted. Every call — success, validation error,
 * auth failure, or rate limit — emits a sanitized audit span in `finally`.
 */

import { z } from 'zod';
import { ConnectorError, asConnectorError } from '../../errors.js';
import type {
  ConnectorResult,
  ExecuteRazorpayToolOptions,
  ExecutionStatus,
} from '../../types.js';
import { createSpanBuilder } from '../../core/telemetry.js';
import {
  MONEY_FIELDS,
  enrichMoneyRecord,
} from '../../core/money.js';
import {
  sanitizeCardRecord,
  sanitizeParams,
  sanitizeRecord,
} from '../../core/redact.js';
import { RazorpayClient } from './client.js';
import {
  assertKnownTool,
  extractCollection,
  getRazorpayToolMetadata,
  type RazorpayAggregateToolSpec,
  type RazorpayToolSpec,
  type RequestPlan,
  type SummarizeRazorpayResourceArgs,
} from './catalog.js';
import {
  createPaginationController,
  iteratePages,
  type PageRequest,
  type PageResult,
} from './paginator.js';
import {
  extractItemTimestamp,
  summarizeResource,
  type FilterValue,
  type SummarizeResource,
  type SummaryBucket,
  type SummaryMetric,
} from './summarizer.js';

const DEFAULT_CURRENCY = 'INR';
const AMOUNT_UNIT = 'minor (paise: divide by 100 for INR)';
const DEEP_SKIP_THRESHOLD = 1000;
const STANDARD_PAGE_SIZE = 100;

const SUMMARIZE_ENDPOINTS: Record<SummarizeResource, string> = {
  payments: '/payments',
  orders: '/orders',
  refunds: '/refunds',
  settlements: '/settlements',
  settlement_recon: '/settlements/recon/combined',
  subscriptions: '/subscriptions',
  invoices: '/invoices',
  disputes: '/disputes',
  customers: '/customers',
};

const SUMMARIZE_PUSHDOWN_ALLOWLIST: Record<
  SummarizeResource,
  ReadonlySet<string>
> = {
  payments: new Set(),
  orders: new Set(['authorized', 'receipt']),
  refunds: new Set(),
  settlements: new Set(),
  settlement_recon: new Set(),
  subscriptions: new Set(['plan_id']),
  invoices: new Set([
    'payment_id',
    'customer_id',
    'subscription_id',
    'type',
  ]),
  disputes: new Set(),
  customers: new Set(),
};

export async function executeRazorpayTool<
  T = Record<string, unknown>,
>(
  options: ExecuteRazorpayToolOptions,
): Promise<ConnectorResult<T>> {
  const metadata = getRazorpayToolMetadata(options.toolName);
  const sanitizedParams = sanitizeParams(options.args);
  const spanBuilder = createSpanBuilder({
    toolName: options.toolName,
    queryIntent:
      options.queryIntent ?? metadata?.title ?? options.toolName,
    accountId: options.auth?.accountId,
    caller: options.caller,
    onExecutionEvent: options.onExecutionEvent,
  });

  let status: ExecutionStatus = 'success';
  let summaryText = '';
  let errorMessage: string | undefined;
  let recordCount = 0;
  let scannedCount = 0;
  let client: RazorpayClient | undefined;

  try {
    if (!metadata) {
      assertKnownTool(options.toolName);
      throw new ConnectorError(
        'INVALID_ARGS',
        `Unknown Razorpay tool: ${options.toolName}.`,
      );
    }

    client = new RazorpayClient({
      auth: options.auth,
      baseUrl: options.baseUrl,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      maxAttempts: options.maxAttempts,
      retryBaseDelayMs: options.retryBaseDelayMs,
      maxRetryDelayMs: options.maxRetryDelayMs,
      sleep: options.sleep,
      random: options.random,
    });

    const args = parseToolArgs(metadata, options.args);

    if (metadata.kind === 'aggregate') {
      const result = await executeAggregate(
        metadata as RazorpayAggregateToolSpec,
        args as SummarizeRazorpayResourceArgs,
        client,
        options,
      );
      recordCount = result.count;
      scannedCount = Number(result.meta.scannedCount ?? 0);
      summaryText = aggregateSummary(result);
      return result as ConnectorResult<T>;
    }

    const result = await executeReadTool(
      metadata as RazorpayToolSpec,
      args,
      client,
      options,
    );
    recordCount = result.count;
    scannedCount = Number(result.meta.scannedCount ?? 0);
    summaryText = readSummary(result);
    return result as ConnectorResult<T>;
  } catch (error) {
    const connectorError = asConnectorError(error);
    status =
      connectorError.code === 'RATE_LIMITED' ? 'rate_limited' : 'error';
    errorMessage = connectorError.message;
    summaryText = `${metadata?.title ?? options.toolName} failed: ${connectorError.message}`;
    throw connectorError;
  } finally {
    if (client) {
      spanBuilder.setApiCalls(client.getApiCallCount());
      for (const endpoint of client.getEndpoints()) {
        spanBuilder.recordEndpoint(endpoint);
      }
    }
    spanBuilder.setScannedCount(scannedCount);
    spanBuilder.setRecordCount(recordCount);

    try {
      await spanBuilder.finish({
        status,
        summaryText,
        sanitizedParams,
        ...(errorMessage ? { errorMessage } : {}),
      });
    } catch {
      // Audit logging must never break a payment query.
    }
  }
}

async function executeReadTool(
  spec: RazorpayToolSpec,
  args: Record<string, any>,
  client: RazorpayClient,
  options: ExecuteRazorpayToolOptions,
): Promise<ConnectorResult<Record<string, unknown>>> {
  const now = options.now ?? new Date();
  const plan = spec.buildRequest(args, { now });
  const isList = spec.kind === 'list';
  const hasPagination = Object.prototype.hasOwnProperty.call(
    spec.schema.shape,
    'count',
  );

  if (isList) {
    const count = hasPagination ? Number(args.count) : undefined;
    const skip = hasPagination ? Number(args.skip) : 0;

    if (
      hasPagination &&
      skip >= DEEP_SKIP_THRESHOLD &&
      plan.appliedWindow?.from !== undefined &&
      plan.appliedWindow?.to !== undefined
    ) {
      return collectDeepListPage({
        spec,
        plan,
        client,
        options,
        count: count as number,
        skip,
      });
    }

    const params: Record<string, unknown> = { ...plan.params };
    if (count !== undefined) {
      params.count = count;
      params.skip = skip;
    }

    const response = await client.get(plan.path, params);
    const collection = extractCollection(response);
    let items = collection.items;
    const rawPageCount = items.length;

    if (plan.postFilter) {
      items = items.filter(plan.postFilter);
    }
    items = finalizeItems(items, spec, options);
    if (plan.fields && plan.fields.length > 0) {
      items = projectFields(items, plan.fields);
    }

    const hasMore =
      hasPagination && count !== undefined && rawPageCount >= count;
    const nextSkip =
      hasMore && count !== undefined ? skip + count : null;

    return buildReadResult({
      spec,
      plan,
      items,
      scannedCount: rawPageCount,
      hasMore,
      nextSkip,
      client,
      warnings: plan.warnings ?? [],
    });
  }

  const response = await client.get(plan.path, plan.params);
  const items = extractSingle(response);
  let finalized = finalizeItems(items, spec, options);
  if (plan.fields && plan.fields.length > 0) {
    finalized = projectFields(finalized, plan.fields);
  }

  return buildReadResult({
    spec,
    plan,
    items: finalized,
    scannedCount: items.length,
    hasMore: false,
    nextSkip: null,
    client,
    warnings: plan.warnings ?? [],
  });
}

interface DeepListOptions {
  spec: RazorpayToolSpec;
  plan: RequestPlan;
  client: RazorpayClient;
  options: ExecuteRazorpayToolOptions;
  count: number;
  skip: number;
}

async function collectDeepListPage(
  params: DeepListOptions,
): Promise<ConnectorResult<Record<string, unknown>>> {
  const { spec, plan, client, options, count, skip } = params;
  const from = plan.appliedWindow?.from as number;
  const to = plan.appliedWindow?.to as number;
  const targetEnd = skip + count;
  const maxPages = Math.min(
    50,
    Math.max(1, Math.ceil((targetEnd + 1) / STANDARD_PAGE_SIZE) + 5),
  );
  const controller = createPaginationController();

  const collected: Record<string, unknown>[] = [];
  let scanned = 0;
  let hasMore = false;

  for await (const page of iteratePages({
    fetchPage: async (request: PageRequest) => {
      const response = await client.get(plan.path, {
        ...plan.params,
        count: request.count,
        skip: request.skip,
        from: request.from,
        to: request.to,
      });
      return extractCollection(response);
    },
    pageSize: STANDARD_PAGE_SIZE,
    maxPages,
    from,
    to,
    controller,
    getTimestamp: extractItemTimestamp,
    sortOrder: 'desc',
  })) {
    for (const item of page.items) {
      if (scanned >= skip && collected.length < count) {
        collected.push(item);
      }
      scanned += 1;
      if (scanned > targetEnd) {
        hasMore = true;
        break;
      }
    }
    if (hasMore) break;
  }

  if (controller.truncated && collected.length < count) {
    throw new ConnectorError(
      'INVALID_ARGS',
      `Unable to reach skip=${skip} within the safe pagination budget. Narrow the from/to range or use summarize_razorpay_resource.`,
      { details: { skip, count, pagesProcessed: controller.pages } },
    );
  }

  let items = collected;
  if (plan.postFilter) {
    items = items.filter(plan.postFilter);
  }
  items = finalizeItems(items, spec, options);
  if (plan.fields && plan.fields.length > 0) {
    items = projectFields(items, plan.fields);
  }

  const warnings = [
    ...(plan.warnings ?? []),
    ...controller.warnings,
    `Deep skip=${skip} was served by scanning the time range from the start.`,
  ];

  return buildReadResult({
    spec,
    plan,
    items,
    scannedCount: scanned,
    hasMore,
    nextSkip: hasMore ? skip + count : null,
    client,
    warnings,
  });
}

interface BuildReadResultOptions {
  spec: RazorpayToolSpec;
  plan: RequestPlan;
  items: Record<string, unknown>[];
  scannedCount: number;
  hasMore: boolean;
  nextSkip: number | null;
  client: RazorpayClient;
  warnings: string[];
}

function buildReadResult(
  options: BuildReadResultOptions,
): ConnectorResult<Record<string, unknown>> {
  return {
    ok: true,
    provider: 'razorpay',
    tool: options.spec.name,
    count: options.items.length,
    hasMore: options.hasMore,
    nextSkip: options.nextSkip,
    currencyDefault: firstCurrency(options.items) ?? DEFAULT_CURRENCY,
    amountUnit: AMOUNT_UNIT,
    items: options.items,
    meta: {
      apiCalls: options.client.getApiCallCount(),
      scannedCount: options.scannedCount,
      appliedWindow: options.plan.appliedWindow ?? null,
      appliedPeriod: options.plan.appliedPeriod ?? null,
      warnings: options.warnings,
    },
  };
}

async function executeAggregate(
  spec: RazorpayAggregateToolSpec,
  args: SummarizeRazorpayResourceArgs,
  client: RazorpayClient,
  options: ExecuteRazorpayToolOptions,
): Promise<ConnectorResult<SummaryBucket>> {
  const resource = args.resource as SummarizeResource;
  const endpoint = SUMMARIZE_ENDPOINTS[resource];
  const pushdown = splitPushdown(resource, args.pushdownParams ?? {});
  const where: Record<string, FilterValue> = {
    ...pushdown.where,
    ...(args.where ?? {}),
  };

  const fetchPage = async (
    request: PageRequest,
  ): Promise<PageResult<Record<string, unknown>>> => {
    const response = await client.get(endpoint, {
      ...pushdown.params,
      count: request.count,
      skip: request.skip,
      ...(request.from !== undefined ? { from: request.from } : {}),
      ...(request.to !== undefined ? { to: request.to } : {}),
    });
    return extractCollection(response);
  };

  const fetchReconPage = async (request: {
    skip: number;
    count: number;
    year: number;
    month: number;
    day: number;
  }): Promise<PageResult<Record<string, unknown>>> => {
    const response = await client.get(endpoint, {
      ...pushdown.params,
      year: request.year,
      month: request.month,
      day: request.day,
      count: request.count,
      skip: request.skip,
    });
    return extractCollection(response);
  };

  const summary = await summarizeResource({
    resource,
    from: args.from,
    to: args.to,
    year: args.year,
    month: args.month,
    day: args.day,
    where,
    groupBy: args.group_by,
    timeBucket: args.time_bucket,
    metrics: args.metrics as SummaryMetric[] | undefined,
    maxPages: args.maxPages,
    pageSize: args.pageSize,
    fetchPage,
    fetchReconPage,
    includeUnmaskedPii: options.includeUnmaskedPii ?? false,
    now: options.now,
  });

  return {
    ok: true,
    provider: 'razorpay',
    tool: spec.name,
    count: summary.buckets.length,
    hasMore: false,
    nextSkip: null,
    currencyDefault: summary.currencyDefault,
    amountUnit: AMOUNT_UNIT,
    items: summary.buckets,
    meta: {
      apiCalls: client.getApiCallCount(),
      scannedCount: summary.scannedCount,
      matchedCount: summary.matchedCount,
      appliedWindow: summary.appliedWindow,
      appliedPeriod: summary.appliedPeriod,
      warnings: summary.warnings,
      truncated: summary.truncated,
      pagesProcessed: summary.pagesProcessed,
      maxPages: summary.maxPages,
      pageSize: summary.pageSize,
      resource: summary.resource,
      groupBy: summary.groupBy,
      timeBucket: summary.timeBucket,
      metrics: summary.metrics,
      totals: summary.totals,
    },
  };
}

function parseToolArgs(
  spec: RazorpayToolSpec | RazorpayAggregateToolSpec,
  args: Record<string, unknown> | undefined,
): Record<string, any> {
  const schema = spec.schema.strict();
  const result = schema.safeParse(args ?? {});
  if (!result.success) {
    throw new ConnectorError(
      'INVALID_ARGS',
      `Invalid arguments for ${spec.name}: ${formatZodError(result.error)}`,
      { details: result.error.issues },
    );
  }
  return result.data as Record<string, any>;
}

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

function finalizeItems(
  items: Record<string, unknown>[],
  spec: RazorpayToolSpec,
  options: ExecuteRazorpayToolOptions,
): Record<string, unknown>[] {
  const includeUnmaskedPii = options.includeUnmaskedPii ?? false;
  return items.map((item) => {
    if (spec.name === 'fetch_payment_card_details') {
      return enrichMoneyRecord(
        sanitizeCardRecord(item, { includeUnmaskedPii }),
        DEFAULT_CURRENCY,
      );
    }
    return enrichMoneyRecord(
      sanitizeRecord(item, { includeUnmaskedPii }),
      DEFAULT_CURRENCY,
    );
  });
}

function projectFields(
  items: Record<string, unknown>[],
  fields: string[],
): Record<string, unknown>[] {
  const keep = new Set(fields);
  const wantsMoneyCompanions = fields.some((field) => MONEY_FIELDS.has(field));
  return items.map((item) => {
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(item)) {
      if (key === 'id' || keep.has(key)) {
        output[key] = value;
      }
    }
    for (const field of fields) {
      const majorKey = `${field}_major`;
      if (majorKey in item && !(majorKey in output)) {
        output[majorKey] = item[majorKey];
      }
    }
    if (wantsMoneyCompanions && 'currency' in item) {
      output.currency = item.currency;
    }
    return output;
  });
}

function extractSingle(response: unknown): Record<string, unknown>[] {
  if (Array.isArray(response)) {
    return response.filter(isRecord);
  }
  if (isRecord(response)) {
    return [response];
  }
  return [];
}

function splitPushdown(
  resource: SummarizeResource,
  pushdown: Record<string, FilterValue>,
): {
  params: Record<string, unknown>;
  where: Record<string, FilterValue>;
} {
  const allowed = SUMMARIZE_PUSHDOWN_ALLOWLIST[resource];
  const params: Record<string, unknown> = {};
  const where: Record<string, FilterValue> = {};

  for (const [key, value] of Object.entries(pushdown)) {
    if (key === 'expand') {
      const values = Array.isArray(value) ? value : [value];
      params['expand[]'] = values.map((entry) => String(entry));
      continue;
    }
    if (allowed.has(key)) {
      params[key] = value;
      continue;
    }
    where[key] = value;
  }

  return { params, where };
}

function readSummary(
  result: ConnectorResult<Record<string, unknown>>,
): string {
  const more = result.hasMore ? ', more available' : '';
  return `${result.tool}: returned ${result.count} record(s) from ${result.meta.scannedCount} scanned${more}.`;
}

function aggregateSummary(
  result: ConnectorResult<SummaryBucket>,
): string {
  const meta = result.meta;
  const truncated = meta.truncated ? ' (truncated)' : '';
  return `${result.tool} (${meta.resource ?? 'resource'}): scanned ${
    meta.scannedCount
  }, matched ${meta.matchedCount ?? meta.scannedCount}, produced ${
    result.count
  } bucket(s)${truncated}.`;
}

function firstCurrency(
  items: Record<string, unknown>[],
): string | undefined {
  for (const item of items) {
    if (typeof item.currency === 'string' && item.currency.length > 0) {
      return item.currency.toUpperCase();
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
