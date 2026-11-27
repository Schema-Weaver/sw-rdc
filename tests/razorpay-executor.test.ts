import { describe, expect, it, vi } from 'vitest';
import { executeRazorpayTool } from '../src/providers/razorpay/executor.js';
import type { ConnectorExecutionSpan } from '../src/types.js';

const AUTH = { type: 'api_key' as const, keyId: 'rzp_test_id', keySecret: 'secret' };
const NOW = new Date('2026-11-26T13:45:30.000Z');

function json(body: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function collection(items: Record<string, unknown>[]) {
  return { entity: 'collection', count: items.length, items };
}

describe('executeRazorpayTool', () => {
  it('rejects unknown tools and invalid arguments without making requests', async () => {
    const fetchImpl = vi.fn(async () => json({ ok: true }));
    await expect(
      executeRazorpayTool({
        toolName: 'delete_payment',
        args: {},
        auth: AUTH,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    await expect(
      executeRazorpayTool({
        toolName: 'fetch_payment',
        args: { payment_id: 'https://evil.com' },
        auth: AUTH,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    await expect(
      executeRazorpayTool({
        toolName: 'fetch_payment',
        args: { payment_id: 'pay_ABC', unexpected: true },
        auth: AUTH,
        fetchImpl,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('executes a single-resource tool, enriches money, and masks PII', async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        id: 'pay_ABC123',
        entity: 'payment',
        amount: 50_000,
        fee: 1_250,
        currency: 'INR',
        email: 'vivek@example.com',
        contact: '9876543210',
        card: {
          entity: 'card',
          network: 'Visa',
          last4: '1111',
          token: 'tok_secret',
          fingerprint: 'fp_secret',
        },
      }),
    );
    const result = await executeRazorpayTool({
      toolName: 'fetch_payment',
      args: { payment_id: 'pay_ABC123', expand: ['card'] },
      auth: AUTH,
      fetchImpl,
    });

    expect(result.ok).toBe(true);
    expect(result.provider).toBe('razorpay');
    expect(result.tool).toBe('fetch_payment');
    expect(result.count).toBe(1);
    expect(result.count).toBe(1);
    expect(result.currencyDefault).toBe('INR');
    expect(result.items[0]).toMatchObject({
      id: 'pay_ABC123',
      amount: 50_000,
      amount_major: 500,
      fee_major: 12.5,
      email_masked: 'v***@example.com',
      contact_masked: '******3210',
    });
    expect(result.items[0].email).toBeUndefined();
    expect((result.items[0].card as Record<string, unknown>).token).toBeUndefined();
    const firstCall = fetchImpl.mock.calls[0] as unknown as [URL];
    expect(String(firstCall[0])).toBe(
      'https://api.razorpay.com/v1/payments/pay_ABC123?expand%5B%5D=card',
    );
    expect(result.meta.apiCalls).toBe(1);
  });

  it('returns list results with pagination hints and post-filters', async () => {
    const fetchImpl = vi.fn(async () =>
      json(
        collection([
          { id: 'pay_1', amount: 100, status: 'captured', currency: 'INR' },
          { id: 'pay_2', amount: 200, status: 'failed', currency: 'INR' },
        ]),
      ),
    );
    const result = await executeRazorpayTool({
      toolName: 'fetch_all_payments',
      args: {
        from: '2026-10-18',
        to: '2026-10-18',
        count: 2,
        skip: 0,
        status: 'captured',
        fields: ['amount', 'status'],
      },
      auth: AUTH,
      fetchImpl,
      now: NOW,
    });

    expect(result.count).toBe(1);
    expect(result.hasMore).toBe(true);
    expect(result.nextSkip).toBe(2);
    expect(result.items).toEqual([
      {
        id: 'pay_1',
        amount: 100,
        amount_major: 1,
        status: 'captured',
        currency: 'INR',
      },
    ]);
    expect(result.meta.appliedWindow).toEqual({
      from: Math.floor(Date.UTC(2026, 9, 18) / 1000),
      to: Math.floor(Date.UTC(2026, 9, 18) / 1000) + 86_399,
    });
    expect(result.meta.scannedCount).toBe(2);
  });

  it('sanitizes card details even when the raw endpoint returns secrets', async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        id: 'card_ABC',
        entity: 'card',
        network: 'Visa',
        type: 'credit',
        issuer: 'HDFC',
        last4: '4242',
        token: 'tok_secret',
        fingerprint: 'fp_secret',
        card_number: '4111111111111111',
      }),
    );
    const result = await executeRazorpayTool({
      toolName: 'fetch_payment_card_details',
      args: { payment_id: 'pay_ABC123' },
      auth: AUTH,
      fetchImpl,
    });
    expect(Object.keys(result.items[0]).sort()).toEqual([
      'entity',
      'issuer',
      'last4',
      'network',
      'type',
    ]);
  });

  it('serves deep skips by scanning a bounded window and records warnings', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('skip=0')) {
        return json(
          collection(
            Array.from({ length: 100 }, (_, index) => ({
              id: `pay_${index}`,
              amount: 100,
              created_at: 1_000 - index,
            })),
          ),
        );
      }
      return json(collection([]));
    });
    const result = await executeRazorpayTool({
      toolName: 'fetch_all_payments',
      args: {
        from: 1,
        to: 1_000,
        count: 10,
        skip: 1_000,
      },
      auth: AUTH,
      fetchImpl,
      now: NOW,
    });

    expect(result.count).toBe(0);
    expect(result.meta.warnings.some((warning) => warning.includes('Deep skip=1000'))).toBe(true);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((url) => !url.includes('skip=1000'))).toBe(true);
    expect(result.meta.scannedCount).toBeGreaterThan(0);
  });

  it('streams aggregate results with totals and metrics', async () => {
    const fetchImpl = vi.fn(async () =>
      json(
        collection([
          {
            id: 'pay_1',
            method: 'upi',
            amount: 50_000,
            currency: 'INR',
            created_at: 1_000,
          },
          {
            id: 'pay_2',
            method: 'card',
            amount: 30_000,
            currency: 'INR',
            created_at: 900,
          },
        ]),
      ),
    );
    const result = await executeRazorpayTool({
      toolName: 'summarize_razorpay_resource',
      args: {
        resource: 'payments',
        from: 100,
        to: 2_000,
        group_by: ['method'],
        metrics: ['count', 'sum:amount'],
      },
      auth: AUTH,
      fetchImpl,
      now: NOW,
    });

    expect(result.count).toBe(2);
    expect(result.meta.scannedCount).toBe(2);
    expect(result.meta.matchedCount).toBe(2);
    expect(result.meta.totals).toMatchObject({
      count: 2,
      'sum:amount': 80_000,
      'sum:amount_major': 800,
    });
    expect(result.items.every((item) => !('id' in item))).toBe(true);
  });

  it('applies summarize pushdown filters and transient where filters', async () => {
    const fetchImpl = vi.fn(async () =>
      json(
        collection([
          {
            id: 'pay_1',
            amount: 100,
            method: 'upi',
            status: 'captured',
            created_at: 1_000,
          },
          {
            id: 'pay_2',
            amount: 200,
            method: 'card',
            status: 'failed',
            created_at: 900,
          },
        ]),
      ),
    );
    await executeRazorpayTool({
      toolName: 'summarize_razorpay_resource',
      args: {
        resource: 'payments',
        from: 100,
        to: 2_000,
        pushdownParams: { expand: ['card'], status: 'captured' },
        where: { method: 'upi' },
        metrics: ['count', 'sum:amount'],
      },
      auth: AUTH,
      fetchImpl,
      now: NOW,
    });

    const firstCall = fetchImpl.mock.calls[0] as unknown as [URL];
    const url = String(firstCall[0]);
    expect(url).toContain('expand%5B%5D=card');
    expect(url).not.toContain('status=captured');
  });

  it('emits sanitized spans in finally for success and failure', async () => {
    const spans: ConnectorExecutionSpan[] = [];
    const fetchImpl = vi.fn(async () => json(collection([{ id: 'pay_1', amount: 100 }])));
    await executeRazorpayTool({
      toolName: 'fetch_all_payments',
      args: { count: 1 },
      auth: AUTH,
      fetchImpl,
      caller: 'ai_agent',
      queryIntent: 'payments for vivek@example.com using sk_test_hunter2',
      onExecutionEvent: (span) => {
        spans.push(span);
      },
    });
    expect(spans).toHaveLength(1);
    expect(spans[0].status).toBe('success');
    expect(spans[0].caller).toBe('ai_agent');
    expect(spans[0].apiCalls).toBe(1);
    expect(spans[0].sanitizedParams).toEqual({ count: 1 });
    expect(spans[0].queryIntent).not.toContain('vivek@example.com');
    expect(spans[0].queryIntent).not.toContain('sk_test_hunter2');
    expect(spans[0].endpoints.every((endpoint) => !endpoint.includes('hunter2'))).toBe(true);

    await expect(
      executeRazorpayTool({
        toolName: 'fetch_payment',
        args: { payment_id: 'pay_ABC' },
        auth: AUTH,
        fetchImpl: async () => json({ error: 'rate limited' }, 429, {
          'Retry-After': '0',
        }),
        maxAttempts: 1,
        onExecutionEvent: (span) => {
          spans.push(span);
        },
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(spans).toHaveLength(2);
    expect(spans[1].status).toBe('rate_limited');
    expect(spans[1].errorMessage).toBeTruthy();
  });

  it('never lets a failing telemetry callback break the query', async () => {
    const fetchImpl = vi.fn(async () => json({ id: 'pay_ABC', amount: 100 }));
    const result = await executeRazorpayTool({
      toolName: 'fetch_payment',
      args: { payment_id: 'pay_ABC' },
      auth: AUTH,
      fetchImpl,
      onExecutionEvent: () => {
        throw new Error('logger offline');
      },
    });
    expect(result.ok).toBe(true);
    expect(result.count).toBe(1);
  });
});
