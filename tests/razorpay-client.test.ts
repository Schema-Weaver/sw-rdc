import { describe, expect, it, vi } from 'vitest';
import { RazorpayClient } from '../src/providers/razorpay/client.js';
import { ConnectorError } from '../src/errors.js';

function jsonResponse(body: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('RazorpayClient', () => {
  it('sends Basic auth and GET-only requests with query parameters', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ entity: 'collection', count: 0, items: [] }),
    );
    const client = new RazorpayClient({
      auth: { type: 'api_key', keyId: 'rzp_test_id', keySecret: 'secret' },
      fetchImpl,
      baseUrl: 'https://api.razorpay.com/v1',
    });

    await client.get('/payments', { count: 5, status: 'captured' });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      URL,
      RequestInit,
    ];
    expect(String(url)).toBe('https://api.razorpay.com/v1/payments?count=5&status=captured');
    expect(init.method).toBe('GET');
    expect(init.headers).toMatchObject({
      Accept: 'application/json',
      Authorization: `Basic ${Buffer.from('rzp_test_id:secret').toString('base64')}`,
    });
    expect(client.getApiCallCount()).toBe(1);
  });

  it('sends Bearer auth when OAuth credentials are supplied', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ id: 'pay_1' }));
    const client = new RazorpayClient({
      auth: { type: 'oauth', accessToken: 'access-token' },
      fetchImpl,
    });

    await client.get('/payments/pay_1');

    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer access-token',
    );
  });

  it('refreshes OAuth credentials exactly once on a 401', async () => {
    let refreshCalls = 0;
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, 401))
      .mockResolvedValueOnce(jsonResponse({ id: 'pay_1' }));

    const client = new RazorpayClient({
      auth: {
        type: 'oauth',
        accessToken: 'old-token',
        onTokenExpired: async () => {
          refreshCalls += 1;
          return 'fresh-token';
        },
      },
      fetchImpl,
      sleep: async () => {},
      random: () => 0,
    });

    const result = await client.get('/payments/pay_1');

    expect(result).toEqual({ id: 'pay_1' });
    expect(refreshCalls).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const secondHeaders = fetchImpl.mock.calls[1]?.[1]?.headers as Record<
      string,
      string
    >;
    expect(secondHeaders.Authorization).toBe('Bearer fresh-token');
  });

  it('does not retry a 401 when no refresh callback is configured', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: 'unauthorized' }, 401));
    const client = new RazorpayClient({
      auth: { type: 'oauth', accessToken: 'token' },
      fetchImpl,
    });

    await expect(client.get('/payments')).rejects.toMatchObject({
      code: 'AUTH_EXPIRED',
      statusCode: 401,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retries 429 responses with Retry-After and exponential jitter', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'slow down' }, 429, {
        'Retry-After': '2',
      }))
      .mockResolvedValueOnce(jsonResponse({ error: 'slow down' }, 429))
      .mockResolvedValueOnce(jsonResponse({ id: 'pay_1' }));
    const sleeps: number[] = [];
    const client = new RazorpayClient({
      auth: { type: 'api_key', keyId: 'id', keySecret: 'secret' },
      fetchImpl,
      maxAttempts: 4,
      retryBaseDelayMs: 100,
      maxRetryDelayMs: 500,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0.5,
    });

    await client.get('/payments/pay_1');

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleeps[0]).toBe(2_000);
    expect(sleeps[1]).toBe(325);
  });

  it('retries 5xx responses but never retries other 4xx responses', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'server' }, 500))
      .mockResolvedValueOnce(jsonResponse({ id: 'pay_1' }));
    const retryClient = new RazorpayClient({
      auth: { type: 'api_key', keyId: 'id', keySecret: 'secret' },
      fetchImpl,
      sleep: async () => {},
      random: () => 0,
    });
    await expect(retryClient.get('/payments/pay_1')).resolves.toEqual({
      id: 'pay_1',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    const badRequest = vi
      .fn()
      .mockResolvedValue(jsonResponse({ error: 'bad' }, 400));
    const client = new RazorpayClient({
      auth: { type: 'api_key', keyId: 'id', keySecret: 'secret' },
      fetchImpl: badRequest,
    });
    await expect(client.get('/payments')).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      statusCode: 400,
    });
    expect(badRequest).toHaveBeenCalledTimes(1);
  });

  it('maps timeouts, network failures, and non-JSON errors sanitized', async () => {
    const timeoutClient = new RazorpayClient({
      auth: { type: 'api_key', keyId: 'id', keySecret: 'secret' },
      timeoutMs: 1_000,
      fetchImpl: async (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const error = new Error('aborted');
            error.name = 'AbortError';
            reject(error);
          });
        }),
    });
    await expect(timeoutClient.get('/payments')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });

    const networkClient = new RazorpayClient({
      auth: { type: 'api_key', keyId: 'id', keySecret: 'secret' },
      fetchImpl: async () => {
        throw new Error('socket hang up');
      },
    });
    await expect(networkClient.get('/payments')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });

    const htmlClient = new RazorpayClient({
      auth: { type: 'api_key', keyId: 'id', keySecret: 'secret' },
      fetchImpl: async () =>
        new Response('rzp_test_supersecret in html', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        }),
    });
    const error = (await htmlClient
      .get('/payments')
      .catch((caught) => caught)) as ConnectorError;
    expect(error).toBeInstanceOf(ConnectorError);
    expect(JSON.stringify(error.toJSON())).not.toContain('rzp_test_supersecret');
  });

  it('blocks path injection and query strings in resource paths', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }));
    const client = new RazorpayClient({
      auth: { type: 'api_key', keyId: 'id', keySecret: 'secret' },
      fetchImpl,
    });
    await expect(client.get('/payments/../refunds')).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
    await expect(client.get('https://evil.com/payments')).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
    await expect(client.get('/payments?count=1')).rejects.toMatchObject({
      code: 'INVALID_ARGS',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('omits undefined/null query values and encodes arrays repeatedly', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true }));
    const client = new RazorpayClient({
      auth: { type: 'api_key', keyId: 'id', keySecret: 'secret' },
      fetchImpl,
    });
    await client.get('/payments', {
      from: undefined,
      status: null,
      'expand[]': ['card', 'emi'],
      receipt: 'order 1',
    });
    const firstCall = fetchImpl.mock.calls[0] as unknown as [URL];
    expect(String(firstCall[0])).toBe(
      'https://api.razorpay.com/v1/payments?expand%5B%5D=card&expand%5B%5D=emi&receipt=order+1',
    );
  });
});
