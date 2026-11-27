/**
 * Audit span construction and safe emission.
 *
 * `onExecutionEvent` is always invoked from a guarded `finally` path. A broken
 * logger must never break a payment query, so both synchronous throws and
 * rejected promises are swallowed.
 */

import type {
  ConnectorCaller,
  ConnectorExecutionSpan,
  ExecutionStatus,
} from '../types.js';
import { redactSensitiveText, sanitizeEndpoint } from './redact.js';

export interface SpanBuilderOptions {
  toolName: string;
  queryIntent: string;
  accountId?: string | null;
  caller?: ConnectorCaller;
  onExecutionEvent?: (
    span: ConnectorExecutionSpan,
  ) => void | Promise<void>;
  now?: () => number;
}

export interface FinishSpanInput {
  status: ExecutionStatus;
  summaryText: string;
  sanitizedParams: Record<string, unknown>;
  errorMessage?: string;
}

export interface SpanBuilder {
  recordEndpoint(endpoint: string): void;
  setApiCalls(count: number): void;
  setScannedCount(count: number): void;
  setRecordCount(count: number): void;
  finish(input: FinishSpanInput): Promise<ConnectorExecutionSpan>;
}

export function createSpanBuilder(
  options: SpanBuilderOptions,
): SpanBuilder {
  const clock = options.now ?? (() => Date.now());
  const startedAt = clock();
  const endpoints = new Set<string>();
  let apiCalls = 0;
  let scannedCount = 0;
  let recordCount = 0;

  return {
    recordEndpoint(endpoint: string) {
      if (!endpoint) return;
      if (endpoints.size >= 50) return;
      endpoints.add(sanitizeEndpoint(endpoint));
    },
    setApiCalls(count: number) {
      apiCalls = Math.max(0, Math.trunc(count));
    },
    setScannedCount(count: number) {
      scannedCount = Math.max(0, Math.trunc(count));
    },
    setRecordCount(count: number) {
      recordCount = Math.max(0, Math.trunc(count));
    },
    async finish(input: FinishSpanInput) {
      const span: ConnectorExecutionSpan = {
        provider: 'razorpay',
        accountId: options.accountId ?? null,
        toolName: options.toolName,
        queryIntent: truncate(
          redactSensitiveText(options.queryIntent) || options.toolName,
          2_000,
        ),
        caller: options.caller,
        status: input.status,
        durationMs: Math.max(0, clock() - startedAt),
        apiCalls,
        scannedCount,
        recordCount,
        endpoints: [...endpoints],
        sanitizedParams: input.sanitizedParams,
        summaryText: truncate(
          redactSensitiveText(input.summaryText) || input.summaryText,
          5_000,
        ),
        ...(input.errorMessage
          ? {
              errorMessage: truncate(
                redactSensitiveText(input.errorMessage),
                1_000,
              ),
            }
          : {}),
      };

      await emitExecutionSpan(span, options.onExecutionEvent);
      return span;
    },
  };
}

export async function emitExecutionSpan(
  span: ConnectorExecutionSpan,
  onExecutionEvent?: (
    span: ConnectorExecutionSpan,
  ) => void | Promise<void>,
): Promise<void> {
  if (!onExecutionEvent) return;
  try {
    await onExecutionEvent(span);
  } catch {
    // Telemetry must never break the payment query. Intentionally swallow.
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}
