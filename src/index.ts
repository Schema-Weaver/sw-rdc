/**
 * Public programmatic API for `@schema-weaver/rdc` (SW RDC).
 *
 * The package is intentionally free of Supabase, Express, `.env` files, and
 * any persistence layer. Credentials and audit callbacks are supplied per
 * execution so the same engine works in-process, as an MCP server, or as a
 * standalone CLI/npm package.
 */

import { executeRazorpayTool } from './providers/razorpay/executor.js';
import { listRazorpayTools } from './providers/razorpay/catalog.js';
import { createMcpServer } from './mcp/server.js';
import type { ConnectorResult, RazorpayConnectorConfig } from './types.js';

export * from './types.js';
export * from './errors.js';

export * from './core/redact.js';
export * from './core/money.js';
export * from './core/dates.js';
export * from './core/telemetry.js';

export * from './providers/razorpay/client.js';
export * from './providers/razorpay/catalog.js';
export * from './providers/razorpay/paginator.js';
export * from './providers/razorpay/summarizer.js';
export { executeRazorpayTool } from './providers/razorpay/executor.js';

export * from './mcp/server.js';
export {
  CLI_VERSION,
  USAGE,
  parseCliArgs,
  resolveAuthFromParsed,
  runCli,
  type CliCommand,
  type CliIo,
  type ParsedCliArgs,
} from './mcp/cli.js';

export interface RazorpayConnector {
  execute<T = Record<string, unknown>>(
    toolName: string,
    args?: Record<string, unknown>,
  ): Promise<ConnectorResult<T>>;
  listTools: typeof listRazorpayTools;
  createMcpServer: () => ReturnType<typeof createMcpServer>;
}

/**
 * Bind credentials/options once and get a reusable connector object. Auth is
 * still resolved per execution; this helper only avoids repeating the static
 * configuration across calls.
 */
export function createRazorpayConnector(
  config: RazorpayConnectorConfig,
): RazorpayConnector {
  return {
    execute: (toolName, args) =>
      executeRazorpayTool({ ...config, toolName, args }),
    listTools: listRazorpayTools,
    createMcpServer: () => createMcpServer(config),
  };
}
