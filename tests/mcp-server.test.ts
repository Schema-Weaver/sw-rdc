import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../src/mcp/server.js';
import { listRazorpayTools } from '../src/providers/razorpay/catalog.js';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function connect(fetchImpl: typeof fetch) {
  const server = createMcpServer({
    auth: { type: 'api_key', keyId: 'rzp_test_id', keySecret: 'secret' },
    fetchImpl,
    caller: 'external_mcp',
  });
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { capabilities: {} },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { client, server };
}

describe('MCP server', () => {
  it('lists all 33 read-only tools with input schemas', async () => {
    const { client } = await connect(async () => json({}));
    const result = await client.listTools();
    expect(result.tools).toHaveLength(33);
    const payment = result.tools.find((tool) => tool.name === 'fetch_payment');
    expect(payment?.description).toContain('Read-only');
    expect(payment?.inputSchema.type).toBe('object');
    expect(payment?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(result.tools.map((tool) => tool.name)).toEqual(
      listRazorpayTools().map((tool) => tool.name),
    );
  });

  it('handles tools/call for a read tool and returns JSON text', async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        id: 'pay_ABC123',
        entity: 'payment',
        amount: 50_000,
        currency: 'INR',
        email: 'vivek@example.com',
      }),
    );
    const { client } = await connect(fetchImpl);
    const result = await client.callTool({
      name: 'fetch_payment',
      arguments: { payment_id: 'pay_ABC123' },
    });
    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ type: string; text: string }>)[0]?.text;
    expect(text).toBeDefined();
    const payload = JSON.parse(text!) as Record<string, unknown>;
    expect(payload).toMatchObject({
      ok: true,
      provider: 'razorpay',
      tool: 'fetch_payment',
      count: 1,
    });
    const item = (payload.items as Record<string, unknown>[])[0]!;
    expect(item.amount_major).toBe(500);
    expect(item.email).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('handles tools/call for the streaming summarizer', async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        entity: 'collection',
        count: 1,
        items: [
          {
            id: 'pay_1',
            method: 'upi',
            amount: 10_000,
            currency: 'INR',
            created_at: 1_000,
          },
        ],
      }),
    );
    const { client } = await connect(fetchImpl);
    const result = await client.callTool({
      name: 'summarize_razorpay_resource',
      arguments: {
        resource: 'payments',
        from: 100,
        to: 2_000,
        group_by: ['method'],
        metrics: ['count', 'sum:amount'],
      },
    });
    expect(result.isError).toBeFalsy();
    const text = (result.content as Array<{ type: string; text: string }>)[0]?.text;
    const payload = JSON.parse(text!) as Record<string, unknown>;
    expect(payload.tool).toBe('summarize_razorpay_resource');
    expect((payload.meta as Record<string, unknown>).totals).toMatchObject({
      count: 1,
      'sum:amount': 10_000,
    });
  });

  it('returns structured MCP errors for invalid tool arguments', async () => {
    const { client } = await connect(async () => json({}));
    let result: Awaited<ReturnType<typeof client.callTool>> | undefined;
    let threw = false;
    try {
      result = await client.callTool({
        name: 'fetch_payment',
        arguments: { payment_id: 'not-an-id' },
      });
    } catch {
      threw = true;
    }
    if (!threw) {
      expect(result?.isError).toBe(true);
      const text = (
        result?.content as Array<{ type: string; text: string }> | undefined
      )?.[0]?.text;
      expect(text).toContain('Input validation error');
    } else {
      expect(threw).toBe(true);
    }
  });

  it('resolves dynamic auth per call', async () => {
    const fetchImpl = vi.fn(async () => json({ id: 'pay_ABC123' }));
    const auth = vi.fn(() => ({
      type: 'oauth' as const,
      accessToken: 'tenant-token',
    }));
    const server = createMcpServer({ auth, fetchImpl });
    const client = new Client(
      { name: 'test-client', version: '1.0.0' },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    await client.callTool({
      name: 'fetch_payment',
      arguments: { payment_id: 'pay_ABC123' },
    });
    expect(auth).toHaveBeenCalledTimes(1);
    const [, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer tenant-token',
    );
  });
});
