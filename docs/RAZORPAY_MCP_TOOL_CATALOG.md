# Razorpay Read-Only MCP Tool Catalog (v1 Specification)

This document defines the exact **read-only** tool surface for `@schema-weaver/rdc` (Razorpay v1). It aligns naming and semantics with [`razorpay/razorpay-mcp-server`](https://github.com/razorpay/razorpay-mcp-server) while filling key financial analytics gaps (`customers`, `subscriptions`, `plans`, `invoices`, `disputes`, and streaming `summarize_razorpay_resource`) and enforcing Schema Weaver's PII/guardrail rules.

> **Security Rule:** Write/mutation endpoints (`capture_payment`, `create_refund`, `create_order`, `update_*`, `create_payment_link`, `close_qr_code`, `create_instant_settlement`) are **intentionally omitted**. This connector is strictly read-only (`GET` HTTP methods only).

---

## 1. Shared Query Conventions Across List Tools

Unless noted otherwise, collection tools (`fetch_all_*`) accept these normalized parameters:

| Parameter | Type | Default | Constraints & Behavior |
| :--- | :--- | :--- | :--- |
| `from` | `string \| number` | `null` (or `now - 30d` when `fetchAllPages=true`) | Unix seconds, ISO date (`2026-10-18`), ISO datetime, or preset (`last_7_days`, `last_30_days`, `last_90_days`, `this_month`) |
| `to` | `string \| number` | `null` (`now`) | End timestamp inclusive (converted to Unix seconds) |
| `count` | `number` | `25` | Clamped to `1..100` (`1..1000` on `fetch_settlement_recon_details`) |
| `skip` | `number` | `0` | Non-negative integer offset (`>= 0`) |
| `fields` | `string[]` | Provider curated subset | Optional field projection to reduce LLM token payload size |

### Normalized Tool Response Envelope
Every tool returns a predictable object (and MCP `content` JSON serialization):

```json
{
  "ok": true,
  "provider": "razorpay",
  "tool": "fetch_all_payments",
  "count": 25,
  "hasMore": true,
  "nextSkip": 25,
  "currencyDefault": "INR",
  "amountUnit": "minor (paise: divide by 100 for INR)",
  "items": [ ... ],
  "meta": {
    "apiCalls": 1,
    "scannedCount": 25,
    "appliedWindow": { "from": 1792281600, "to": 1792454399 },
    "warnings": []
  }
}
```

---

## 2. Core Razorpay MCP Tools (Aligned with `razorpay/razorpay-mcp-server`)

### 2.1 Payments
1. **`fetch_payment`** -> `GET /v1/payments/:id`
   * Params: `payment_id` *(string, required, e.g. `pay_...`)*, `expand` *(`('card' | 'emi' | 'offers')[]`, optional -> sent as `expand[]=...`)*
   * Output notes: Scrub sensitive card tokens; include `amount`, `amount_major`, `currency`, `status`, `method`, `order_id`, `customer_id`, `fee`, `tax`, `error_code`, `error_description`, `error_reason`, `captured`, `created_at`.
2. **`fetch_all_payments`** -> `GET /v1/payments`
   * Params: Shared (`from`, `to`, `count`, `skip`, `fields`), `expand` *(`('card' | 'emi' | 'offers')[]`, optional)*, plus optional post-fetch client filter `status` (`captured | authorized | failed | refunded | created`) & `method` (`upi | card | netbanking | wallet | emi`).
3. **`fetch_payment_card_details`** -> `GET /v1/payments/:id/card`
   * Params: `payment_id` *(string, required)*
   * Redaction: Never return raw PII/tokens; expose `network`, `type`, `issuer`, `last4`, `international`, `emi`.

### 2.2 Orders
4. **`fetch_order`** -> `GET /v1/orders/:id`
   * Params: `order_id` *(required, `order_...`)*, `expand` *(`('payments' | 'payments.card' | 'transfers' | 'offers')[]`, optional)*
5. **`fetch_all_orders`** -> `GET /v1/orders`
   * Params: Shared + `authorized` *(`0 | 1 | boolean`, maps to `0`/`1`)*, `receipt` *(string, max 40 chars)*, `expand` *(`('payments' | 'payments.card' | 'transfers' | 'offers')[]`, optional)*
6. **`fetch_order_payments`** -> `GET /v1/orders/:id/payments`
   * Params: `order_id` *(required)*

### 2.3 Refunds
7. **`fetch_refund`** -> `GET /v1/refunds/:id` (`refund_id`)
8. **`fetch_all_refunds`** -> `GET /v1/refunds` (`from`, `to`, `count`, `skip`)
9. **`fetch_multiple_refunds_for_payment`** -> `GET /v1/payments/:id/refunds` (`payment_id`, `count`, `skip`)
10. **`fetch_specific_refund_for_payment`** -> `GET /v1/payments/:id/refunds/:refund_id` (`payment_id`, `refund_id`)

### 2.4 Settlements, Reconciliation & Payouts
11. **`fetch_all_settlements`** -> `GET /v1/settlements` (`from`, `to`, `count`, `skip`)
12. **`fetch_settlement_with_id`** -> `GET /v1/settlements/:id` (`settlement_id`)
13. **`fetch_settlement_recon_details`** -> `GET /v1/settlements/recon/combined`
    * Params: `year` *(integer, required, e.g. `2026`)*, `month` *(integer `1..12`, required)*, `day` *(integer `1..31`, optional)*, `count` *(default `100`, max `1000`)*, `skip`
14. **`fetch_all_instant_settlements`** -> `GET /v1/settlements/ondemand` (`from`, `to`, `count`, `skip`, `expand`: `['ondemand_payouts']`)
15. **`fetch_instant_settlement_with_id`** -> `GET /v1/settlements/ondemand/:id` (`settlement_id`, `expand`)
16. **`fetch_all_payouts`** -> `GET /v1/payouts` *(Requires `account_number` string + `from`, `to`, `count`, `skip`; handle RazorpayX optionality gracefully if merchant doesn't have RazorpayX enabled!)*
17. **`fetch_payout_by_id`** -> `GET /v1/payouts/:id` (`payout_id`)

### 2.5 Payment Links & QR Codes
18. **`fetch_all_payment_links`** -> `GET /v1/payment_links` (`from`, `to`, `count`, `skip`, optional `reference_id`, `upi_link`)
19. **`fetch_payment_link`** -> `GET /v1/payment_links/:id` (`payment_link_id`)
20. **`fetch_all_qr_codes`** -> `GET /v1/qr_codes` (`from`, `to`, `count`, `skip`)
21. **`fetch_qr_code`** -> `GET /v1/qr_codes/:id` (`qr_code_id`)
22. **`fetch_payments_for_qr_code`** -> `GET /v1/qr_codes/:id/payments` (`qr_code_id`, `from`, `to`, `count`, `skip`)

---

## 3. Essential SaaS & Customer Analytics Tools (Extending Official MCP)

These standard Razorpay `read_only` REST endpoints fill critical gaps for customer lookup, subscription MRR analytics, invoicing, and chargebacks:

### 3.1 Customers
23. **`fetch_all_customers`** -> `GET /v1/customers` (`from`, `to`, `count`, `skip`)
    * **PII Rule:** Default output masks `email` (`v***@domain.com`) and `contact` (`+91******1234`), returning clear `id`, `name`, `email_masked`, `contact_masked`, `gstin`, `created_at`.
24. **`fetch_customer`** -> `GET /v1/customers/:id` (`customer_id`)

### 3.2 Subscriptions & Plans
25. **`fetch_all_subscriptions`** -> `GET /v1/subscriptions` (`from`, `to`, `count`, `skip`, `plan_id` optional)
26. **`fetch_subscription`** -> `GET /v1/subscriptions/:id` (`subscription_id`)
27. **`fetch_all_plans`** -> `GET /v1/plans` (`from`, `to`, `count`, `skip`)
28. **`fetch_plan`** -> `GET /v1/plans/:id` (`plan_id`)

### 3.3 Invoices & Disputes
29. **`fetch_all_invoices`** -> `GET /v1/invoices` (`from`, `to`, `count`, `skip`, `payment_id`, `customer_id`, `subscription_id`, `type`: `'invoice' | 'link'`)
30. **`fetch_invoice`** -> `GET /v1/invoices/:id` (`invoice_id`)
31. **`fetch_all_disputes`** -> `GET /v1/disputes` (`from`, `to`, `count`, `skip`)
32. **`fetch_dispute`** -> `GET /v1/disputes/:id` (`dispute_id`, `expand`: `['payment', 'transaction.settlement']`)

---

## 4. Streaming Analytical Rollup Tool (Zero Temp DB, Context-Safe)

33. **`summarize_razorpay_resource`** *(Aggregate across paginated REST pages without flooding LLM context or storing rows)*
    * **Supported `resource`:** `'payments' | 'orders' | 'refunds' | 'settlements' | 'settlement_recon' | 'subscriptions' | 'invoices' | 'disputes' | 'customers'`
    * **Input Params:**
      * `from`, `to` (or `year`, `month`, `day` for `settlement_recon`; defaults safely to last 30 days if omitted on time-range endpoints!)
      * `pushdownParams`: endpoint-native filters (`authorized`, `plan_id`, `subscription_id`, `customer_id`, `type`)
      * `where`: optional exact/array match filters applied transiently per item (e.g. `{ "status": ["captured", "failed"] }`)
      * `group_by`: `string[]` (max 3 keys, e.g. `["method", "status"]`, `["currency"]`)
      * `time_bucket`: `'hour' | 'day' | 'week' | 'month'` *(groups by `created_at` or `settled_at` formatted in UTC/IST)*
      * `metrics`: `('count' | 'sum:amount' | 'avg:amount' | 'min:amount' | 'max:amount' | 'sum:fee' | 'sum:tax' | 'sum:credit' | 'sum:debit')[]`
      * `maxPages`: `number` (default `20`, hard ceiling e.g. `50` pages so no single query exhausts Razorpay rate limits)
    * **Execution Behavior:** Streams pages sequentially (or across bisected windows if `skip` hits limits), updates a JS `Map` accumulator per bucket, drops each page immediately after reading, returns concise grouped summary rows + `scannedCount` + `truncated` indicator.

---

## 5. SaaS Metrics Snapshot Helper (`compute_razorpay_saas_snapshot` — Optional / Reuses Verified Math)

Because SaaS MRR, ARR, active/halted/cancelled churn, and net vs gross settlement reconciliation depend on precise interval normalization (daily/weekly/monthly/yearly plans -> monthly equivalent in integer `paise`), keep pure calculation helpers matching Schema Weaver's `backend/services/payment-connector/metrics/calculator.js` so both prebuilt cards and on-demand executive briefings share exact math without LLM hallucination.
