# Official Razorpay MCP Server — Reference & Learnings

Source studied: [`razorpay/razorpay-mcp-server`](https://github.com/razorpay/razorpay-mcp-server) (MIT licensed, Go, docs at <https://razorpay.com/docs/mcp-server/>). We used the official README and open-source tool semantics as the baseline, then designed a TypeScript implementation around Schema Weaver's multi-tenant OAuth and safety requirements. This package is not affiliated with Razorpay.

## What we learned from the official server

### 1. Naming and resource grouping

The official server groups tools by Razorpay product (`payments`, `orders`, `refunds`, `settlements`, `payment_links`, `qr_codes`, …) and uses verb-first names such as `fetch_payment`, `fetch_all_payments`, `fetch_order_payments`, and `fetch_settlement_recon_details`. We kept those names and categories so AI agents already familiar with Razorpay's MCP surface can use this package without relearning tool selection.

### 2. Read-only mode is a first-class concept

The official local server supports `READ_ONLY=true` / `--read-only` and a `TOOLSETS` filter because its default catalog includes mutating tools (`capture_payment`, `create_refund`, `update_order`, `send_payment_link`, `resend_otp`, `submit_otp`, `revoke_token`, …). Our catalog is read-only by construction: there is no write tool to disable, and the HTTP client only implements `GET`.

### 3. Authentication models

The official remote server uses a Base64 `key:secret` merchant token, while the local server reads `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` and sends HTTP Basic auth. We support both worlds plus Schema Weaver's Partner OAuth:

- `api_key` → Basic auth for standalone/npm use
- `oauth` → Bearer token with an optional single 401 refresh callback
- MCP `auth` can be a resolver invoked per `tools/call`, so a hosted server never holds one global tenant's credentials

### 4. Query conventions

Official tools use `from`, `to`, `count`, `skip`, `expand[]`, and endpoint-specific filters such as `authorized`, `receipt`, `account_number`, and settlement recon `year`/`month`/`day`. We mirrored these exactly, including repeated `expand[]` parameters, the `authorized` boolean → `0`/`1` mapping, and the reconciliation count ceiling of 1,000.

### 5. Amount presentation

The official server uses Razorpay's i18nify currency metadata to describe amounts to models. We keep the canonical value in integer minor units (paise for INR) and add deterministic `<field>_major` companions using currency-specific exponents (INR 2, JPY 0, KWD/BHD 3). No floating-point conversion is applied to the stored amount.

### 6. Regions and tool availability

The official local server selects an API host and toolset per region (`IN`, `SG`, `MY`, `US`) and hides products unavailable in that region. v1 of this package defaults to `https://api.razorpay.com/v1` and exposes the same catalog everywhere; deployments for other regions can pass `baseUrl` or `RAZORPAY_BASE_URL`. Region-aware profile selection is a documented upgrade path, not a v1 feature.

### 7. Context safety

The official server is optimized for developer integration workflows (including `detect_stack` and `integrate_razorpay_checkout` helpers). Schema Weaver's workload is analytics over many historical records, so we added `summarize_razorpay_resource`: a zero-retention streaming rollup that never returns raw rows and is bounded by `maxPages`.

## Tools mirrored from the official catalog

`fetch_payment`, `fetch_payment_card_details`, `fetch_all_payments`, `fetch_order`, `fetch_all_orders`, `fetch_order_payments`, `fetch_refund`, `fetch_all_refunds`, `fetch_multiple_refunds_for_payment`, `fetch_specific_refund_for_payment`, `fetch_all_settlements`, `fetch_settlement_with_id`, `fetch_settlement_recon_details`, `fetch_all_instant_settlements`, `fetch_instant_settlement_with_id`, `fetch_all_payouts`, `fetch_payout_by_id`, `fetch_all_payment_links`, `fetch_payment_link`, `fetch_all_qr_codes`, `fetch_qr_code`, `fetch_payments_for_qr_code`.

## Schema Weaver extensions

`fetch_all_customers`, `fetch_customer`, `fetch_all_subscriptions`, `fetch_subscription`, `fetch_all_plans`, `fetch_plan`, `fetch_all_invoices`, `fetch_invoice`, `fetch_all_disputes`, `fetch_dispute`, and `summarize_razorpay_resource`.

These cover customer lookup, subscription MRR inputs, invoicing, chargebacks, and bounded analytics while staying within documented `read_only` Razorpay REST endpoints.

## Intentional differences

| Concern | Official Go server | This package |
| --- | --- | --- |
| Language / transport | Go, stdio + Docker + remote hosted | TypeScript, stdio MCP plus in-process API and CLI; ESM/CJS |
| Default tool set | All tools, optionally narrowed by `READ_ONLY` / `TOOLSETS` | 33 fixed read-only tools |
| Tenant auth | One key/secret per process (local) or merchant token (remote) | Per-execution OAuth/API-key credentials with per-`tools/call` resolver |
| Token refresh | Handled by the host/remote service | Explicit `onTokenExpired` callback, at most one retry per request |
| Audit spans | Log file (`LOG_FILE`) | Sanitized `ConnectorExecutionSpan` emitted via `onExecutionEvent` |
| PII | Standard API fields | Default email/contact masking and removal of card/bank/secret fields |
| Rate limits | SDK behavior | Explicit `Retry-After` handling, jittered exponential backoff, page ceilings |
| Analytics | Developer-facing helpers | Streaming `Map` rollups with grouping, buckets, metrics, and truncation flags |
| Storage | None | None — no database, no `.env`, no raw transaction retention |

## Attribution

Tool names and API semantics are derived from Razorpay's MIT-licensed MCP server. Thanks to Razorpay for publishing the reference implementation. This package adds Schema Weaver-specific auth, safety, and analytics behavior and is maintained independently.
