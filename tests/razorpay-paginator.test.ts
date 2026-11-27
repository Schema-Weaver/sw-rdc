import { describe, expect, it } from 'vitest';
import {
  clampCount,
  createPaginationController,
  isSkipLimitError,
  iteratePages,
  iterateReconPages,
  type PageRequest,
  type ReconPageRequest,
} from '../src/providers/razorpay/paginator.js';
import { ConnectorError } from '../src/errors.js';

type Item = { id: string; created_at?: number };

describe('paginator helpers', () => {
  it('clamps counts and recognizes Razorpay skip-limit errors', () => {
    expect(clampCount(undefined, 100, 25)).toBe(25);
    expect(clampCount(250, 100, 25)).toBe(100);
    expect(clampCount(0, 100, 25)).toBe(1);
    expect(clampCount(Number.NaN, 100, 25)).toBe(25);

    expect(isSkipLimitError(
      new ConnectorError('UPSTREAM_ERROR', 'skip limit of 1000 exceeded', {
        statusCode: 400,
      }),
    )).toBe(true);
    expect(isSkipLimitError(
      new ConnectorError('UPSTREAM_ERROR', 'invalid parameter', {
        statusCode: 400,
      }),
    )).toBe(false);
    expect(isSkipLimitError(new Error('skip max 1000'))).toBe(false);
    expect(isSkipLimitError(
      new ConnectorError('UPSTREAM_ERROR', 'skip too large', {
        statusCode: 500,
      }),
    )).toBe(false);
  });

  it('creates an isolated controller', () => {
    expect(createPaginationController()).toEqual({
      pages: 0,
      truncated: false,
      warnings: [],
    });
  });
});

describe('iteratePages', () => {
  it('yields sequential pages and stops at a short page', async () => {
    const requests: PageRequest[] = [];
    const controller = createPaginationController();
    const pages: Item[][] = [];
    for await (const page of iteratePages<Item>({
      pageSize: 2,
      maxPages: 10,
      controller,
      fetchPage: async (request) => {
        requests.push(request);
        return {
          items: [{ id: 'a' }, { id: 'b' }].slice(0, request.skip === 0 ? 2 : 1),
          rawCount: request.skip === 0 ? 2 : 1,
        };
      },
    })) {
      pages.push(page.items);
    }
    expect(pages).toEqual([[{ id: 'a' }, { id: 'b' }], [{ id: 'a' }]]);
    expect(requests).toEqual([
      { skip: 0, count: 2, from: undefined, to: undefined },
      { skip: 2, count: 2, from: undefined, to: undefined },
    ]);
    expect(controller.pages).toBe(2);
    expect(controller.truncated).toBe(false);
  });

  it('marks results truncated at the max-page ceiling', async () => {
    const controller = createPaginationController();
    let pages = 0;
    for await (const _page of iteratePages<Item>({
      pageSize: 10,
      maxPages: 2,
      controller,
      fetchPage: async () => {
        pages += 1;
        return {
          items: Array.from({ length: 10 }, (_, i) => ({ id: `p${pages}-${i}` })),
          rawCount: 10,
        };
      },
    })) {
      // drain
    }
    expect(pages).toBe(2);
    expect(controller.truncated).toBe(true);
  });

  it('narrows the window at the deep-skip threshold instead of re-fetching duplicates', async () => {
    const requests: PageRequest[] = [];
    const controller = createPaginationController();
    let call = 0;
    for await (const _page of iteratePages<Item>({
      pageSize: 100,
      maxPages: 15,
      from: 50,
      to: 300,
      sortOrder: 'desc',
      controller,
      getTimestamp: (item) => item.created_at,
      fetchPage: async (request) => {
        requests.push(request);
        call += 1;
        if (call > 10) return { items: [], rawCount: 0 };
        const high = 300 - (call - 1) * 10;
        const low = call === 10 ? 100 : 300 - call * 10;
        const items: Item[] = Array.from({ length: 100 }, (_, index) => ({
          id: `p${call}-${index}`,
          created_at:
            call === 10 && index >= 98 ? 100 : index === 99 ? low : high,
        }));
        return { items, rawCount: items.length };
      },
    })) {
      // drain
    }
    expect(requests[0]).toMatchObject({ skip: 0, from: 50, to: 300 });
    expect(requests[9]).toMatchObject({ skip: 900, from: 50, to: 300 });
    // after 10 pages, skip would be 1000 and the last timestamp (100) has 2
    // boundary rows, so the generator narrows `to` and resumes at skip 2
    expect(requests[10]).toMatchObject({ skip: 2, from: 50, to: 100 });
    expect(controller.warnings.some((warning) => warning.includes('Narrowed'))).toBe(true);
  });

  it('recovers from a Razorpay skip-limit rejection by narrowing', async () => {
    const requests: PageRequest[] = [];
    const controller = createPaginationController();
    let call = 0;
    for await (const _page of iteratePages<Item>({
      pageSize: 2,
      maxPages: 5,
      from: 10,
      to: 200,
      sortOrder: 'desc',
      controller,
      getTimestamp: (item) => item.created_at,
      fetchPage: async (request) => {
        requests.push(request);
        call += 1;
        if (call === 1) {
          return {
            items: [{ id: 'a', created_at: 200 }, { id: 'b', created_at: 150 }],
            rawCount: 2,
          };
        }
        if (call === 2) {
          throw new ConnectorError(
            'UPSTREAM_ERROR',
            'skip limit 1000 exceeded',
            { statusCode: 400 },
          );
        }
        return { items: [], rawCount: 0 };
      },
    })) {
      // drain
    }
    expect(requests[2]).toMatchObject({ skip: 1, to: 150 });
    expect(controller.warnings.some((warning) => warning.includes('rejected deep skip'))).toBe(true);
  });

  it('propagates skip-limit errors that cannot be narrowed safely', async () => {
    const generator = iteratePages<Item>({
      pageSize: 2,
      maxPages: 5,
      from: 10,
      to: 200,
      sortOrder: 'desc',
      getTimestamp: (item) => item.created_at,
      fetchPage: async () => {
        throw new ConnectorError('UPSTREAM_ERROR', 'skip limit exceeded', {
          statusCode: 400,
        });
      },
    });
    await expect(generator.next()).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
    });
  });

  it('infers descending order from timestamps when not provided', async () => {
    const requests: PageRequest[] = [];
    const controller = createPaginationController();
    let call = 0;
    for await (const _page of iteratePages<Item>({
      pageSize: 100,
      maxPages: 15,
      from: 100,
      to: 1_000,
      controller,
      getTimestamp: (item) => item.created_at,
      fetchPage: async (request) => {
        requests.push(request);
        call += 1;
        if (call > 10) return { items: [], rawCount: 0 };
        const high = 1_000 - (call - 1) * 100;
        const low = call === 10 ? 100 : 1_000 - call * 100;
        const items: Item[] = Array.from({ length: 100 }, (_, index) => ({
          id: `p${call}-${index}`,
          created_at: index === 99 ? low : high,
        }));
        return { items, rawCount: items.length };
      },
    })) {
      // drain
    }
    expect(requests[10]).toMatchObject({ to: 100 });
  });
});

describe('iterateReconPages', () => {
  it('iterates each day when no explicit day is supplied', async () => {
    const requests: ReconPageRequest[] = [];
    const controller = createPaginationController();
    for await (const page of iterateReconPages<Item>({
      year: 2026,
      month: 2,
      pageSize: 1000,
      maxPages: 31,
      controller,
      fetchPage: async (request) => {
        requests.push(request);
        return { items: [{ id: `day-${request.day}` }], rawCount: 1 };
      },
    })) {
      expect(page.items).toHaveLength(1);
    }
    expect(requests.map((request) => request.day)).toEqual(
      Array.from({ length: 28 }, (_, index) => index + 1),
    );
    expect(controller.pages).toBe(28);
    expect(controller.truncated).toBe(false);
  });

  it('paginates a single day and rejects unsafe deep skips', async () => {
    const requests: ReconPageRequest[] = [];
    for await (const _page of iterateReconPages<Item>({
      year: 2026,
      month: 11,
      day: 26,
      pageSize: 999,
      maxPages: 3,
      fetchPage: async (request) => {
        requests.push(request);
        return {
          items:
            request.skip === 0
              ? Array.from({ length: 999 }, (_, i) => ({ id: `r${i}` }))
              : [{ id: 'last' }],
          rawCount: request.skip === 0 ? 999 : 1,
        };
      },
    })) {
      // drain
    }
    expect(requests.map((request) => request.skip)).toEqual([0, 999]);
    expect(requests.every((request) => request.day === 26)).toBe(true);

    const unsafe = iterateReconPages<Item>({
      year: 2026,
      month: 11,
      day: 26,
      pageSize: 1000,
      maxPages: 3,
      fetchPage: async () => ({
        items: Array.from({ length: 1000 }, (_, i) => ({ id: `r${i}` })),
        rawCount: 1000,
      }),
    });
    await unsafe.next();
    await expect(unsafe.next()).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('limits recon pages and stops when truncated', async () => {
    const controller = createPaginationController();
    let calls = 0;
    for await (const _page of iterateReconPages<Item>({
      year: 2026,
      month: 11,
      day: 26,
      pageSize: 1000,
      maxPages: 1,
      controller,
      fetchPage: async () => {
        calls += 1;
        return {
          items: Array.from({ length: 1000 }, (_, i) => ({ id: `r${i}` })),
          rawCount: 1000,
        };
      },
    })) {
      // drain
    }
    expect(calls).toBe(1);
    expect(controller.truncated).toBe(true);
  });
});
