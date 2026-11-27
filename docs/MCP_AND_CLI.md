# MCP Server & CLI

Both surfaces are thin wrappers around `executeRazorpayTool()`. They share the same strict schemas, masking, retries, and audit spans.

## stdio MCP server

### CLI launch

```bash
sw-rdc serve --access-token "$RAZORPAY_ACCESS_TOKEN"
# or
sw-rdc serve --key-id "$RAZORPAY_KEY_ID" --key-secret "$RAZORPAY_KEY_SECRET"
```

`serve` is the default command, so `sw-rdc` with no arguments also starts the server. JSON-RPC messages use stdout; human-readable diagnostics go to stderr.

Example MCP client configuration:

```json
{
  "mcpServers": {
    "sw-rdc": {
      "command": "sw-rdc",
      "args": ["serve"],
      "env": {
        "RAZORPAY_KEY_ID": "rzp_test_xxx",
        "RAZORPAY_KEY_SECRET": "yyy"
      }
    }
  }
}
```

### Programmatic launch

```ts
import { createMcpServer, runMcpStdioServer } from '@schema-weaver/rdc/mcp';

// Static credentials
const server = createMcpServer({
  auth: { type: 'oauth', accessToken: token, accountId: connectionId },
  caller: 'external_mcp',
  onExecutionEvent: (span) => auditSink.write(span),
});

// Hosted multi-tenant: resolve credentials for each tools/call
await runMcpStdioServer({
  auth: async () => {
    const connection = await loadConnectionForCurrentClient();
    return {
      type: 'oauth',
      accessToken: await decrypt(connection.encryptedAccessToken),
      accountId: connection.id,
      onTokenExpired: async () => refreshAndPersist(connection.id),
    };
  },
});
```

`auth` may be an `AuthProvider` object or a zero-argument function returning one. The resolver is invoked once per `tools/call`, which keeps tenant boundaries intact without rebuilding the server.

### What clients see

- `tools/list` returns **33 tools**. Each has a descriptive title, the read-only catalog description, a strict JSON Schema, and annotations: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.
- `tools/call` returns a single JSON text content block containing the `ConnectorResult` envelope. Failures return a JSON `ConnectorError` with `isError: true`; malformed arguments are rejected by the SDK before the handler runs (JSON-RPC `-32602`).
- The server instructions tell models that amounts are integer minor units, PII is masked, and `summarize_razorpay_resource` should be preferred over pulling many raw rows into context.

## CLI commands

| Command | Purpose | Credentials needed |
| --- | --- | --- |
| `serve` | Start the stdio MCP server | Yes |
| `list-tools` | Print `{ "tools": [...] }` with JSON Schemas | No |
| `call <tool> [json-args]` | Execute one tool and print JSON | Yes |
| `help`, `--help`, `-h` | Print usage | No |
| `version`, `--version`, `-v` | Print version | No |

### Flags and environment

| Flag | Environment variable | Meaning |
| --- | --- | --- |
| `--access-token` | `RAZORPAY_ACCESS_TOKEN` | Partner OAuth access token (preferred) |
| `--key-id` | `RAZORPAY_KEY_ID` | Razorpay API key id for Basic auth |
| `--key-secret` | `RAZORPAY_KEY_SECRET` | Razorpay API key secret |
| `--base-url` | `RAZORPAY_BASE_URL` | Override the API base URL (region/custom proxy) |
| `--caller` | `SW_PAYMENT_CALLER` | Audit caller label, e.g. `cli` or `external_mcp` |
| `--include-unmasked-pii` | `SW_INCLUDE_UNMASKED_PII=1` | Trusted-host opt-out for email/contact masking |

OAuth credentials win when both OAuth and API-key credentials are present. Missing credentials produce a non-zero exit code and a message on stderr. Invalid JSON arguments, non-object JSON, and unknown tool names are rejected before any request is made.

### Examples

```bash
sw-rdc help

sw-rdc list-tools | jq '.tools | length'   # 33

sw-rdc call fetch_payment '{"payment_id":"pay_ABC123"}' \
  --access-token "$TOKEN"

sw-rdc call summarize_razorpay_resource \
  '{"resource":"orders","from":"last_30_days","group_by":["status"],"metrics":["count","sum:amount"]}' \
  --key-id "$KEY_ID" --key-secret "$KEY_SECRET"
```

The built CLI entry keeps the `#!/usr/bin/env node` shebang in both `dist/cli.cjs` and `dist/cli.mjs`. The published binary name is exactly `sw-rdc`.

## Testing protocol compatibility

`tests/mcp-server.test.ts` uses the SDK's `InMemoryTransport` to connect a real `Client` to `createMcpServer()` and verifies:

1. `tools/list` returns all 33 tools with schemas and read-only annotations.
2. `tools/call` on `fetch_payment` makes exactly one GET, enriches money, and masks PII.
3. `tools/call` on `summarize_razorpay_resource` returns grouped buckets and totals.
4. Invalid arguments surface a validation error.
5. A dynamic `auth` resolver is called once per invocation and its token reaches the `Authorization` header.
