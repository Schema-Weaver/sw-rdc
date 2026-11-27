/**
 * Public types for SW RDC (Schema Weaver Revenue Data Connector).
 *
 * The connector is deliberately provider-agnostic at the edge and Razorpay
 * specific in the v1 driver. Credentials are supplied per execution; the
 * package never reads environment variables or persists raw gateway data.
 */

export type PaymentProvider = 'razorpay';

/**
 * Authentication supplied by the caller for a single execution.
 *
 * - `oauth` is used by Schema Weaver's single-click Razorpay Partner OAuth
 *   flow. The adapter decrypts the access token and may provide
 *   `onTokenExpired` so a single 401 can be refreshed transparently.
 * - `api_key` is used by standalone CLI / npm MCP consumers.
 */
export type AuthProvider =
  | {
      type: 'oauth';
      accessToken: string;
      accountId?: string | null;
      /** Invoked at most once per request on HTTP 401 to obtain a fresh token. */
      onTokenExpired?: () => Promise<string>;
    }
  | {
      type: 'api_key';
      keyId: string;
      keySecret: string;
      accountId?: string | null;
    };

export type ConnectorCaller =
  | 'resona_ai'
  | 'dashboard_gen'
  | 'dashboard_refresh'
  | 'external_mcp'
  | 'cli'
  | (string & {});

export type ExecutionStatus = 'success' | 'error' | 'rate_limited';

/**
 * Sanitized audit span emitted after every tool execution.
 *
 * It intentionally contains no credentials, raw card data, email addresses,
 * phone numbers, or raw transaction rows.
 */
export interface ConnectorExecutionSpan {
  provider: PaymentProvider;
  accountId?: string | null;
  toolName: string;
  queryIntent: string;
  caller?: ConnectorCaller;
  status: ExecutionStatus;
  durationMs: number;
  apiCalls: number;
  scannedCount: number;
  recordCount: number;
  endpoints: string[];
  sanitizedParams: Record<string, unknown>;
  summaryText: string;
  errorMessage?: string;
}

export interface AppliedWindow {
  from?: number;
  to?: number;
}

export interface AppliedPeriod {
  year?: number;
  month?: number;
  day?: number;
}

export interface ConnectorResultMeta {
  apiCalls: number;
  scannedCount: number;
  matchedCount?: number;
  appliedWindow: AppliedWindow | null;
  appliedPeriod?: AppliedPeriod | null;
  warnings: string[];
  truncated?: boolean;
  pagesProcessed?: number;
  maxPages?: number;
  pageSize?: number;
  resource?: string;
  groupBy?: string[];
  timeBucket?: string | null;
  metrics?: string[];
  totals?: Record<string, number | null>;
}

export interface ConnectorResult<T = Record<string, unknown>> {
  ok: true;
  provider: PaymentProvider;
  tool: string;
  count: number;
  hasMore: boolean;
  nextSkip: number | null;
  currencyDefault: string;
  amountUnit: string;
  items: T[];
  meta: ConnectorResultMeta;
}

export type RazorpayToolCategory =
  | 'payments'
  | 'orders'
  | 'refunds'
  | 'settlements'
  | 'payment_links'
  | 'qr_codes'
  | 'customers'
  | 'subscriptions'
  | 'invoices'
  | 'disputes'
  | 'analytics';

export type RazorpayToolKind = 'single' | 'list' | 'aggregate';

export interface ToolMetadata {
  name: string;
  title: string;
  description: string;
  category: RazorpayToolCategory;
  kind: RazorpayToolKind;
  readOnly: true;
  inputSchema: Record<string, unknown>;
}

export interface ExecuteRazorpayToolOptions {
  toolName: string;
  args?: Record<string, unknown>;
  auth: AuthProvider;
  caller?: ConnectorCaller;
  /** Trusted server-only opt-out. Defaults to false. */
  includeUnmaskedPii?: boolean;
  onExecutionEvent?: (
    span: ConnectorExecutionSpan,
  ) => void | Promise<void>;
  /** Test / custom deployment hooks. */
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  now?: Date;
  queryIntent?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface RazorpayConnectorConfig
  extends Omit<ExecuteRazorpayToolOptions, 'toolName' | 'args'> {
  toolName?: never;
  args?: never;
}
