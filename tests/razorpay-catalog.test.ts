import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ALL_RAZORPAY_TOOL_SPECS,
  RAZORPAY_AGGREGATE_TOOLS,
  RAZORPAY_TOOL_NAMES,
  RAZORPAY_TOOLS,
  assertKnownTool,
  extractCollection,
  getRazorpayToolMetadata,
  getRazorpayToolSpec,
  listRazorpayTools,
  schemaToJsonSchema,
  summarizeRazorpayResourceSchema,
} from '../src/providers/razorpay/catalog.js';
import { ConnectorError } from '../src/errors.js';

const NOW = new Date('2026-11-26T13:45:30.000Z');
const CONTEXT = { now: NOW };

describe('razorpay catalog', () => {
  it('exposes exactly the 33 documented read-only tools', () => {
    expect(RAZORPAY_TOOLS).toHaveLength(32);
    expect(RAZORPAY_AGGREGATE_TOOLS).toHaveLength(1);
    expect(ALL_RAZORPAY_TOOL_SPECS).toHaveLength(33);
    expect(RAZORPAY_TOOL_NAMES.size).toBe(33);
    expect(RAZORPAY_TOOL_NAMES).toContain('summarize_razorpay_resource');
    expect(RAZORPAY_TOOL_NAMES).not.toContain('create_refund');
    expect(RAZORPAY_TOOL_NAMES).not.toContain('capture_payment');
  });

  it('returns complete serializable metadata with JSON schemas', () => {
    const tools = listRazorpayTools();
    expect(tools).toHaveLength(33);
    for (const tool of tools) {
      expect(tool.readOnly).toBe(true);
      expect(tool.name).toBeTruthy();
      expect(tool.title).toBeTruthy();
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema).toMatchObject({ type: 'object' });
      expect(tool.inputSchema.properties).toBeDefined();
    }
    const payments = tools.find((tool) => tool.name === 'fetch_all_payments');
    expect(payments?.category).toBe('payments');
    expect(payments?.kind).toBe('list');
    expect(
      (payments?.inputSchema.properties as Record<string, unknown>).count,
    ).toBeDefined();
  });

  it('validates IDs, pagination, expand flags, and recon limits', () => {
    const payment = getRazorpayToolSpec('fetch_payment');
    expect(payment?.schema.safeParse({ payment_id: 'pay_ABC123' }).success).toBe(
      true,
    );
    expect(payment?.schema.safeParse({ payment_id: 'https://evil.com' }).success).toBe(
      false,
    );

    const allPayments = getRazorpayToolSpec('fetch_all_payments');
    expect(
      allPayments?.schema.safeParse({ count: 101 }).success,
    ).toBe(false);
    expect(allPayments?.schema.safeParse({ count: 100, skip: 0 }).success).toBe(
      true,
    );
    expect(
      allPayments?.schema.safeParse({ expand: ['card', 'emi'] }).success,
    ).toBe(true);
    expect(
      allPayments?.schema.safeParse({ expand: ['bank_account'] }).success,
    ).toBe(false);

    const recon = getRazorpayToolSpec('fetch_settlement_recon_details');
    expect(recon?.schema.safeParse({ year: 2026, month: 11, count: 1000 }).success).toBe(
      true,
    );
    expect(recon?.schema.safeParse({ year: 2026, month: 11, count: 1001 }).success).toBe(
      false,
    );
    expect(recon?.schema.safeParse({ year: 2026, month: 13 }).success).toBe(
      false,
    );
  });

  it('rejects unknown keys when schemas are made strict', () => {
    const spec = getRazorpayToolSpec('fetch_payment');
    expect(spec).toBeDefined();
    const strict = spec!.schema.strict();
    expect(strict.safeParse({ payment_id: 'pay_ABC', url: 'http://evil' }).success).toBe(
      false,
    );
  });

  it('builds fixed API paths and normalized query parameters', () => {
    const payment = getRazorpayToolSpec('fetch_payment')!;
    expect(
      payment.buildRequest(
        { payment_id: 'pay_ABC123', expand: ['card', 'offers'] },
        CONTEXT,
      ),
    ).toEqual({
      path: '/payments/pay_ABC123',
      params: { 'expand[]': ['card', 'offers'] },
    });

    const allPayments = getRazorpayToolSpec('fetch_all_payments')!;
    const plan = allPayments.buildRequest(
      {
        from: '2026-10-18',
        to: '2026-10-18',
        count: 50,
        skip: 10,
        status: 'captured',
        method: 'upi',
      },
      CONTEXT,
    );
    expect(plan.path).toBe('/payments');
    expect(plan.params.from).toBe(Math.floor(Date.UTC(2026, 9, 18) / 1000));
    expect(plan.params.to).toBe(
      Math.floor(Date.UTC(2026, 9, 18) / 1000) + 86_399,
    );
    expect(plan.params.count).toBe(50);
    expect(plan.params.skip).toBe(10);
    expect(plan.appliedWindow).toEqual({
      from: plan.params.from,
      to: plan.params.to,
    });
    expect(plan.postFilter).toBeDefined();
    expect(plan.postFilter!({ status: 'captured', method: 'upi' })).toBe(true);
    expect(plan.postFilter!({ status: 'failed', method: 'upi' })).toBe(false);

    const orders = getRazorpayToolSpec('fetch_all_orders')!;
    const orderPlan = orders.buildRequest(
      { authorized: true, receipt: 'order-1', count: 10, skip: 0 },
      CONTEXT,
    );
    expect(orderPlan.params).toMatchObject({
      authorized: 1,
      receipt: 'order-1',
      count: 10,
      skip: 0,
    });

    const recon = getRazorpayToolSpec('fetch_settlement_recon_details')!;
    expect(
      recon.buildRequest({ year: 2026, month: 11, day: 26, count: 1000 }, CONTEXT),
    ).toMatchObject({
      path: '/settlements/recon/combined',
      params: { year: 2026, month: 11, day: 26, count: 1000 },
      appliedPeriod: { year: 2026, month: 11, day: 26 },
    });

    const payouts = getRazorpayToolSpec('fetch_all_payouts')!;
    expect(
      payouts.buildRequest(
        { account_number: '1234567890', count: 10, skip: 0 },
        CONTEXT,
      ).params.account_number,
    ).toBe('1234567890');
  });

  it('validates the summarize tool schema', () => {
    expect(
      summarizeRazorpayResourceSchema.safeParse({
        resource: 'payments',
        group_by: ['method', 'status'],
        metrics: ['count', 'sum:amount'],
        time_bucket: 'day',
      }).success,
    ).toBe(true);
    expect(
      summarizeRazorpayResourceSchema.safeParse({
        resource: 'payments',
        group_by: ['a', 'b', 'c', 'd'],
      }).success,
    ).toBe(false);
    expect(
      summarizeRazorpayResourceSchema.safeParse({
        resource: 'unknown',
      }).success,
    ).toBe(false);
    expect(
      summarizeRazorpayResourceSchema.safeParse({
        resource: 'payments',
        metrics: ['sum:password'],
      }).success,
    ).toBe(false);
    expect(
      summarizeRazorpayResourceSchema.safeParse({ resource: 'payments' }).data
        ?.maxPages,
    ).toBe(20);
  });

  it('extracts collections without mistaking expanded arrays for the root', () => {
    expect(
      extractCollection({
        entity: 'collection',
        count: 2,
        items: [{ id: 'pay_1' }, { id: 'pay_2' }],
      }),
    ).toEqual({
      items: [{ id: 'pay_1' }, { id: 'pay_2' }],
      rawCount: 2,
    });
    expect(extractCollection([{ id: 'pay_1' }, 'ignore'])).toEqual({
      items: [{ id: 'pay_1' }],
      rawCount: 1,
    });
    expect(extractCollection({ id: 'pay_1', entity: 'payment' })).toEqual({
      items: [{ id: 'pay_1', entity: 'payment' }],
      rawCount: 1,
    });
  });

  it('resolves metadata and rejects unknown tools', () => {
    expect(getRazorpayToolMetadata('fetch_order')?.title).toBe('Fetch order');
    expect(getRazorpayToolSpec('summarize_razorpay_resource')).toBeUndefined();
    expect(() => assertKnownTool('delete_payment')).toThrow(ConnectorError);
    expect(() => assertKnownTool('fetch_payment')).not.toThrow();
    expect(
      schemaToJsonSchema(z.object({ id: z.string() })),
    ).toMatchObject({ type: 'object', properties: { id: { type: 'string' } } });
  });
});
