/**
 * Razorpay HTTP client.
 *
 * Hard rules:
 * - GET only. There is deliberately no `post`, `put`, `patch`, or `delete`.
 * - Paths are relative to the configured Razorpay API base and cannot contain
 *   a scheme, host, `..`, or other path traversal characters (SSRF guard).
 * - Credentials are attached per request and never logged.
 * - 401 OAuth failures trigger at most one `onTokenExpired` refresh.
 * - 429 responses retry with exponential backoff + jitter and respect
 *   `Retry-After`; final exhaustion is `RATE_LIMITED` / `retryable: true`.
 */

import { ConnectorError } from '../../errors.js';
import type { AuthProvider } from '../../types.js';
import { redactSensitiveText, sanitizeEndpoint } from '../../core/redact.js';

export interface RazorpayClientOptions {
  auth: AuthProvider;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  userAgent?: string;
}

export interface RazorpayGetOptions {
  signal?: AbortSignal;
}

interface RequestResult {
  response: Response;
  endpoint: string;
}

const DEFAULT_BASE_URL = 'https://api.razorpay.com/v1';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_MAX_RETRY_MS = 8_000;

export class RazorpayClient {
  private readonly auth: AuthProvider;
  private readonly baseUrl: string;
  private readonly baseOrigin: string;
  private readonly basePathPrefix: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly userAgent: string;

  private accessToken?: string;
  private apiCalls = 0;
  private endpoints: string[] = [];

  constructor(options: RazorpayClientOptions) {
    this.auth = options.auth;
    validateAuth(options.auth);

    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    let parsedBase: URL;
    try {
      parsedBase = new URL(this.baseUrl);
    } catch {
      throw new ConnectorError(
        'INVALID_ARGS',
        `Invalid Razorpay base URL: ${this.baseUrl}`,
      );
    }
    if (parsedBase.protocol !== 'https:' && parsedBase.protocol !== 'http:') {
      throw new ConnectorError(
        'INVALID_ARGS',
        'Razorpay base URL must use http or https.',
      );
    }
    this.baseOrigin = parsedBase.origin;
    this.basePathPrefix = `${parsedBase.pathname.replace(/\/+$/, '')}/`;

    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new ConnectorError(
        'UNSUPPORTED',
        'No fetch implementation is available. Pass fetchImpl or use Node 18+.',
      );
    }

    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.retryBaseDelayMs = Math.max(
      0,
      options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS,
    );
    this.maxRetryDelayMs = Math.max(
      this.retryBaseDelayMs,
      options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_MS,
    );
    this.sleep =
      options.sleep ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.random = options.random ?? Math.random;
    this.userAgent =
      options.userAgent ??
      '@schema-weaver/rdc/0.1.0 (read-only)';
  }

  getApiCallCount(): number {
    return this.apiCalls;
  }

  getEndpoints(): string[] {
    return [...this.endpoints];
  }

  async get<T>(
    path: string,
    params: Record<string, unknown> = {},
    options: RazorpayGetOptions = {},
  ): Promise<T> {
    const url = this.buildUrl(path, params);
    const endpoint = sanitizeEndpoint(`GET ${url.pathname}${url.search}`);

    let attempt = 0;
    let authRetried = false;

    while (true) {
      attempt += 1;

      const result = await this.requestOnce(url, endpoint, options);
      this.apiCalls += 1;
      this.endpoints.push(result.endpoint);
      if (this.endpoints.length > 50) this.endpoints.shift();

      const response = result.response;

      if (
        response.status === 401 &&
        this.auth.type === 'oauth' &&
        this.auth.onTokenExpired &&
        !authRetried
      ) {
        authRetried = true;
        let refreshed: string;
        try {
          refreshed = await this.auth.onTokenExpired();
        } catch (error) {
          throw new ConnectorError(
            'AUTH_EXPIRED',
            'Razorpay access token expired and refresh failed. Please reconnect the gateway.',
            { cause: error },
          );
        }
        if (!refreshed) {
          throw new ConnectorError(
            'AUTH_EXPIRED',
            'Razorpay access token expired and no refreshed token was returned. Please reconnect the gateway.',
          );
        }
        this.accessToken = refreshed;
        continue;
      }

      if (response.status === 429 && attempt < this.maxAttempts) {
        const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
        await this.sleep(retryAfterMs ?? this.backoff(attempt));
        continue;
      }

      if (response.status >= 500 && attempt < this.maxAttempts) {
        await this.sleep(this.backoff(attempt));
        continue;
      }

      if (!response.ok) {
        throw await mapResponseError(response);
      }

      return parseJsonResponse<T>(response);
    }
  }

  private async requestOnce(
    url: URL,
    endpoint: string,
    options: RazorpayGetOptions,
  ): Promise<RequestResult> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    const onAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: this.authorizationHeader(),
          'User-Agent': this.userAgent,
        },
        signal: controller.signal,
      });
      return { response, endpoint };
    } catch (error) {
      if (options.signal?.aborted) {
        throw new ConnectorError('ABORTED', 'Razorpay request was aborted.', {
          cause: error,
        });
      }
      if (timedOut) {
        throw new ConnectorError(
          'NETWORK_ERROR',
          `Razorpay request timed out after ${this.timeoutMs}ms.`,
          { retryable: true, cause: error },
        );
      }
      throw new ConnectorError(
        'NETWORK_ERROR',
        `Razorpay request failed: ${error instanceof Error ? error.message : String(error)}`,
        { retryable: true, cause: error },
      );
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  private buildUrl(
    path: string,
    params: Record<string, unknown>,
  ): URL {
    if (
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.includes('..') ||
      /[^A-Za-z0-9_\-./]/.test(path)
    ) {
      throw new ConnectorError(
        'INVALID_ARGS',
        'Razorpay request path must be a simple relative API path.',
        { details: { path } },
      );
    }

    const url = new URL(`${this.baseUrl}${path}`);
    if (
      url.origin !== this.baseOrigin ||
      !url.pathname.startsWith(this.basePathPrefix)
    ) {
      throw new ConnectorError(
        'INVALID_ARGS',
        'Razorpay request path escaped the configured API base.',
        { details: { path } },
      );
    }

    for (const [key, value] of Object.entries(params)) {
      appendQueryParam(url.searchParams, key, value);
    }

    return url;
  }

  private authorizationHeader(): string {
    if (this.auth.type === 'oauth') {
      return `Bearer ${this.accessToken ?? this.auth.accessToken}`;
    }
    const encoded = Buffer.from(
      `${this.auth.keyId}:${this.auth.keySecret}`,
      'utf8',
    ).toString('base64');
    return `Basic ${encoded}`;
  }

  private backoff(attempt: number): number {
    const exponential = this.retryBaseDelayMs * 2 ** (attempt - 1);
    const jitter = this.random() * 250;
    return Math.min(this.maxRetryDelayMs, exponential + jitter);
  }
}

function validateAuth(auth: AuthProvider): void {
  if (!auth || typeof auth !== 'object') {
    throw new ConnectorError('INVALID_ARGS', 'An auth provider is required.');
  }
  if (auth.type === 'oauth') {
    if (!auth.accessToken || typeof auth.accessToken !== 'string') {
      throw new ConnectorError(
        'INVALID_ARGS',
        'OAuth auth requires a non-empty accessToken.',
      );
    }
    return;
  }
  if (auth.type === 'api_key') {
    if (
      !auth.keyId ||
      typeof auth.keyId !== 'string' ||
      !auth.keySecret ||
      typeof auth.keySecret !== 'string'
    ) {
      throw new ConnectorError(
        'INVALID_ARGS',
        'API-key auth requires keyId and keySecret.',
      );
    }
    return;
  }
  throw new ConnectorError('INVALID_ARGS', 'Unsupported auth provider type.');
}

function appendQueryParam(
  searchParams: URLSearchParams,
  key: string,
  value: unknown,
): void {
  if (value === undefined || value === null || value === '') return;

  if (Array.isArray(value)) {
    for (const entry of value) {
      if (entry === undefined || entry === null || entry === '') continue;
      searchParams.append(key, serializeQueryValue(entry));
    }
    return;
  }

  searchParams.append(key, serializeQueryValue(value));
}

function serializeQueryValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new ConnectorError(
        'INVALID_ARGS',
        `Invalid numeric query value: ${value}`,
      );
    }
    return String(value);
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function parseRetryAfter(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) {
    return Math.max(0, date - Date.now());
  }
  return null;
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ConnectorError(
      'UPSTREAM_ERROR',
      'Razorpay returned a non-JSON response.',
      { statusCode: response.status },
    );
  }
}

async function mapResponseError(response: Response): Promise<ConnectorError> {
  const text = await safeText(response);
  let payload: Record<string, unknown> = {};
  if (text) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (isPlainObject(parsed)) payload = parsed;
    } catch {
      // Keep a short, redacted snippet below.
    }
  }

  const razorpayError = isPlainObject(payload.error) ? payload.error : {};
  const rawDescription =
    stringValue(razorpayError.description) ??
    stringValue(razorpayError.reason) ??
    stringValue(payload.message) ??
    (text ? text.slice(0, 300) : response.statusText) ??
    'Razorpay request failed';
  // Upstream bodies are untrusted: secrets echoed by a gateway must never
  // reach an error message, log, or model context.
  const description = redactSensitiveText(rawDescription).slice(0, 300);

  const details = {
    ...(stringValue(razorpayError.code)
      ? { razorpayCode: stringValue(razorpayError.code) }
      : {}),
    ...(stringValue(razorpayError.source)
      ? { source: stringValue(razorpayError.source) }
      : {}),
    ...(stringValue(razorpayError.step)
      ? { step: stringValue(razorpayError.step) }
      : {}),
    ...(stringValue(razorpayError.field)
      ? { field: stringValue(razorpayError.field) }
      : {}),
  };

  if (response.status === 401) {
    return new ConnectorError(
      'AUTH_EXPIRED',
      'Razorpay authentication failed. Please reconnect the gateway.',
      { statusCode: response.status, details },
    );
  }
  if (response.status === 403) {
    return new ConnectorError(
      'PERMISSION',
      `Razorpay permission denied: ${description}`,
      { statusCode: response.status, details },
    );
  }
  if (response.status === 404) {
    return new ConnectorError(
      'NOT_FOUND',
      `Razorpay resource not found: ${description}`,
      { statusCode: response.status, details },
    );
  }
  if (response.status === 429) {
    return new ConnectorError(
      'RATE_LIMITED',
      'Razorpay rate limit exhausted after retries. Retry later.',
      { statusCode: response.status, retryable: true, details },
    );
  }
  if (response.status >= 500) {
    return new ConnectorError(
      'UPSTREAM_ERROR',
      `Razorpay upstream error: ${description}`,
      { statusCode: response.status, retryable: true, details },
    );
  }
  return new ConnectorError(
    'UPSTREAM_ERROR',
    `Razorpay request failed (${response.status}): ${description}`,
    { statusCode: response.status, retryable: false, details },
  );
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
