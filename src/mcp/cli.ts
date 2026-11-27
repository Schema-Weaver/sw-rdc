/**
 * Standalone CLI / stdio MCP launcher.
 *
 * Usage:
 *   sw-rdc serve --key-id ... --key-secret ...
 *   sw-rdc serve --access-token ...
 *   sw-rdc list-tools
 *   sw-rdc call fetch_all_payments '{"count":5}'
 *
 * Environment fallbacks:
 *   RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET
 *   RAZORPAY_ACCESS_TOKEN
 *   RAZORPAY_BASE_URL
 *   SW_PAYMENT_CALLER
 *   SW_INCLUDE_UNMASKED_PII=1
 */

import type { AuthProvider, ConnectorCaller } from '../types.js';
import { asConnectorError } from '../errors.js';
import { listRazorpayTools } from '../providers/razorpay/catalog.js';
import { executeRazorpayTool } from '../providers/razorpay/executor.js';
import { runMcpStdioServer } from './server.js';

export const CLI_VERSION = '0.1.0';

export type CliCommand = 'serve' | 'list-tools' | 'call' | 'help' | 'version';

export interface ParsedCliArgs {
  command: CliCommand;
  toolName?: string;
  toolArgsJson?: string;
  keyId?: string;
  keySecret?: string;
  accessToken?: string;
  baseUrl?: string;
  caller?: string;
  includeUnmaskedPii: boolean;
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
}

export const USAGE = `SW RDC — Revenue Data Connector (read-only Razorpay MCP)

Usage:
  sw-rdc serve [options]           Start the stdio MCP server
  sw-rdc list-tools                Print the read-only tool catalog
  sw-rdc call <tool> [json-args]   Execute one tool and print JSON
  sw-rdc --help                    Show this help
  sw-rdc --version                 Show the version

Authentication (choose one):
  --access-token <token>        Razorpay Partner OAuth access token
  --key-id <id>                 Razorpay API key id (Basic auth)
  --key-secret <secret>         Razorpay API key secret (Basic auth)

Environment fallbacks:
  RAZORPAY_ACCESS_TOKEN
  RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET
  RAZORPAY_BASE_URL
  SW_PAYMENT_CALLER
  SW_INCLUDE_UNMASKED_PII=1

Examples:
  RAZORPAY_KEY_ID=rzp_test_xxx RAZORPAY_KEY_SECRET=yyy \\
    sw-rdc serve

  sw-rdc call fetch_all_payments '{"count":5,"status":"captured"}'

  sw-rdc call summarize_razorpay_resource \\
    '{"resource":"payments","group_by":["method"],"metrics":["count","sum:amount"]}'

Security:
  Every tool is read-only (GET only). Customer email/contact are masked unless
  SW_INCLUDE_UNMASKED_PII=1 is set on a trusted host.
`;

export function parseCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedCliArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;

    if (arg === '-h' || arg === '--help') {
      flags.set('help', true);
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      flags.set('version', true);
      continue;
    }
    if (arg === '--include-unmasked-pii') {
      flags.set('include-unmasked-pii', true);
      continue;
    }
    if (arg.startsWith('--')) {
      const withoutPrefix = arg.slice(2);
      const equals = withoutPrefix.indexOf('=');
      if (equals >= 0) {
        flags.set(
          withoutPrefix.slice(0, equals),
          withoutPrefix.slice(equals + 1),
        );
        continue;
      }
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags.set(withoutPrefix, next);
        index += 1;
      } else {
        flags.set(withoutPrefix, true);
      }
      continue;
    }

    positionals.push(arg);
  }

  const first = positionals[0];
  let command: CliCommand;
  let toolName: string | undefined;
  let toolArgsJson: string | undefined;

  if (flags.get('help')) {
    command = 'help';
  } else if (flags.get('version')) {
    command = 'version';
  } else if (first === undefined || first === 'serve') {
    command = 'serve';
  } else if (first === 'list-tools') {
    command = 'list-tools';
  } else if (first === 'call') {
    command = 'call';
    toolName = positionals[1];
    toolArgsJson = positionals[2];
  } else {
    command = 'help';
  }

  return {
    command,
    ...(toolName ? { toolName } : {}),
    ...(toolArgsJson ? { toolArgsJson } : {}),
    ...(stringFlag(flags, 'key-id') ?? env.RAZORPAY_KEY_ID
      ? { keyId: stringFlag(flags, 'key-id') ?? env.RAZORPAY_KEY_ID }
      : {}),
    ...(stringFlag(flags, 'key-secret') ?? env.RAZORPAY_KEY_SECRET
      ? {
          keySecret:
            stringFlag(flags, 'key-secret') ?? env.RAZORPAY_KEY_SECRET,
        }
      : {}),
    ...(stringFlag(flags, 'access-token') ?? env.RAZORPAY_ACCESS_TOKEN
      ? {
          accessToken:
            stringFlag(flags, 'access-token') ?? env.RAZORPAY_ACCESS_TOKEN,
        }
      : {}),
    ...(stringFlag(flags, 'base-url') ?? env.RAZORPAY_BASE_URL
      ? { baseUrl: stringFlag(flags, 'base-url') ?? env.RAZORPAY_BASE_URL }
      : {}),
    ...(stringFlag(flags, 'caller') ?? env.SW_PAYMENT_CALLER
      ? { caller: stringFlag(flags, 'caller') ?? env.SW_PAYMENT_CALLER }
      : {}),
    includeUnmaskedPii:
      flags.get('include-unmasked-pii') === true ||
      env.SW_INCLUDE_UNMASKED_PII === '1' ||
      env.SW_INCLUDE_UNMASKED_PII === 'true',
  };
}

export function resolveAuthFromParsed(
  parsed: ParsedCliArgs,
): AuthProvider | null {
  if (parsed.accessToken) {
    return { type: 'oauth', accessToken: parsed.accessToken };
  }
  if (parsed.keyId && parsed.keySecret) {
    return {
      type: 'api_key',
      keyId: parsed.keyId,
      keySecret: parsed.keySecret,
    };
  }
  return null;
}

export async function runCli(
  argv: string[],
  io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
  },
): Promise<number> {
  const parsed = parseCliArgs(argv, io.env);

  if (parsed.command === 'help') {
    io.stdout(USAGE);
    return 0;
  }
  if (parsed.command === 'version') {
    io.stdout(`${CLI_VERSION}\n`);
    return 0;
  }
  if (parsed.command === 'list-tools') {
    io.stdout(`${JSON.stringify({ tools: listRazorpayTools() }, null, 2)}\n`);
    return 0;
  }

  const auth = resolveAuthFromParsed(parsed);
  if (!auth) {
    io.stderr(
      'Missing Razorpay credentials. Provide --access-token, or --key-id and --key-secret (or set RAZORPAY_ACCESS_TOKEN / RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET).\n',
    );
    return 1;
  }

  if (parsed.command === 'call') {
    if (!parsed.toolName) {
      io.stderr('Missing tool name. Run with --help to see usage.\n');
      return 1;
    }

    let args: Record<string, unknown> = {};
    if (parsed.toolArgsJson) {
      try {
        const parsedJson = JSON.parse(parsed.toolArgsJson) as unknown;
        if (
          typeof parsedJson !== 'object' ||
          parsedJson === null ||
          Array.isArray(parsedJson)
        ) {
          io.stderr('Tool arguments must be a JSON object.\n');
          return 1;
        }
        args = parsedJson as Record<string, unknown>;
      } catch (error) {
        io.stderr(
          `Invalid JSON arguments: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
        return 1;
      }
    }

    try {
      const result = await executeRazorpayTool({
        toolName: parsed.toolName,
        args,
        auth,
        caller: (parsed.caller as ConnectorCaller | undefined) ?? 'cli',
        includeUnmaskedPii: parsed.includeUnmaskedPii,
        baseUrl: parsed.baseUrl,
      });
      io.stdout(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    } catch (error) {
      const connectorError = asConnectorError(error);
      io.stderr(`${JSON.stringify(connectorError.toJSON(), null, 2)}\n`);
      return 1;
    }
  }

  // serve
  await runMcpStdioServer({
    auth,
    caller: (parsed.caller as ConnectorCaller | undefined) ?? 'external_mcp',
    includeUnmaskedPii: parsed.includeUnmaskedPii,
    baseUrl: parsed.baseUrl,
  });
  return 0;
}

function stringFlag(
  flags: Map<string, string | boolean>,
  name: string,
): string | undefined {
  const value = flags.get(name);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
