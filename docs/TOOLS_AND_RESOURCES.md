# Tools & Resources

The connector exposes exactly **33 read-only MCP tools**. There are no write tools, and no MCP `resources` or `prompts` are registered: every data access goes through a tool call so input validation, audit spans, and PII masking behave identically for MCP, CLI, and in-process callers.

Call `listRazorpayTools()` or `sw-rdc list-tools` to retrieve this catalog at runtime with JSON Schemas.

## Razorpay resources covered

| Resource | REST family | Tools |
| --- | --- | --- |
| Payments | `/v1/payments` | 3 |
| Orders | `/v1/orders` | 3 |
| Refunds | `/v1/refunds`, `/v1/payments/:id/refunds` | 4 |
| Settlements & payouts | `/v1/settlements`, `/v1/settlements/ondemand`, `/v1/settlements/recon/combined`, `/v1/payouts` | 7 |
| Payment links | `/v1/payment_links` | 2 |
| QR codes | `/v1/qr_codes` | 3 |
| Customers | `/v1/customers` | 2 |
| Subscriptions & plans | `/v1/subscriptions`, `/v1/plans` | 4 |
| Invoices | `/v1/invoices` | 2 |
| Disputes | `/v1/disputes` | 2 |
| Analytics | streaming across all of the above | 1 |

## Shared query conventions

List tools accept `from`, `to`, `count`, `skip`, and `fields` where the upstream endpoint supports them.

- `from` / `to` accept Unix **seconds**, epoch **milliseconds**, ISO dates, ISO datetimes, or presets such as `last_7_days`, `last_30_days`, `last_90_days`, `today`, `this_month`, and `last_month`. A bare date means `00:00:00Z`; `to` means `23:59:59Z`.
- `count` is capped by the endpoint (100 for standard lists, 1,000 for settlement reconciliation) and `skip` is bounded by Razorpay's deep-skip limit.
- `fields` projects response fields; `id` and money `*_major` companions are retained automatically.
- `expand` is sent as repeated `expand[]` values and only allows expand keys documented for that endpoint (`card`, `emi`, `offers`, `payments`, `payments.card`, `transfers`, `ondemand_payouts`, `payment`, `transaction.settlement`).
- IDs are prefix-validated (`pay_`, `order_`, `refund_`, `setl_`, `pout_`, `plink_`, `qr_`, `cust_`, `sub_`, `plan_`, `inv_`, `disp_`) and cannot contain path separators or URLs.

## Payments

| Tool | API | Notes |
| --- | --- | --- |
| `fetch_payment` | `GET /v1/payments/:id` | `expand`: `card`, `emi`, `offers` |
| `fetch_all_payments` | `GET /v1/payments` | Transient post-filters `status` and `method`; shared list params |
| `fetch_payment_card_details` | `GET /v1/payments/:id/card` | Returns only `network`, `type`, `issuer`, `last4`, `international`, `emi` |

## Orders

| Tool | API | Notes |
| --- | --- | --- |
| `fetch_order` | `GET /v1/orders/:id` | `expand`: `payments`, `payments.card`, `transfers`, `offers` |
| `fetch_all_orders` | `GET /v1/orders` | `authorized` maps booleans to `0`/`1`; `receipt` (max 40 chars) |
| `fetch_order_payments` | `GET /v1/orders/:id/payments` | Shared list params |

## Refunds

| Tool | API |
| --- | --- |
| `fetch_refund` | `GET /v1/refunds/:id` |
| `fetch_all_refunds` | `GET /v1/refunds` |
| `fetch_multiple_refunds_for_payment` | `GET /v1/payments/:id/refunds` |
| `fetch_specific_refund_for_payment` | `GET /v1/payments/:id/refunds/:refund_id` |

## Settlements, reconciliation & payouts

| Tool | API | Notes |
| --- | --- | --- |
| `fetch_all_settlements` | `GET /v1/settlements` | Shared list params |
| `fetch_settlement_with_id` | `GET /v1/settlements/:id` | — |
| `fetch_settlement_recon_details` | `GET /v1/settlements/recon/combined` | Requires `year` + `month`; optional `day`; `count` up to 1,000 |
| `fetch_all_instant_settlements` | `GET /v1/settlements/ondemand` | `expand`: `ondemand_payouts` |
| `fetch_instant_settlement_with_id` | `GET /v1/settlements/ondemand/:id` | — |
| `fetch_all_payouts` | `GET /v1/payouts` | Requires `account_number`; may be unavailable without RazorpayX |
| `fetch_payout_by_id` | `GET /v1/payouts/:id` | — |

## Payment links & QR codes

| Tool | API |
| --- | --- |
| `fetch_all_payment_links` | `GET /v1/payment_links` |
| `fetch_payment_link` | `GET /v1/payment_links/:id` |
| `fetch_all_qr_codes` | `GET /v1/qr_codes` |
| `fetch_qr_code` | `GET /v1/qr_codes/:id` |
| `fetch_payments_for_qr_code` | `GET /v1/qr_codes/:id/payments` |

## Customers, subscriptions, plans, invoices & disputes

| Tool | API | Notes |
| --- | --- | --- |
| `fetch_all_customers` | `GET /v1/customers` | `email_masked`, `contact_masked` by default |
| `fetch_customer` | `GET /v1/customers/:id` | Same masking |
| `fetch_all_subscriptions` | `GET /v1/subscriptions` | Optional `plan_id` |
| `fetch_subscription` | `GET /v1/subscriptions/:id` | — |
| `fetch_all_plans` | `GET /v1/plans` | Shared list params |
| `fetch_plan` | `GET /v1/plans/:id` | — |
| `fetch_all_invoices` | `GET /v1/invoices` | `payment_id`, `customer_id`, `subscription_id`, `type` |
| `fetch_invoice` | `GET /v1/invoices/:id` | — |
| `fetch_all_disputes` | `GET /v1/disputes` | Shared list params |
| `fetch_dispute` | `GET /v1/disputes/:id` | `expand`: `payment`, `transaction.settlement` |

## `summarize_razorpay_resource`

The single analytical tool streams pages through a `Map` and returns aggregates instead of raw rows.

```json
{
  "resource": "payments",
  "from": "last_30_days",
  "group_by": ["method", "status"],
  "time_bucket": "day",
  "metrics": ["count", "sum:amount", "avg:amount", "max:amount", "sum:fee"],
  "where": { "currency": "INR" },
  "pushdownParams": { "expand": ["card"] },
  "maxPages": 20,
  "pageSize": 100
}
```

### Inputs

| Field | Behavior |
| --- | --- |
| `resource` | `payments`, `orders`, `refunds`, `settlements`, `settlement_recon`, `subscriptions`, `invoices`, `disputes`, `customers` |
| `from` / `to` | Same formats as list tools; defaults to the last 30 days with a warning |
| `year` / `month` / `day` | Required (`year` + `month`) for `settlement_recon`; iterates one day at a time when `day` is omitted |
| `group_by` | Up to 3 fields; nested dotted paths supported; PII fields are masked in keys |
| `time_bucket` | `hour`, `day`, `week`, `month` in UTC, derived from `created_at`, `settled_at`, `paid_at`, or `date` |
| `metrics` | `count`, `sum/avg/min/max:amount`, `sum:fee`, `sum:tax`, `sum:credit`, `sum:debit`; default `["count", "sum:amount"]` |
| `where` | Transient exact or array match filters applied per item after pushdown filters |
| `pushdownParams` | Endpoint-native filters when safe (`authorized`, `receipt`, `plan_id`, `payment_id`, `customer_id`, `subscription_id`, `type`, `expand`); unsupported keys become `where` filters |
| `maxPages` | Default 20, hard ceiling 50; `truncated: true` when reached |
| `pageSize` | Default 100 (1,000 for recon); clamped to endpoint limits |

### Output

Each item in `items` is a bucket: `{ key, metrics, records }`. `meta` additionally carries `totals`, `resource`, `groupBy`, `timeBucket`, `metrics`, `scannedCount`, `matchedCount`, `truncated`, `pagesProcessed`, `maxPages`, `pageSize`, and `appliedWindow`/`appliedPeriod`. Money metrics include `<metric>_major` display companions in the accumulator's currency (fallback `INR`).

Raw rows, ids, emails, card tokens, and page arrays are never returned or retained by the summarizer.
