# SW RDC (Revenue Data Connector) — Architecture & Agent Implementation Spec

> **Mission for the Implementing Agent:** Build the standalone `@schema-weaver/rdc` package in **TypeScript / Node.js** (compiled to ESM + CJS + `.d.ts` declarations), starting **exclusively with Razorpay** (v1 read-only connector + MCP server + telemetry hooks). Do **not** build Stripe, Cashfree, or billing-provider drivers in v1; keep the provider registry extensible for those future revenue sources.

---

## 1. Repository Architecture: Independent `sw-rdc/` Package + Thin SaaS Adapter

Schema Weaver keeps reusable infrastructure engines in independent repositories from multi-tenant SaaS glue inside `backend/`:

| Package / Layer | Role | Pattern Reused Here |
| :--- | :--- | :--- |
| `sw-agent/` (`@schema-weaver/pg-connector`) | Standalone DB Connector bridge | Same clean transport/execution isolation & strict read-only allow-lists |
| `pg-ddl-parser/` | Zero-dependency parser package | Dual ESM/CJS + TypeScript types via `tsup` / `tsc` |
| `migration-engine/` | Reusable Postgres migration package | Clean exports & programmatic API consumed by `backend/` |
| **`sw-rdc/`** *(This package)* | **Reusable Revenue Data Connector & MCP Server (Razorpay v1)** | Stateless HTTP `GET` executor, Zod tool catalog, PII scrubber, streaming summarizer, optional MCP Streamable HTTP / stdio transport |
| `backend/services/payment-connector/` | **Schema Weaver SaaS Adapter Layer** | Single-click Partner OAuth callback, AES-256-GCM token storage in Supabase (`payment_integrations.connections`), silent token refresh, `execution_events` DB logger, CSRF/auth Express routes |

### Strict Ownership Boundary
* **`sw-rdc/` MUST NEVER:**
  * Import Supabase, Express database pools, `crypto.js` master keys, or `.env` files directly.
  * Persist raw Razorpay transactions, customer records, or card details to disk or database.
  * Expose write/mutating Razorpay endpoints (`POST`, `PUT`, `PATCH`, `DELETE`) in v1 read-only connector tools.
* **`sw-rdc/` MUST ALWAYS:**
  * Accept credentials dynamically per execution (`AuthProvider`: OAuth `Bearer` token OR static `keyId`/`keySecret` for standalone CLI/npm use).
  * Emit structured, sanitized audit events via an optional `onExecutionEvent(span)` hook so Schema Weaver's `backend/` logs every call to `payment_integrations.execution_events`.
  * Run cleanly both **in-process** (called directly by Schema Weaver `backend/` and `backend-ai` via service routes) **and** as a **standard MCP Server** (`@modelcontextprotocol/server`, stdio or Streamable HTTP).

---

## 2. Authoritative Reference Links

Study these official references before designing endpoints, parameters, and MCP tool descriptions:

* **Razorpay Official MCP Documentation:** https://razorpay.com/docs/mcp-server
* **Razorpay Official Open-Source MCP Server (MIT License, Go reference for tool naming & schemas):** https://github.com/razorpay/razorpay-mcp-server
* **Razorpay REST API Documentation:**
  * Payments: https://razorpay.com/docs/api/payments/
  * Orders (`authorized`, `receipt`, `expand[]`): https://razorpay.com/docs/api/orders/
  * Refunds: https://razorpay.com/docs/api/refunds/
  * Settlements & Combined Reconciliation (`/v1/settlements/recon/combined`): https://razorpay.com/docs/api/settlements/
  * Customers: https://razorpay.com/docs/api/customers/
  * Subscriptions & Plans: https://razorpay.com/docs/api/subscriptions/
  * Invoices: https://razorpay.com/docs/api/invoices/
  * Disputes: https://razorpay.com/docs/api/disputes/
  * Payment Links & QR Codes: https://razorpay.com/docs/api/payments/payment-links/
  * Partner Pure Platform OAuth: https://razorpay.com/docs/partners/aggregators/oauth/
* **Model Context Protocol TypeScript SDK:** https://modelcontextprotocol.io/docs/sdk (and https://github.com/modelcontextprotocol/typescript-sdk)
* **Existing Schema Weaver Files to Inspect First (in the main Schema Weaver repo):**
  * `backend/services/payment-connector/drivers/driver.interface.js`
  * `backend/services/payment-connector/drivers/razorpay.driver.js`
  * `backend/services/payment-connector/core/connection.service.js`
  * `backend/services/payment-connector/core/event-logger.js`
  * `backend/services/payment-connector/metrics/calculator.js`
  * `sw-agent/src/drivers/mongodb-query.ts` *(reference for clean JSON allow-list safety in Schema Weaver)*

---

## 3. Recommended Package Structure (`sw-rdc/`)

```text
sw-rdc/
├── docs/
│   ├── ARCHITECTURE_AND_AGENT_SPEC.md
│   ├── RAZORPAY_MCP_TOOL_CATALOG.md
│   └── SCHEMA_WEAVER_INTEGRATION_CONTRACT.md
├── package.json                  # "@schema-weaver/rdc", dual ESM/CJS/types exports, bin CLI
├── tsconfig.json
├── tsup.config.ts                # Or tsc dual build matching pg-ddl-parser / sw-agent
├── src/
│   ├── index.ts                  # Public programmatic API (createConnector, executeTool, listTools, createMcpServer)
│   ├── types.ts                  # AuthProvider, ToolContext, ExecutionSpan, ConnectorResult, ToolSpec
│   ├── errors.ts                 # Typed ConnectorError codes (RATE_LIMITED, AUTH_EXPIRED, INVALID_ARGS, UPSTREAM_ERROR)
│   ├── core/
│   │   ├── redact.ts             # Mask email/contact, strip sensitive card/token fields, sanitize URLs/headers
│   │   ├── money.ts              # Minor-unit (paise) integer formatting & safe helpers
│   │   ├── dates.ts              # ISO / relative ("last_7_days") / Unix seconds converter + chronological window splitter
│   │   └── telemetry.ts          # Timing + span builder calling ctx.onExecutionEvent safely (never breaks query on log fail)
│   ├── providers/
│   │   └── razorpay/
│   │       ├── client.ts         # HTTP GET-only client supporting Bearer OAuth + Basic keyId:keySecret + 401 refresh hook + 429 backoff
│   │       ├── catalog.ts        # Full read-only tool specs + Zod schemas + LLM guidance rules
│   │       ├── paginator.ts      # Safe pagination (count<=100 / recon<=1000) + adaptive [from,to] bisection on deep skip errors
│   │       ├── summarizer.ts     # Zero-DB streaming JS Map reducer (count, sum, min, max, group_by, day/month buckets)
│   │       └── executor.ts       # Dispatches allow-listed read tools (fetch_*, fetch_all_*, summarize_razorpay_resource)
│   ├── mcp/
│   │   ├── server.ts             # Wraps catalog + executor into @modelcontextprotocol/server (McpServer)
│   │   └── cli.ts                # Standalone stdio CLI binary for public npm / MCP clients (reads key/oauth from env/flags)
└── tests/
    ├── dates-money-redact.test.ts
    ├── razorpay-catalog.test.ts
    ├── razorpay-paginator.test.ts
    ├── razorpay-executor.test.ts
    └── mcp-server.test.ts
```

---

## 4. Core Interfaces & Execution Rules

### 4.1 Pluggable Auth Contract (`AuthProvider`)
Because Schema Weaver connects merchants via **Single-Click Partner OAuth**, while standalone public MCP users may supply API Key/Secret, the connector abstracts auth cleanly:

```ts
export type AuthProvider =
  | {
      type: 'oauth';
      accessToken: string;
      accountId?: string | null;
      /** Optional callback invoked once on HTTP 401 to fetch a refreshed accessToken */
      onTokenExpired?: () => Promise<string>;
    }
  | {
      type: 'api_key';
      keyId: string;
      keySecret: string;
      accountId?: string | null;
    };
```

### 4.2 Audit Telemetry Hook (`onExecutionEvent`)
Every tool execution triggers `onExecutionEvent` inside a `finally` block (including failed/rate-limited attempts, never blocking query return if logging throws):

```ts
export interface ConnectorExecutionSpan {
  provider: 'razorpay';
  accountId?: string | null;
  toolName: string;
  queryIntent: string;
  caller?: 'resona_ai' | 'dashboard_gen' | 'dashboard_refresh' | 'external_mcp' | 'cli' | string;
  status: 'success' | 'error' | 'rate_limited';
  durationMs: number;
  apiCalls: number;
  scannedCount: number;
  recordCount: number;
  endpoints: string[];              // e.g. ["GET /v1/payments?from=...&to=...&count=100"] (no auth headers)
  sanitizedParams: Record<string, unknown>;
  summaryText: string;
  errorMessage?: string;
}
```

### 4.3 Hard Engineering Guardrails
1. **Strict Read-Only Client (`GET` Only):** `client.ts` must expose only `get(path, params)`. Reject any tool call or path not defined in `catalog.ts` (never accept raw URLs from LLM inputs to avoid SSRF).
2. **Razorpay `from` / `to` & `count` / `skip` Mechanics:**
   * All Razorpay timestamps are **Unix seconds (`Math.floor(ms / 1000)`)**, NOT milliseconds. `dates.ts` must accept ISO dates (`"2026-10-18"`), ISO datetimes, relative presets (`"last_7_days"`, `"last_30_days"`), or numeric timestamps, and output integer Unix seconds.
   * Standard list endpoints enforce `1 <= count <= 100`. `/v1/settlements/recon/combined` enforces `1 <= count <= 1000` and requires `year` + `month`.
   * **Deep `skip` Mitigation:** Razorpay throws `BAD_REQUEST_ERROR` if `skip` grows too large on historical pulls. In `paginator.ts`, if `skip >= 1000` (or Razorpay returns a skip/max-limit `400` error) within a `[from, to]` query, automatically split the time range into `[from, mid]` and `[mid + 1, to]` sub-windows instead of failing!
   * **Rate Limiting (`429`):** Retry with exponential backoff + jitter (max 3 attempts), respect `Retry-After` if present, and classify final exhaustion cleanly as `RATE_LIMITED` (`retryable: true`).
3. **Zero Raw Data Retention:** Inside `summarizer.ts`, process streamed pages item-by-item into a `Map` accumulator and discard each page array immediately. Never cache raw transaction objects across requests.
4. **PII & Token Scrubbing (`redact.ts`):**
   * Strip card tokens, fingerprint hashes, bank account numbers, and any secret-looking header/note keys.
   * Mask customer `email` (`v***@gmail.com`) and `contact` (`+91******1234`) by default; allow explicit opt-out only via trusted server config (`includeUnmaskedPii: false` default).
5. **Minor-Unit Money Discipline (`money.ts`):**
   * Keep raw `amount` in integer minor units (`paise` / `cents`), plus computed display helper `amount_major` and `currency` so AI consumers never confuse `50000` paise with ₹50,000.

---

## 5. Acceptance Criteria (Definition of Done for Package Agent)

Before handing `sw-rdc/` back for backend/AI/UI wiring, all items below must pass:

- [ ] `package.json` cleanly builds ESM, CJS, and `.d.ts` (`npm run build` / `npm run typecheck`) on Node `>= 18` (verified on Node `25.6.1`).
- [ ] Zero dependencies on Express DB pools, Supabase, or `.env` inside `src/`.
- [ ] All read-only tools documented in [RAZORPAY_MCP_TOOL_CATALOG.md](./RAZORPAY_MCP_TOOL_CATALOG.md) validated with strict `zod` schemas.
- [ ] Both `oauth` (`Authorization: Bearer ...` + `onTokenExpired` 401 single-retry) and `api_key` (`Basic` auth) paths tested with mocked HTTP responses.
- [ ] Deep-pagination window bisection, `429` retryable classification, PII masking, streaming `summarize_razorpay_resource`, and `onExecutionEvent` span emission covered by comprehensive Vitest/Node unit tests (`0` failed tests).
- [ ] MCP Server wrapper (`src/mcp/server.ts`) tested end-to-end with `@modelcontextprotocol/server` (`tools/list` and `tools/call` verified).
