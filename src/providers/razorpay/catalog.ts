/**
 * Razorpay read-only tool catalog.
 *
 * Every schema is strict Zod. Paths are fixed by the catalog; no tool accepts
 * a raw URL. Mutating Razorpay endpoints are intentionally absent.
 */

import { z } from 'zod';
import type {
  AppliedPeriod,
  AppliedWindow,
  RazorpayToolCategory,
  RazorpayToolKind,
  ToolMetadata,
} from '../../types.js';
import { resolveTimeRange } from '../../core/dates.js';
import { ConnectorError } from '../../errors.js';

export interface BuildRequestContext {
  now: Date;
}

export interface RequestPlan {
  path: string;
  params: Record<string, unknown>;
  fields?: string[];
  postFilter?: (item: Record<string, unknown>) => boolean;
  appliedWindow?: AppliedWindow | null;
  appliedPeriod?: AppliedPeriod | null;
  warnings?: string[];
}

export type RazorpayToolSchema = z.ZodObject<z.ZodRawShape>;

export interface RazorpayToolSpec {
  name: string;
  title: string;
  description: string;
  category: RazorpayToolCategory;
  kind: Exclude<RazorpayToolKind, 'aggregate'>;
  schema: RazorpayToolSchema;
  buildRequest: (
    args: Record<string, any>,
    context: BuildRequestContext,
  ) => RequestPlan;
}

export interface RazorpayAggregateToolSpec {
  name: string;
  title: string;
  description: string;
  category: 'analytics';
  kind: 'aggregate';
  schema: RazorpayToolSchema;
}

const READ_ONLY_NOTE =
  'Read-only Razorpay API call. Amounts remain in minor units (paise for INR).';

const EXPAND_PAYMENT = ['card', 'emi', 'offers'] as const;
const EXPAND_ORDER = [
  'payments',
  'payments.card',
  'transfers',
  'offers',
] as const;
const EXPAND_DISPUTE = ['payment', 'transaction.settlement'] as const;
const EXPAND_INSTANT_SETTLEMENT = ['ondemand_payouts'] as const;

const timeRangeShape = {
  from: z
    .union([z.string().min(1), z.number()])
    .optional()
    .describe(
      'Inclusive start time. Unix seconds, ISO date/datetime, or a preset such as last_7_days, last_30_days, last_90_days, this_month.',
    ),
  to: z
    .union([z.string().min(1), z.number()])
    .optional()
    .describe(
      'Inclusive end time. Unix seconds, ISO date/datetime, or a preset. Date-only values include the full UTC day.',
    ),
};

const fieldsShape = {
  fields: z
    .array(z.string().min(1).max(100))
    .max(100)
    .optional()
    .describe(
      'Optional response field projection to reduce token payload size. `id` is always retained when present.',
    ),
};

function paginationShape(max = 100, defaultCount = 25) {
  return {
    count: z.coerce
      .number()
      .int()
      .min(1)
      .max(max)
      .default(defaultCount)
      .describe(`Number of records to return (1-${max}).`),
    skip: z.coerce
      .number()
      .int()
      .min(0)
      .default(0)
      .describe('Number of records to skip.'),
  };
}

function commonShape(max = 100, defaultCount = 25) {
  return {
    ...timeRangeShape,
    ...paginationShape(max, defaultCount),
    ...fieldsShape,
  };
}

function idSchema(prefix: string, label: string) {
  return z
    .string()
    .trim()
    .regex(
      new RegExp(`^${prefix}_[A-Za-z0-9]+$`),
      `${label} must start with ${prefix}_ and contain only letters and digits.`,
    )
    .describe(label);
}

function optionalIdSchema(prefix: string, label: string) {
  return z
    .string()
    .trim()
    .regex(
      new RegExp(`^${prefix}_[A-Za-z0-9]+$`),
      `${label} must start with ${prefix}_ and contain only letters and digits.`,
    )
    .optional()
    .describe(label);
}

function expandShape<T extends readonly [string, ...string[]]>(values: T) {
  return {
    expand: z
      .array(z.enum(values))
      .max(values.length)
      .optional()
      .describe('Optional Razorpay expand[] flags.'),
  };
}

function flagSchema(description: string) {
  return z
    .union([z.boolean(), z.coerce.number().int().min(0).max(1)])
    .optional()
    .describe(description);
}

function compactParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    output[key] = value;
  }
  return output;
}

function buildCommon(
  args: Record<string, any>,
  context: BuildRequestContext,
): {
  params: Record<string, unknown>;
  appliedWindow: AppliedWindow | null;
} {
  const range = resolveTimeRange({
    from: args.from,
    to: args.to,
    now: context.now,
  });
  const appliedWindow =
    range.from !== undefined || range.to !== undefined
      ? { from: range.from, to: range.to }
      : null;

  return {
    params: compactParams({
      from: range.from,
      to: range.to,
      count: args.count,
      skip: args.skip,
    }),
    appliedWindow,
  };
}

function withExpand(
  params: Record<string, unknown>,
  expand: unknown,
): void {
  if (Array.isArray(expand) && expand.length > 0) {
    params['expand[]'] = expand;
  }
}

function normalizeFlag(value: unknown): 0 | 1 | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === 0 || value === 1) return value;
  return undefined;
}

function paymentPostFilter(
  args: Record<string, any>,
): ((item: Record<string, unknown>) => boolean) | undefined {
  const status = typeof args.status === 'string' ? args.status : undefined;
  const method = typeof args.method === 'string' ? args.method : undefined;
  if (!status && !method) return undefined;
  return (item) =>
    (!status || item.status === status) &&
    (!method || item.method === method);
}

function plan(
  path: string,
  params: Record<string, unknown>,
  extra: Omit<RequestPlan, 'path' | 'params'> = {},
): RequestPlan {
  return { path, params, ...extra };
}

function idPath(value: string): string {
  return encodeURIComponent(value);
}

/* -------------------------------------------------------------------------- */
/* Payments                                                                   */
/* -------------------------------------------------------------------------- */

const fetchPayment: RazorpayToolSpec = {
  name: 'fetch_payment',
  title: 'Fetch payment',
  description: `Retrieve one Razorpay payment by id. ${READ_ONLY_NOTE}`,
  category: 'payments',
  kind: 'single',
  schema: z.object({
    payment_id: idSchema('pay', 'Payment id, e.g. pay_...'),
    ...expandShape(EXPAND_PAYMENT),
  }),
  buildRequest: (args) => {
    const params: Record<string, unknown> = {};
    withExpand(params, args.expand);
    return plan(`/payments/${idPath(args.payment_id)}`, params);
  },
};

const fetchAllPayments: RazorpayToolSpec = {
  name: 'fetch_all_payments',
  title: 'Fetch all payments',
  description: `List Razorpay payments with time, pagination, status, method, and expand filters. ${READ_ONLY_NOTE}`,
  category: 'payments',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
    ...expandShape(EXPAND_PAYMENT),
    status: z
      .enum(['captured', 'authorized', 'failed', 'refunded', 'created'])
      .optional()
      .describe('Optional client-side status filter.'),
    method: z
      .enum(['upi', 'card', 'netbanking', 'wallet', 'emi'])
      .optional()
      .describe('Optional client-side payment method filter.'),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    withExpand(common.params, args.expand);
    return plan('/payments', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
      postFilter: paymentPostFilter(args),
    });
  },
};

const fetchPaymentCardDetails: RazorpayToolSpec = {
  name: 'fetch_payment_card_details',
  title: 'Fetch payment card details',
  description:
    'Retrieve safe card metadata for a card payment. Card tokens, fingerprints, and full card numbers are always stripped. Read-only Razorpay API call.',
  category: 'payments',
  kind: 'single',
  schema: z.object({
    payment_id: idSchema('pay', 'Payment id, e.g. pay_...'),
  }),
  buildRequest: (args) =>
    plan(`/payments/${idPath(args.payment_id)}/card`, {}),
};

/* -------------------------------------------------------------------------- */
/* Orders                                                                     */
/* -------------------------------------------------------------------------- */

const fetchOrder: RazorpayToolSpec = {
  name: 'fetch_order',
  title: 'Fetch order',
  description: `Retrieve one Razorpay order by id. ${READ_ONLY_NOTE}`,
  category: 'orders',
  kind: 'single',
  schema: z.object({
    order_id: idSchema('order', 'Order id, e.g. order_...'),
    ...expandShape(EXPAND_ORDER),
  }),
  buildRequest: (args) => {
    const params: Record<string, unknown> = {};
    withExpand(params, args.expand);
    return plan(`/orders/${idPath(args.order_id)}`, params);
  },
};

const fetchAllOrders: RazorpayToolSpec = {
  name: 'fetch_all_orders',
  title: 'Fetch all orders',
  description: `List Razorpay orders with time, pagination, authorization, receipt, and expand filters. ${READ_ONLY_NOTE}`,
  category: 'orders',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
    ...expandShape(EXPAND_ORDER),
    authorized: flagSchema(
      'Filter by payment authorization: true/1 for authorized, false/0 for unauthorized.',
    ),
    receipt: z
      .string()
      .trim()
      .max(40)
      .optional()
      .describe('Filter by receipt value (max 40 chars).'),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    withExpand(common.params, args.expand);
    const authorized = normalizeFlag(args.authorized);
    if (authorized !== undefined) common.params.authorized = authorized;
    if (args.receipt) common.params.receipt = args.receipt;
    return plan('/orders', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchOrderPayments: RazorpayToolSpec = {
  name: 'fetch_order_payments',
  title: 'Fetch order payments',
  description: `List all payments made for one Razorpay order. ${READ_ONLY_NOTE}`,
  category: 'orders',
  kind: 'list',
  schema: z.object({
    order_id: idSchema('order', 'Order id, e.g. order_...'),
  }),
  buildRequest: (args) =>
    plan(`/orders/${idPath(args.order_id)}/payments`, {}),
};

/* -------------------------------------------------------------------------- */
/* Refunds                                                                    */
/* -------------------------------------------------------------------------- */

const fetchRefund: RazorpayToolSpec = {
  name: 'fetch_refund',
  title: 'Fetch refund',
  description: `Retrieve one Razorpay refund by id. ${READ_ONLY_NOTE}`,
  category: 'refunds',
  kind: 'single',
  schema: z.object({
    refund_id: idSchema('rfnd', 'Refund id, e.g. rfnd_...'),
  }),
  buildRequest: (args) => plan(`/refunds/${idPath(args.refund_id)}`, {}),
};

const fetchAllRefunds: RazorpayToolSpec = {
  name: 'fetch_all_refunds',
  title: 'Fetch all refunds',
  description: `List Razorpay refunds with time and pagination filters. ${READ_ONLY_NOTE}`,
  category: 'refunds',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    return plan('/refunds', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchMultipleRefundsForPayment: RazorpayToolSpec = {
  name: 'fetch_multiple_refunds_for_payment',
  title: 'Fetch multiple refunds for a payment',
  description: `List refunds created for one payment. ${READ_ONLY_NOTE}`,
  category: 'refunds',
  kind: 'list',
  schema: z.object({
    payment_id: idSchema('pay', 'Payment id, e.g. pay_...'),
    ...timeRangeShape,
    ...paginationShape(),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    return plan(`/payments/${idPath(args.payment_id)}/refunds`, common.params, {
      appliedWindow: common.appliedWindow,
    });
  },
};

const fetchSpecificRefundForPayment: RazorpayToolSpec = {
  name: 'fetch_specific_refund_for_payment',
  title: 'Fetch specific refund for payment',
  description: `Retrieve one refund belonging to a specific payment. ${READ_ONLY_NOTE}`,
  category: 'refunds',
  kind: 'single',
  schema: z.object({
    payment_id: idSchema('pay', 'Payment id, e.g. pay_...'),
    refund_id: idSchema('rfnd', 'Refund id, e.g. rfnd_...'),
  }),
  buildRequest: (args) =>
    plan(
      `/payments/${idPath(args.payment_id)}/refunds/${idPath(args.refund_id)}`,
      {},
    ),
};

/* -------------------------------------------------------------------------- */
/* Settlements and payouts                                                    */
/* -------------------------------------------------------------------------- */

const fetchAllSettlements: RazorpayToolSpec = {
  name: 'fetch_all_settlements',
  title: 'Fetch all settlements',
  description: `List Razorpay settlements with time and pagination filters. ${READ_ONLY_NOTE}`,
  category: 'settlements',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    return plan('/settlements', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchSettlementWithId: RazorpayToolSpec = {
  name: 'fetch_settlement_with_id',
  title: 'Fetch settlement',
  description: `Retrieve one Razorpay settlement by id. ${READ_ONLY_NOTE}`,
  category: 'settlements',
  kind: 'single',
  schema: z.object({
    settlement_id: idSchema('setl', 'Settlement id, e.g. setl_...'),
  }),
  buildRequest: (args) =>
    plan(`/settlements/${idPath(args.settlement_id)}`, {}),
};

const fetchSettlementReconDetails: RazorpayToolSpec = {
  name: 'fetch_settlement_recon_details',
  title: 'Fetch settlement reconciliation details',
  description:
    'Fetch Razorpay combined settlement reconciliation records for a year/month/day. This endpoint supports count up to 1000. Read-only Razorpay API call.',
  category: 'settlements',
  kind: 'list',
  schema: z.object({
    year: z.coerce
      .number()
      .int()
      .min(2000)
      .max(2100)
      .describe('Reconciliation year, e.g. 2026.'),
    month: z.coerce
      .number()
      .int()
      .min(1)
      .max(12)
      .describe('Reconciliation month (1-12).'),
    day: z.coerce
      .number()
      .int()
      .min(1)
      .max(31)
      .optional()
      .describe('Optional reconciliation day (1-31).'),
    ...paginationShape(1000, 100),
  }),
  buildRequest: (args) =>
    plan(
      '/settlements/recon/combined',
      compactParams({
        year: args.year,
        month: args.month,
        day: args.day,
        count: args.count,
        skip: args.skip,
      }),
      {
        appliedPeriod: {
          year: args.year,
          month: args.month,
          day: args.day,
        },
      },
    ),
};

const fetchAllInstantSettlements: RazorpayToolSpec = {
  name: 'fetch_all_instant_settlements',
  title: 'Fetch all instant settlements',
  description: `List Razorpay instant settlements, optionally expanding payout details. ${READ_ONLY_NOTE}`,
  category: 'settlements',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
    ...expandShape(EXPAND_INSTANT_SETTLEMENT),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    withExpand(common.params, args.expand);
    return plan('/settlements/ondemand', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchInstantSettlementWithId: RazorpayToolSpec = {
  name: 'fetch_instant_settlement_with_id',
  title: 'Fetch instant settlement',
  description: `Retrieve one Razorpay instant settlement by id. ${READ_ONLY_NOTE}`,
  category: 'settlements',
  kind: 'single',
  schema: z.object({
    settlement_id: idSchema(
      'setlod',
      'Instant settlement id, e.g. setlod_...',
    ),
  }),
  buildRequest: (args) =>
    plan(`/settlements/ondemand/${idPath(args.settlement_id)}`, {}),
};

const fetchAllPayouts: RazorpayToolSpec = {
  name: 'fetch_all_payouts',
  title: 'Fetch all payouts',
  description:
    'List RazorpayX payouts for a bank account number. If RazorpayX is not enabled on the merchant account, Razorpay returns an upstream error that is surfaced cleanly. Read-only Razorpay API call.',
  category: 'settlements',
  kind: 'list',
  schema: z.object({
    account_number: z
      .string()
      .trim()
      .min(4)
      .max(64)
      .regex(
        /^[A-Za-z0-9_-]+$/,
        'account_number must contain only letters, digits, underscores, or hyphens.',
      )
      .describe('RazorpayX bank account number used for the payouts.'),
    ...timeRangeShape,
    ...paginationShape(),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    common.params.account_number = args.account_number;
    return plan('/payouts', common.params, {
      appliedWindow: common.appliedWindow,
    });
  },
};

const fetchPayoutById: RazorpayToolSpec = {
  name: 'fetch_payout_by_id',
  title: 'Fetch payout',
  description: `Retrieve one RazorpayX payout by id. ${READ_ONLY_NOTE}`,
  category: 'settlements',
  kind: 'single',
  schema: z.object({
    payout_id: idSchema('pout', 'Payout id, e.g. pout_...'),
  }),
  buildRequest: (args) => plan(`/payouts/${idPath(args.payout_id)}`, {}),
};

/* -------------------------------------------------------------------------- */
/* Payment links and QR codes                                                 */
/* -------------------------------------------------------------------------- */

const fetchAllPaymentLinks: RazorpayToolSpec = {
  name: 'fetch_all_payment_links',
  title: 'Fetch all payment links',
  description: `List Razorpay payment links with time, pagination, reference, payment, and UPI filters. ${READ_ONLY_NOTE}`,
  category: 'payment_links',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
    reference_id: z
      .string()
      .trim()
      .max(40)
      .optional()
      .describe('Filter by reference_id.'),
    payment_id: optionalIdSchema('pay', 'Filter by associated payment id.'),
    upi_link: flagSchema(
      'Filter link type: true/1 for UPI links, false/0 for standard links.',
    ),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    if (args.reference_id) common.params.reference_id = args.reference_id;
    if (args.payment_id) common.params.payment_id = args.payment_id;
    const upiLink = normalizeFlag(args.upi_link);
    if (upiLink !== undefined) common.params.upi_link = upiLink;
    return plan('/payment_links', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchPaymentLink: RazorpayToolSpec = {
  name: 'fetch_payment_link',
  title: 'Fetch payment link',
  description: `Retrieve one Razorpay payment link by id. ${READ_ONLY_NOTE}`,
  category: 'payment_links',
  kind: 'single',
  schema: z.object({
    payment_link_id: idSchema('plink', 'Payment link id, e.g. plink_...'),
  }),
  buildRequest: (args) =>
    plan(`/payment_links/${idPath(args.payment_link_id)}`, {}),
};

const fetchAllQrCodes: RazorpayToolSpec = {
  name: 'fetch_all_qr_codes',
  title: 'Fetch all QR codes',
  description: `List Razorpay QR codes with time and pagination filters. ${READ_ONLY_NOTE}`,
  category: 'qr_codes',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    return plan('/qr_codes', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchQrCode: RazorpayToolSpec = {
  name: 'fetch_qr_code',
  title: 'Fetch QR code',
  description: `Retrieve one Razorpay QR code by id. ${READ_ONLY_NOTE}`,
  category: 'qr_codes',
  kind: 'single',
  schema: z.object({
    qr_code_id: idSchema('qr', 'QR code id, e.g. qr_...'),
  }),
  buildRequest: (args) => plan(`/qr_codes/${idPath(args.qr_code_id)}`, {}),
};

const fetchPaymentsForQrCode: RazorpayToolSpec = {
  name: 'fetch_payments_for_qr_code',
  title: 'Fetch payments for QR code',
  description: `List payments made on one Razorpay QR code. ${READ_ONLY_NOTE}`,
  category: 'qr_codes',
  kind: 'list',
  schema: z.object({
    qr_code_id: idSchema('qr', 'QR code id, e.g. qr_...'),
    ...timeRangeShape,
    ...paginationShape(),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    return plan(`/qr_codes/${idPath(args.qr_code_id)}/payments`, common.params, {
      appliedWindow: common.appliedWindow,
    });
  },
};

/* -------------------------------------------------------------------------- */
/* Customers, subscriptions, plans, invoices, disputes                        */
/* -------------------------------------------------------------------------- */

const fetchAllCustomers: RazorpayToolSpec = {
  name: 'fetch_all_customers',
  title: 'Fetch all customers',
  description:
    'List Razorpay customers. Email and contact are masked by default as email_masked/contact_masked. Read-only Razorpay API call.',
  category: 'customers',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    return plan('/customers', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchCustomer: RazorpayToolSpec = {
  name: 'fetch_customer',
  title: 'Fetch customer',
  description:
    'Retrieve one Razorpay customer. Email and contact are masked by default. Read-only Razorpay API call.',
  category: 'customers',
  kind: 'single',
  schema: z.object({
    customer_id: idSchema('cust', 'Customer id, e.g. cust_...'),
  }),
  buildRequest: (args) => plan(`/customers/${idPath(args.customer_id)}`, {}),
};

const fetchAllSubscriptions: RazorpayToolSpec = {
  name: 'fetch_all_subscriptions',
  title: 'Fetch all subscriptions',
  description: `List Razorpay subscriptions with optional plan filter. ${READ_ONLY_NOTE}`,
  category: 'subscriptions',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
    plan_id: optionalIdSchema('plan', 'Filter by plan id.'),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    if (args.plan_id) common.params.plan_id = args.plan_id;
    return plan('/subscriptions', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchSubscription: RazorpayToolSpec = {
  name: 'fetch_subscription',
  title: 'Fetch subscription',
  description: `Retrieve one Razorpay subscription by id. ${READ_ONLY_NOTE}`,
  category: 'subscriptions',
  kind: 'single',
  schema: z.object({
    subscription_id: idSchema('sub', 'Subscription id, e.g. sub_...'),
  }),
  buildRequest: (args) =>
    plan(`/subscriptions/${idPath(args.subscription_id)}`, {}),
};

const fetchAllPlans: RazorpayToolSpec = {
  name: 'fetch_all_plans',
  title: 'Fetch all plans',
  description: `List Razorpay subscription plans. ${READ_ONLY_NOTE}`,
  category: 'subscriptions',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    return plan('/plans', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchPlan: RazorpayToolSpec = {
  name: 'fetch_plan',
  title: 'Fetch plan',
  description: `Retrieve one Razorpay subscription plan by id. ${READ_ONLY_NOTE}`,
  category: 'subscriptions',
  kind: 'single',
  schema: z.object({
    plan_id: idSchema('plan', 'Plan id, e.g. plan_...'),
  }),
  buildRequest: (args) => plan(`/plans/${idPath(args.plan_id)}`, {}),
};

const fetchAllInvoices: RazorpayToolSpec = {
  name: 'fetch_all_invoices',
  title: 'Fetch all invoices',
  description: `List Razorpay invoices with payment, customer, subscription, and type filters. ${READ_ONLY_NOTE}`,
  category: 'invoices',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
    payment_id: optionalIdSchema('pay', 'Filter by payment id.'),
    customer_id: optionalIdSchema('cust', 'Filter by customer id.'),
    subscription_id: optionalIdSchema('sub', 'Filter by subscription id.'),
    type: z
      .enum(['invoice', 'link'])
      .optional()
      .describe('Invoice type filter.'),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    if (args.payment_id) common.params.payment_id = args.payment_id;
    if (args.customer_id) common.params.customer_id = args.customer_id;
    if (args.subscription_id) {
      common.params.subscription_id = args.subscription_id;
    }
    if (args.type) common.params.type = args.type;
    return plan('/invoices', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchInvoice: RazorpayToolSpec = {
  name: 'fetch_invoice',
  title: 'Fetch invoice',
  description: `Retrieve one Razorpay invoice by id. ${READ_ONLY_NOTE}`,
  category: 'invoices',
  kind: 'single',
  schema: z.object({
    invoice_id: idSchema('inv', 'Invoice id, e.g. inv_...'),
  }),
  buildRequest: (args) => plan(`/invoices/${idPath(args.invoice_id)}`, {}),
};

const fetchAllDisputes: RazorpayToolSpec = {
  name: 'fetch_all_disputes',
  title: 'Fetch all disputes',
  description: `List Razorpay disputes with time and pagination filters. ${READ_ONLY_NOTE}`,
  category: 'disputes',
  kind: 'list',
  schema: z.object({
    ...commonShape(),
  }),
  buildRequest: (args, context) => {
    const common = buildCommon(args, context);
    return plan('/disputes', common.params, {
      appliedWindow: common.appliedWindow,
      fields: args.fields,
    });
  },
};

const fetchDispute: RazorpayToolSpec = {
  name: 'fetch_dispute',
  title: 'Fetch dispute',
  description: `Retrieve one Razorpay dispute by id. ${READ_ONLY_NOTE}`,
  category: 'disputes',
  kind: 'single',
  schema: z.object({
    dispute_id: idSchema('disp', 'Dispute id, e.g. disp_...'),
    ...expandShape(EXPAND_DISPUTE),
  }),
  buildRequest: (args) => {
    const params: Record<string, unknown> = {};
    withExpand(params, args.expand);
    return plan(`/disputes/${idPath(args.dispute_id)}`, params);
  },
};

/* -------------------------------------------------------------------------- */
/* Streaming analytical rollup                                                */
/* -------------------------------------------------------------------------- */

const filterValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.union([z.string(), z.number()])),
]);

export const SUMMARIZE_RAZORPAY_RESOURCE = 'summarize_razorpay_resource';

export const summarizeRazorpayResourceSchema = z.object({
  resource: z
    .enum([
      'payments',
      'orders',
      'refunds',
      'settlements',
      'settlement_recon',
      'subscriptions',
      'invoices',
      'disputes',
      'customers',
    ])
    .describe('Razorpay resource to stream and aggregate.'),
  from: timeRangeShape.from,
  to: timeRangeShape.to,
  year: z.coerce
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe('Required with month for settlement_recon.'),
  month: z.coerce
    .number()
    .int()
    .min(1)
    .max(12)
    .optional()
    .describe('Required with year for settlement_recon.'),
  day: z.coerce
    .number()
    .int()
    .min(1)
    .max(31)
    .optional()
    .describe('Optional day for settlement_recon.'),
  pushdownParams: z
    .record(z.string(), filterValueSchema)
    .optional()
    .describe(
      'Endpoint-native filters such as authorized, plan_id, customer_id, subscription_id, or type. Unsupported keys become transient where filters.',
    ),
  where: z
    .record(z.string(), filterValueSchema)
    .optional()
    .describe(
      'Transient exact/array match filters applied per item, e.g. { "status": ["captured", "failed"] }.',
    ),
  group_by: z
    .array(z.string().min(1).max(100))
    .max(3)
    .optional()
    .describe('Up to 3 item fields to group by, e.g. ["method", "status"].'),
  time_bucket: z
    .enum(['hour', 'day', 'week', 'month'])
    .optional()
    .describe('Optional UTC time bucket derived from created_at/settled_at.'),
  metrics: z
    .array(
      z.enum([
        'count',
        'sum:amount',
        'avg:amount',
        'min:amount',
        'max:amount',
        'sum:fee',
        'sum:tax',
        'sum:credit',
        'sum:debit',
      ]),
    )
    .min(1)
    .max(10)
    .optional()
    .describe('Aggregate metrics. Defaults to count and sum:amount.'),
  maxPages: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe('Hard page ceiling (max 50) to protect Razorpay rate limits.'),
  pageSize: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe(
      'Records per page. Defaults to 100 for standard endpoints and 1000 for settlement_recon.',
    ),
});

export type SummarizeRazorpayResourceArgs = z.infer<
  typeof summarizeRazorpayResourceSchema
>;

const summarizeTool: RazorpayAggregateToolSpec = {
  name: SUMMARIZE_RAZORPAY_RESOURCE,
  title: 'Summarize Razorpay resource',
  description:
    'Stream Razorpay pages, aggregate them in memory, and return grouped counts/sums/min/max without storing or returning raw transaction rows. Supports payments, orders, refunds, settlements, settlement reconciliation, subscriptions, invoices, disputes, and customers.',
  category: 'analytics',
  kind: 'aggregate',
  schema: summarizeRazorpayResourceSchema,
};

/* -------------------------------------------------------------------------- */
/* Exports                                                                    */
/* -------------------------------------------------------------------------- */

export const RAZORPAY_TOOLS: readonly RazorpayToolSpec[] = [
  fetchPayment,
  fetchAllPayments,
  fetchPaymentCardDetails,
  fetchOrder,
  fetchAllOrders,
  fetchOrderPayments,
  fetchRefund,
  fetchAllRefunds,
  fetchMultipleRefundsForPayment,
  fetchSpecificRefundForPayment,
  fetchAllSettlements,
  fetchSettlementWithId,
  fetchSettlementReconDetails,
  fetchAllInstantSettlements,
  fetchInstantSettlementWithId,
  fetchAllPayouts,
  fetchPayoutById,
  fetchAllPaymentLinks,
  fetchPaymentLink,
  fetchAllQrCodes,
  fetchQrCode,
  fetchPaymentsForQrCode,
  fetchAllCustomers,
  fetchCustomer,
  fetchAllSubscriptions,
  fetchSubscription,
  fetchAllPlans,
  fetchPlan,
  fetchAllInvoices,
  fetchInvoice,
  fetchAllDisputes,
  fetchDispute,
];

export const RAZORPAY_AGGREGATE_TOOLS: readonly RazorpayAggregateToolSpec[] = [
  summarizeTool,
];

export const ALL_RAZORPAY_TOOL_SPECS: ReadonlyArray<
  RazorpayToolSpec | RazorpayAggregateToolSpec
> = [...RAZORPAY_TOOLS, ...RAZORPAY_AGGREGATE_TOOLS];

export const RAZORPAY_TOOL_NAMES: ReadonlySet<string> = new Set(
  ALL_RAZORPAY_TOOL_SPECS.map((tool) => tool.name),
);

export function getRazorpayToolSpec(
  name: string,
): RazorpayToolSpec | undefined {
  return RAZORPAY_TOOLS.find((tool) => tool.name === name);
}

export function getRazorpayToolMetadata(
  name: string,
): RazorpayToolSpec | RazorpayAggregateToolSpec | undefined {
  return ALL_RAZORPAY_TOOL_SPECS.find((tool) => tool.name === name);
}

export interface ExtractedCollection {
  items: Record<string, unknown>[];
  rawCount: number;
}

const COLLECTION_KEYS = [
  'items',
  'payments',
  'orders',
  'refunds',
  'settlements',
  'payouts',
  'payment_links',
  'qr_codes',
  'customers',
  'subscriptions',
  'plans',
  'invoices',
  'disputes',
  'transactions',
  'data',
] as const;

/**
 * Extract an array of records from a Razorpay response. Single-resource
 * responses are wrapped in a one-item array.
 */
export function extractCollection(
  response: unknown,
): ExtractedCollection {
  if (Array.isArray(response)) {
    const items = response.filter(isRecord);
    return { items, rawCount: items.length };
  }

  if (!isRecord(response)) {
    return { items: [], rawCount: 0 };
  }

  for (const key of COLLECTION_KEYS) {
    const candidate = response[key];
    if (Array.isArray(candidate)) {
      const items = candidate.filter(isRecord);
      const count =
        typeof response.count === 'number' ? response.count : items.length;
      return { items, rawCount: count };
    }
  }

  if (typeof response.id === 'string' || typeof response.entity === 'string') {
    return { items: [response], rawCount: 1 };
  }

  return { items: [], rawCount: 0 };
}

export function schemaToJsonSchema(
  schema: z.ZodType,
): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
  }) as Record<string, unknown>;
}

/**
 * Public, serializable metadata for every read-only tool. This is what the
 * MCP server, dashboard, and `list_razorpay_tools` AI helper consume.
 */
export function listRazorpayTools(): ToolMetadata[] {
  return ALL_RAZORPAY_TOOL_SPECS.map((spec) => ({
    name: spec.name,
    title: spec.title,
    description: spec.description,
    category: spec.category,
    kind: spec.kind,
    readOnly: true,
    inputSchema: schemaToJsonSchema(spec.schema),
  }));
}

export function assertKnownTool(name: string): void {
  if (!RAZORPAY_TOOL_NAMES.has(name)) {
    throw new ConnectorError(
      'INVALID_ARGS',
      `Unknown Razorpay tool: ${name}. Use listRazorpayTools() to inspect the read-only catalog.`,
      { details: { tool: name } },
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
