/**
 * Model Context Protocol (MCP) server wrapper.
 *
 * Exposes the exact same allow-listed read-only catalog as the programmatic
 * API. Auth can be static (standalone API key / OAuth token) or a per-call
 * resolver for hosted multi-tenant deployments.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type {
  AuthProvider,
  ConnectorCaller,
  ConnectorExecutionSpan,
} from '../types.js';
import { asConnectorError } from '../errors.js';
import {
  ALL_RAZORPAY_TOOL_SPECS,
} from '../providers/razorpay/catalog.js';
import { executeRazorpayTool } from '../providers/razorpay/executor.js';

export interface CreateMcpServerOptions {
  /**
   * Static credentials, or an async resolver invoked once per `tools/call`.
   * A resolver lets a hosted server map the authenticated MCP client to a
   * tenant's decrypted OAuth token without rebuilding the server.
   */
  auth: AuthProvider | (() => AuthProvider | Promise<AuthProvider>);
  caller?: ConnectorCaller;
  includeUnmaskedPii?: boolean;
  onExecutionEvent?: (
    span: ConnectorExecutionSpan,
  ) => void | Promise<void>;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  name?: string;
  version?: string;
  instructions?: string;
}

const SERVER_NAME = '@schema-weaver/rdc';
const SERVER_VERSION = '0.1.0';

const DEFAULT_INSTRUCTIONS = [
  'SW RDC: read-only revenue data connector (Razorpay provider v1). Every tool performs a single GET request (or a',
  'bounded sequence of GETs for pagination/rollups); no write or mutation tools',
  'exist. Amounts are integer minor units (paise for INR) and include `_major`',
  'display companions. Customer emails and contacts are masked by default.',
  'Prefer `summarize_razorpay_resource` for questions that need totals, counts,',
  'grouping, or trends instead of pulling many raw rows into context.',
].join(' ');

export function createMcpServer(options: CreateMcpServerOptions): McpServer {
  const server = new McpServer(
    {
      name: options.name ?? SERVER_NAME,
      version: options.version ?? SERVER_VERSION,
    },
    { instructions: options.instructions ?? DEFAULT_INSTRUCTIONS },
  );

  for (const spec of ALL_RAZORPAY_TOOL_SPECS) {
    const inputSchema = spec.schema.strict();

    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema,
        annotations: {
          title: spec.title,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args) => {
        try {
          const auth =
            typeof options.auth === 'function'
              ? await options.auth()
              : options.auth;

          const result = await executeRazorpayTool({
            toolName: spec.name,
            args: args as Record<string, unknown>,
            auth,
            caller: options.caller ?? 'external_mcp',
            includeUnmaskedPii: options.includeUnmaskedPii,
            onExecutionEvent: options.onExecutionEvent,
            fetchImpl: options.fetchImpl,
            baseUrl: options.baseUrl,
            timeoutMs: options.timeoutMs,
            maxAttempts: options.maxAttempts,
            retryBaseDelayMs: options.retryBaseDelayMs,
            maxRetryDelayMs: options.maxRetryDelayMs,
            sleep: options.sleep,
            random: options.random,
          });

          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(result, null, 2),
              },
            ],
          };
        } catch (error) {
          const connectorError = asConnectorError(error);
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(connectorError.toJSON(), null, 2),
              },
            ],
            isError: true,
          };
        }
      },
    );
  }

  return server;
}

/** Connect a freshly built MCP server to the process's stdio transport. */
export async function runMcpStdioServer(
  options: CreateMcpServerOptions,
): Promise<void> {
  const server = createMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
