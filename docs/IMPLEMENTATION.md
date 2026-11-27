# SW RDC Implementation Notes

This document records what was actually built in `sw-rdc/` (`@schema-weaver/rdc`), the design decisions behind it, and the verified state of the acceptance criteria in [ARCHITECTURE_AND_AGENT_SPEC.md](./ARCHITECTURE_AND_AGENT_SPEC.md).

## Status

| Check | Result |
| --- | --- |
| `npm run typecheck` | Pass |
| `npm test` | 9 files / 75 tests passing |
| `npm run build` | ESM + CJS + `.d.ts` emitted to `dist/` |
| Tool catalog | Exactly 33 strict, read-only tools |
| Write/mutating tools | None |
| Database / `.env` / Express imports in `src/` | None |
| Verified runtime | Node `v25.6.1`; package targets Node `>= 18` |

## Package layout

```
sw-rdc/
├── package.json          # @schema-weaver/rdc, exports, sw-rdc bin, scripts, runtime deps
├── tsconfig.json         # strict TypeScript, ESNext modules + Bundler resolution
├── tsup.config.ts        # index, mcp/server, cli entry points (ESM+CJS+DTS)
├── vitest.config.ts      # .js -> .ts resolution for NodeNext imports
├── LICENSE               # MIT
├── README.md
├── docs/                 # handoff specs + implementation/MCP/reference docs
├── src/
│   ├── index.ts                       # public programmatic API
│   ├── types.ts                       # AuthProvider, result envelope, span, config
│   ├── errors.ts                      # ConnectorError + stable codes
│   ├── core/
│   │   ├── dates.ts                   # Unix seconds, presets, windows, UTC buckets
│   │   ├── money.ts                   # minor units, *_major companions, currency exponents
│   │   ├── redact.ts                  # PII/token scrubbing, card/bank safe fields
│   │   └── telemetry.ts               # span builder + failure-proof emitter
│   ├── providers/razorpay/
│   │   ├── client.ts                  # GET-only HTTP, auth, 401 refresh, 429/5xx retry
│   │   ├── catalog.ts                 # 33 tool specs, strict Zod schemas, request plans
│   │   ├── paginator.ts               # page/recon iteration + deep-skip bisection
│   │   ├── summarizer.ts              # streaming Map rollups, filters, grouping
│   │   └── executor.ts                # allow-listed dispatch, projection, telemetry
│   └── mcp/
│       ├── server.ts                  # McpServer wrapper, registerTool for all tools
│       ├── cli.ts                     # parseCliArgs, runCli, auth resolution
│       └── cli-entry.ts               # shebang entry for the published bin
└── tests/                             # 9 Vitest suites (see below)
```

## Test suites

| File | Coverage |
| --- | --- |
| `smoke.test.ts` | NodeNext `.js` → `.ts` resolution sanity check |
| `dates-money-redact.test.ts` | Unix seconds/ms/ISO/presets, windows, buckets, currency exponents, masking, secret stripping |
| `razorpay-catalog.test.ts` | 33-tool count, metadata, strict schemas, request builders, collection extraction |
| `razorpay-client.test.ts` | Basic/Bearer headers, single 401 refresh, `Retry-After`, jittered 429/5xx retry, error mapping, SSRF path guard |
| `razorpay-paginator.test.ts` | Page sequencing, max-page truncation, deep-skip narrowing, order inference, recon day iteration |
| `razorpay-summarizer.test.ts` | Defaults, grouped metrics, transient filters, time buckets, PII-safe keys, recon, truncation |
| `razorpay-executor.test.ts` | Single/list tools, field projection, card sanitization, deep-skip fallback, aggregate meta, spans in `finally` |
| `mcp-server.test.ts` | MCP `tools/list` (33 tools), `tools/call` for read + aggregate tools, validation errors, dynamic auth |
| `mcp-cli.test.ts` | Flag/env parsing, `help`, `version`, `list-tools`, missing credentials, argument validation |

## Key decisions

### Provider boundary stays clean

`src/` has no Supabase client, no pool, no `dotenv`, no Express types, and no master-key cryptography. Auth and audit callbacks are supplied per execution (`ExecuteRazorpayToolOptions`). The existing backend adapter owns decryption, persistence, and HTTP routes.

### One dispatcher, two surfaces

MCP `tools/call` and direct `executeRazorpayTool()` both go through `executor.ts`. This prevents surface drift: an argument setting accepted by one is accepted by the other, and every path emits the same audit span.

### Catalog-first request construction

Tool arguments never become arbitrary URLs. Each `RazorpayToolSpec` has a fixed `path` builder and a strict Zod schema. The HTTP client additionally rejects schemes, hosts, `..`, query strings in paths, and off-base URLs.

### Timestamp-cursor deep-skip mitigation

Naively re-fetching bisected windows double-counts records. When `skip` approaches 1,000, `paginator.ts` narrows the inclusive `[from, to]` window to the last yielded record's timestamp and resumes with a small skip equal to the number of rows already seen at that exact second. If the window cannot be strictly narrowed (no bounds, or more than 1,000 records in one second), it raises a clear `UPSTREAM_ERROR` rather than looping or silently dropping rows.

### Each field accumulated once per record

`sum`, `avg`, `min`, and `max` can target the same field (for example `amount`). The summarizer derives a set of metric fields and updates each accumulator exactly once per item, so `sum:amount` is not inflated by requests that also ask for `avg:amount` or `min:amount`.

### Telemetry cannot break queries

`spanBuilder.finish()` is awaited inside a nested `try/catch` in the executor's `finally` block, and `emitExecutionSpan()` also swallows synchronous throws and rejected promises. Error descriptions from upstream bodies are passed through `redactSensitiveText()` before becoming messages.

### Read-only means read-only

`RazorpayClient` exposes only `get()`. There is no `post`, `put`, `patch`, or `delete` method to accidentally enable a mutating tool later.

## Known limitations

- **Single-second deep skips:** if more than 1,000 records share the same Unix second, timestamp-cursor narrowing cannot reduce the window. Use a narrower time range or the summarizer, which streams without deep offsets.
- **Deep list skips require bounds:** list calls with `skip >= 1000` need both `from` and `to` to activate the cursor fallback; otherwise the request is passed through and Razorpay may reject it.
- **Recon is day-bounded:** when `day` is omitted, recon reports iterate one day at a time. A single day with 1,000+ rows ends with a clear skip-limit error; pass an explicit `day` or narrow the report.
- **Region profiles:** v1 uses `https://api.razorpay.com/v1` by default. Unlike the official Go server, region-specific hosts (SG/US) are not auto-detected; pass `baseUrl` for non-IN accounts.
- **Optional SaaS snapshot:** `compute_razorpay_saas_snapshot` remains a pure backend calculator concern; the connector supplies raw rollups and does not reimplement MRR/ARR math.

## Upgrade path

1. Add a second provider by exposing another catalog/executor pair behind the same `ConnectorResult`, `AuthProvider`, and `ConnectorExecutionSpan` contracts.
2. Add Streamable HTTP transport by reusing `createMcpServer()` behind an HTTP handler; auth resolvers already accept per-request context.
3. Add region profiles by mapping a key prefix to `baseUrl` and currency defaults in one small helper; no tool or executor changes are needed.
