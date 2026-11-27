import { describe, expect, it } from 'vitest';
import {
  CLI_VERSION,
  USAGE,
  parseCliArgs,
  resolveAuthFromParsed,
  runCli,
  type CliIo,
} from '../src/mcp/cli.js';

function io(): CliIo & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    env: {},
  };
}

describe('CLI argument parsing', () => {
  it('defaults to serve and reads environment fallbacks', () => {
    const parsed = parseCliArgs([], {
      RAZORPAY_ACCESS_TOKEN: 'env-token',
      RAZORPAY_BASE_URL: 'https://example.test/v1',
      SW_PAYMENT_CALLER: 'dashboard',
      SW_INCLUDE_UNMASKED_PII: '1',
    });
    expect(parsed.command).toBe('serve');
    expect(parsed.accessToken).toBe('env-token');
    expect(parsed.baseUrl).toBe('https://example.test/v1');
    expect(parsed.caller).toBe('dashboard');
    expect(parsed.includeUnmaskedPii).toBe(true);
    expect(resolveAuthFromParsed(parsed)).toEqual({
      type: 'oauth',
      accessToken: 'env-token',
    });
  });

  it('parses flags, equals syntax, and call arguments', () => {
    const parsed = parseCliArgs([
      'call',
      'fetch_all_payments',
      '{"count":5}',
      '--key-id=rzp_test_key',
      '--key-secret',
      'secret',
      '--include-unmasked-pii',
    ]);
    expect(parsed.command).toBe('call');
    expect(parsed.toolName).toBe('fetch_all_payments');
    expect(parsed.toolArgsJson).toBe('{"count":5}');
    expect(parsed.keyId).toBe('rzp_test_key');
    expect(parsed.keySecret).toBe('secret');
    expect(parsed.includeUnmaskedPii).toBe(true);
    expect(resolveAuthFromParsed(parsed)).toEqual({
      type: 'api_key',
      keyId: 'rzp_test_key',
      keySecret: 'secret',
    });
  });

  it('recognizes help, version, and list-tools', () => {
    expect(parseCliArgs(['--help']).command).toBe('help');
    expect(parseCliArgs(['-v']).command).toBe('version');
    expect(parseCliArgs(['list-tools']).command).toBe('list-tools');
    expect(parseCliArgs(['bogus']).command).toBe('help');
  });

  it('prefers OAuth over API key credentials', () => {
    const auth = resolveAuthFromParsed(
      parseCliArgs([], {
        RAZORPAY_ACCESS_TOKEN: 'token',
        RAZORPAY_KEY_ID: 'id',
        RAZORPAY_KEY_SECRET: 'secret',
      }),
    );
    expect(auth).toEqual({ type: 'oauth', accessToken: 'token' });
  });
});

describe('runCli', () => {
  it('prints usage and version without credentials', async () => {
    const helpIo = io();
    expect(await runCli(['--help'], helpIo)).toBe(0);
    expect(helpIo.out[0]).toBe(USAGE);

    const versionIo = io();
    expect(await runCli(['--version'], versionIo)).toBe(0);
    expect(versionIo.out[0]).toBe(`${CLI_VERSION}\n`);
  });

  it('prints the tool catalog with list-tools', async () => {
    const testIo = io();
    expect(await runCli(['list-tools'], testIo)).toBe(0);
    const catalog = JSON.parse(testIo.out[0] ?? '{}') as {
      tools: Array<{ name: string; readOnly: boolean }>;
    };
    expect(catalog.tools).toHaveLength(33);
    expect(catalog.tools.every((tool) => tool.readOnly)).toBe(true);
  });

  it('reports missing credentials with a non-zero exit code', async () => {
    const testIo = io();
    expect(await runCli(['serve'], testIo)).toBe(1);
    expect(testIo.err[0]).toContain('Missing Razorpay credentials');
  });

  it('validates call arguments before making requests', async () => {
    const invalidJson = io();
    expect(
      await runCli(
        [
          'call',
          'fetch_payment',
          '{bad json',
          '--access-token',
          'token',
        ],
        invalidJson,
      ),
    ).toBe(1);
    expect(invalidJson.err[0]).toContain('Invalid JSON arguments');

    const nonObject = io();
    expect(
      await runCli(
        ['call', 'fetch_payment', '[1]', '--access-token', 'token'],
        nonObject,
      ),
    ).toBe(1);
    expect(nonObject.err[0]).toContain('must be a JSON object');

    const missingTool = io();
    expect(
      await runCli(['call', '--access-token', 'token'], missingTool),
    ).toBe(1);
    expect(missingTool.err[0]).toContain('Missing tool name');
  });
});
