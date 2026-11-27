# Schema Weaver Backend, AI & Dashboard Integration Contract

> **Purpose:** Shows how Schema Weaver's existing `backend/`, `backend-ai/`, and `de_dashboard` services will consume `@schema-weaver/rdc` — **keeping this integration cleanly outside `sw-rdc/` so the package stays portable.**

---

## 1. Existing Schema Weaver Components Already Built (Do Not Re-Implement)

These live components in `backend/` already handle Razorpay Partnership OAuth and Supabase persistence:

1. **Partner OAuth & Encrypted Token Lifecycle (in the main Schema Weaver repo):**
   * `backend/services/payment-connector/drivers/razorpay.driver.js` — Razorpay OAuth connect URL (`https://auth.razorpay.com`), JSON token exchange (`mode: dev | live`), token refresh, revoke, and `validateToken`.
   * `backend/services/payment-connector/core/connection.service.js` — CSRF `oauth_states`, AES-256-GCM encrypted token storage in Supabase (`payment_integrations.connections`), silent token refresh, disconnect cleanup.
   * `backend/routes/payment-connections/index.js` — Browser-facing `/api/payment-connections/...` routes (`/`, `/events`, `/:provider/authorize`, `/:provider/callback`, `DELETE /:provider`).
2. **Audit Log Persistence (`execution_events`):**
   * `backend/services/payment-connector/core/event-logger.js` — `recordPaymentEvent(...)` & `getRecentPaymentEvents(...)` with sensitive text redaction writing to `payment_integrations.execution_events`.
   * Schema in `backend/migrations/0019_create_payment_integrations_schema.sql`.
3. **Database SW Connector Reference Pattern:**
   * `get_schema_context` (`backend-ai/src/tools/de_dashboard/schema_tools.py`) + `run_query` (`backend-ai/src/tools/data_explorer/database_tools.py`) via internal CSRF-exempt route `/api/service/ai/query/run` (`backend/routes/ai/handlers/query-runner.js`).

---

## 2. How `backend/` Wires Into `@schema-weaver/rdc` (Next Integration Phase)

### 2.1 SaaS Adapter in `backend/services/payment-connector/`
Create a thin adapter inside `backend/` that resolves the user's connected Razorpay credentials from `connection.service.js` and passes an `AuthProvider` + `onExecutionEvent` hook into `@schema-weaver/rdc`:

```js
// Conceptual wiring in backend/services/payment-connector/core/mcp-bridge.service.js
import { executeRazorpayTool, listRazorpayTools } from '@schema-weaver/rdc';
import { recordPaymentEvent } from './event-logger.js';

// Inside executeForUser({ userId, toolName, args, caller }):
// 1. Load & decrypt OAuth credentials via connection.service.js (throws friendly 404/401 if disconnected)
// 2. Call executeRazorpayTool({
//      toolName,
//      args,
//      auth: {
//        type: 'oauth',
//        accessToken: creds.accessToken,
//        accountId: creds.accountId,
//        onTokenExpired: async () => (await forceRefreshCredentials(userId, 'razorpay')).accessToken,
//      },
//      caller,
//      onExecutionEvent: (span) => recordPaymentEvent({
//        userId,
//        provider: 'razorpay',
//        accountId: span.accountId,
//        eventType: 'MCP_TOOL_CALL',
//        queryIntent: span.queryIntent,
//        status: span.status,
//        durationMs: span.durationMs,
//        recordCount: span.recordCount,
//        summaryText: span.summaryText,
//        errorMessage: span.errorMessage,
//        metadata: {
//          caller: span.caller,
//          tool: span.toolName,
//          endpoints: span.endpoints,
//          apiCalls: span.apiCalls,
//          scannedCount: span.scannedCount,
//          params: span.sanitizedParams,
//        },
//      }),
//    })
```

### 2.2 Internal Service Routes (`backend/index.js`)
Notice [`backend/index.js`](../../backend/index.js#L107-L115) skips CSRF only for `/service/` paths, and mounts internal AI-to-Node routes with `requireServiceAuth` ([lines 212–222](../../backend/index.js#L212-L222)).
Currently `/api/payment-connections` is only mounted for browser requests! When wiring `backend-ai`, mount an internal service router:
* `GET  /api/service/payment-connections/razorpay/mcp/tools` -> returns `{ connected, accountId, tools }`
* `POST /api/service/payment-connections/razorpay/mcp/call` -> executes `{ tool, args, caller }` via `executeForUser`

*(And later for external clients like Claude Code / Cursor: mount `POST /api/mcp/razorpay` using the package's `McpServer` factory behind scoped user API-key authentication!)*

### 2.3 Python AI Tools (`backend-ai/`)
To mirror **SW DB Connector** without flooding LLM tool definitions with 30+ payment functions alongside DB tools, register **2 compact tools** in [`de_registry.py`](../../backend-ai/src/tools/data_explorer/de_registry.py) and [`de_dashboard_registry.py`](../../backend-ai/src/tools/de_dashboard/de_dashboard_registry.py):
1. **`list_razorpay_tools`** *(deterministic, zero-LLM — mirrors `get_schema_context`)*
2. **`call_razorpay_mcp`** *(executes any allow-listed tool or `summarize_razorpay_resource` — mirrors `run_query`, classifying `RATE_LIMITED` as retryable and `INVALID_ARGS` / `PERMISSION` as non-retryable per [`base.py`](../../backend-ai/src/tools/base.py))*

### 2.4 Zero-LLM Dashboard Auto-Refresh (`de_dashboard`)
In [`dashboard-render.service.js`](../../backend/services/de-dashboard/dashboard-render.service.js) (`executePanelQueries`) and [`de_validation.py`](../../backend-ai/src/tools/de_dashboard/de_validation.py):
* Database panels continue running SQL via `sendToAgent` (`sw-agent`).
* Razorpay panels carry `source: 'gateway:razorpay'` and a saved deterministic tool invocation `{ tool, args }` in `panel.config`, executing in parallel directly via `@schema-weaver/rdc` during refresh clicks — **zero LLM cost** and sharing an optional short-lived in-memory request batch cache so multi-card refreshes never spam Razorpay rate limits.
