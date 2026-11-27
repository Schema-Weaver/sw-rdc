import { describe, expect, it } from 'vitest';
import {
  extractItemTimestamp,
  summarizeResource,
} from '../src/providers/razorpay/summarizer.js';
import type { ReconPageRequest } from '../src/providers/razorpay/paginator.js';
import { ConnectorError } from '../src/errors.js';

const NOW = new Date('2026-11-26T13:45:30.000Z');
const BASE = Math.floor(Date.UTC(2026, 10, 20) / 1000);

type Item = Record<string, unknown>;

describe('summarizeResource', () => {
  it('defaults to the last 30 days and exposes the applied window', async () => {
    const result = await summarizeResource({
      resource: 'payments',
      now: NOW,
      fetchPage: async () => ({ items: [], rawCount: 0 }),
    });
    expect(result.appliedWindow?.from).toBe(
      Math.floor(NOW.getTime() / 1000) - 30 * 86_400,
    );
    expect(result.appliedWindow?.to).toBe(Math.floor(NOW.getTime() / 1000));
    expect(result.warnings).toContain(
      'No time range supplied; defaulted to the last 30 days.',
    );
    expect(result.metrics).toEqual(['count', 'sum:amount']);
    expect(result.maxPages).toBe(20);
    expect(result.pageSize).toBe(100);
    expect(result.totals).toEqual({
      count: 0,
      'sum:amount': null,
    });
  });

  it('rolls up grouped metrics without retaining raw records', async () => {
    const items: Item[] = [
      {
        id: 'pay_1',
        method: 'upi',
        amount: 50_000,
        fee: 1_000,
        currency: 'INR',
        created_at: BASE + 100,
      },
      {
        id: 'pay_2',
        method: 'upi',
        amount: 30_000,
        fee: 500,
        currency: 'INR',
        created_at: BASE + 200,
      },
      {
        id: 'pay_3',
        method: 'card',
        amount: 20_000,
        fee: 400,
        currency: 'INR',
        created_at: BASE + 300,
      },
    ];
    const result = await summarizeResource({
      resource: 'payments',
      from: BASE,
      to: BASE + 1_000,
      now: NOW,
      groupBy: ['method'],
      metrics: ['count', 'sum:amount', 'avg:amount', 'min:amount', 'max:amount', 'sum:fee'],
      fetchPage: async () => ({ items, rawCount: items.length }),
    });

    expect(result.scannedCount).toBe(3);
    expect(result.matchedCount).toBe(3);
    expect(result.buckets).toHaveLength(2);
    const upi = result.buckets.find((bucket) => bucket.key.method === 'upi');
    expect(upi?.records).toBe(2);
    expect(upi?.metrics).toMatchObject({
      count: 2,
      'sum:amount': 80_000,
      'sum:amount_major': 800,
      'avg:amount': 40_000,
      'avg:amount_major': 400,
      'min:amount': 30_000,
      'max:amount': 50_000,
      'sum:fee': 1_500,
      'sum:fee_major': 15,
    });
    expect(result.totals).toMatchObject({ count: 3, 'sum:amount': 100_000 });
    expect(JSON.stringify(result)).not.toContain('pay_1');
  });

  it('applies transient where filters including dotted paths and arrays', async () => {
    const items: Item[] = [
      { id: 'a', status: 'captured', method: 'upi', amount: 100, details: { currency: 'INR' } },
      { id: 'b', status: 'failed', method: 'card', amount: 200, details: { currency: 'INR' } },
      { id: 'c', status: 'captured', method: 'card', amount: 300, details: { currency: 'USD' } },
    ];
    const result = await summarizeResource({
      resource: 'payments',
      from: BASE,
      to: BASE + 1_000,
      now: NOW,
      where: {
        status: ['captured', 'authorized'],
        'details.currency': 'INR',
      },
      metrics: ['count', 'sum:amount'],
      fetchPage: async () => ({ items, rawCount: items.length }),
    });
    expect(result.scannedCount).toBe(3);
    expect(result.matchedCount).toBe(1);
    expect(result.totals).toMatchObject({ count: 1, 'sum:amount': 100 });
  });

  it('creates UTC time buckets and masks PII in group keys', async () => {
    const items: Item[] = [
      {
        method: 'upi',
        email: 'vivek@example.com',
        contact: '9876543210',
        amount: 100,
        created_at: Math.floor(Date.parse('2026-10-18T13:45:00Z') / 1000),
      },
      {
        method: 'upi',
        email: 'vivek@example.com',
        contact: '9876543210',
        amount: 200,
        created_at: Math.floor(Date.parse('2026-10-18T01:15:00Z') / 1000),
      },
    ];
    const result = await summarizeResource({
      resource: 'payments',
      from: BASE,
      to: BASE + 1_000,
      now: NOW,
      groupBy: ['method', 'email', 'contact'],
      timeBucket: 'day',
      metrics: ['count', 'sum:amount'],
      fetchPage: async () => ({ items, rawCount: items.length }),
    });
    expect(result.buckets).toHaveLength(1);
    const bucket = result.buckets[0]!;
    expect(bucket.key).toEqual({
      method: 'upi',
      email: 'v***@example.com',
      contact: '******3210',
      time_bucket: '2026-10-18',
    });
    expect(bucket.metrics['sum:amount']).toBe(300);
  });

  it('respects maxPages and reports truncation', async () => {
    const controllerPages: number[] = [];
    const result = await summarizeResource({
      resource: 'payments',
      from: BASE,
      to: BASE + 1_000,
      now: NOW,
      maxPages: 2,
      pageSize: 2,
      fetchPage: async () => {
        const items = [
          { id: `p${controllerPages.length}-1`, amount: 100, created_at: BASE + 100 },
          { id: `p${controllerPages.length}-2`, amount: 200, created_at: BASE + 100 },
        ];
        controllerPages.push(1);
        return { items, rawCount: items.length };
      },
    });
    expect(result.pagesProcessed).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.warnings.some((warning) => warning.includes('truncated'))).toBe(true);
  });

  it('summarizes settlement recon by month/day with page size 1000', async () => {
    const requests: ReconPageRequest[] = [];
    const result = await summarizeResource({
      resource: 'settlement_recon',
      year: 2026,
      month: 2,
      maxPages: 31,
      metrics: ['count', 'sum:credit'],
      now: NOW,
      fetchReconPage: async (request) => {
        requests.push(request);
        return {
          items: [
            { id: 'r1', amount: 1_000, credit: 1_000, debit: 0, currency: 'INR' },
          ],
          rawCount: 1,
        };
      },
    });
    expect(result.appliedPeriod).toEqual({ year: 2026, month: 2 });
    expect(result.pageSize).toBe(1000);
    expect(result.pagesProcessed).toBe(28);
    expect(result.totals['sum:credit']).toBe(28_000);
    expect(requests.every((request) => request.count === 1000)).toBe(true);
  });

  it('rejects invalid recon periods and missing fetchers', async () => {
    await expect(
      summarizeResource({
        resource: 'settlement_recon',
        year: 2026,
        month: 13,
        now: NOW,
        fetchReconPage: async () => ({ items: [], rawCount: 0 }),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });

    await expect(
      summarizeResource({
        resource: 'settlement_recon',
        year: 2026,
        month: 2,
        now: NOW,
      }),
    ).rejects.toThrow(ConnectorError);

    await expect(
      summarizeResource({ resource: 'payments', now: NOW }),
    ).rejects.toThrow(ConnectorError);
  });

  it('extracts timestamps from numeric seconds or numeric strings', () => {
    expect(extractItemTimestamp({ created_at: 123 })).toBe(123);
    expect(extractItemTimestamp({ settled_at: '456' })).toBe(456);
    expect(extractItemTimestamp({ paid_at: 789, created_at: 111 })).toBe(111);
    expect(extractItemTimestamp({ date: 'not-a-number' })).toBeUndefined();
    expect(extractItemTimestamp({})).toBeUndefined();
  });
});
