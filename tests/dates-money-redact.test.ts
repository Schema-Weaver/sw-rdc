import { describe, expect, it } from 'vitest';
import {
  dayBounds,
  formatTimeBucket,
  monthBounds,
  nowUnixSeconds,
  parseUnixSeconds,
  resolveTimeRange,
  splitWindow,
} from '../src/core/dates.js';
import {
  currencyExponent,
  enrichMoneyRecord,
  formatMinorUnits,
  fromMajorUnits,
  toMajorUnits,
} from '../src/core/money.js';
import {
  maskContact,
  maskEmail,
  redactSensitiveText,
  sanitizeCardRecord,
  sanitizeEndpoint,
  sanitizeParams,
  sanitizeRecord,
} from '../src/core/redact.js';
import { ConnectorError } from '../src/errors.js';

const NOW = new Date('2026-11-26T13:45:30.000Z');

describe('dates.ts', () => {
  it('normalizes numeric seconds and milliseconds', () => {
    expect(parseUnixSeconds(1_792_281_600)).toBe(1_792_281_600);
    expect(parseUnixSeconds(1_792_281_600_000)).toBe(1_792_281_600);
    expect(parseUnixSeconds('1792281600')).toBe(1_792_281_600);
    expect(parseUnixSeconds('1792281600000')).toBe(1_792_281_600);
  });

  it('treats ISO dates as UTC day boundaries', () => {
    const start = Math.floor(Date.UTC(2026, 9, 18) / 1000);
    expect(parseUnixSeconds('2026-10-18', { boundary: 'start' })).toBe(start);
    expect(parseUnixSeconds('2026-10-18', { boundary: 'end' })).toBe(
      start + 86_399,
    );
  });

  it('parses offset-aware and local ISO datetimes as Unix seconds', () => {
    expect(parseUnixSeconds('2026-10-18T12:30:00Z')).toBe(
      Math.floor(Date.parse('2026-10-18T12:30:00Z') / 1000),
    );
    expect(parseUnixSeconds('2026-10-18T12:30')).toBe(
      Math.floor(Date.parse('2026-10-18T12:30:00Z') / 1000),
    );
  });

  it('resolves relative presets against a supplied clock', () => {
    expect(parseUnixSeconds('last_7_days', { now: NOW })).toBe(
      nowUnixSeconds(NOW) - 7 * 86_400,
    );
    expect(parseUnixSeconds('last 30 days', { now: NOW })).toBe(
      nowUnixSeconds(NOW) - 30 * 86_400,
    );
    expect(parseUnixSeconds('last_90_days', { now: NOW })).toBe(
      nowUnixSeconds(NOW) - 90 * 86_400,
    );
    expect(parseUnixSeconds('this_month', { now: NOW })).toBe(
      Math.floor(Date.UTC(2026, 10, 1) / 1000),
    );
    expect(parseUnixSeconds('last_month', { now: NOW, boundary: 'start' })).toBe(
      Math.floor(Date.UTC(2026, 9, 1) / 1000),
    );
    expect(parseUnixSeconds('today', { now: NOW, boundary: 'end' })).toBe(
      Math.floor((Date.UTC(2026, 10, 26) + 86_400_000 - 1) / 1000),
    );
  });

  it('rejects invalid timestamps with INVALID_ARGS', () => {
    expect(() => parseUnixSeconds('not-a-date')).toThrow(ConnectorError);
    try {
      parseUnixSeconds('not-a-date');
    } catch (error) {
      expect((error as ConnectorError).code).toBe('INVALID_ARGS');
    }
  });

  it('resolves inclusive ranges and rejects inverted windows', () => {
    expect(
      resolveTimeRange({ from: '2026-10-01', to: '2026-10-31', now: NOW }),
    ).toEqual({
      from: Math.floor(Date.UTC(2026, 9, 1) / 1000),
      to: Math.floor((Date.UTC(2026, 9, 31) + 86_400_000 - 1) / 1000),
    });
    expect(resolveTimeRange({ from: 100, now: NOW }).to).toBe(
      nowUnixSeconds(NOW),
    );
    expect(
      resolveTimeRange({ to: 1_000_000, defaultDays: 7 }).from,
    ).toBe(1_000_000 - 7 * 86_400);

    expect(() => resolveTimeRange({ from: 200, to: 100 })).toThrow(
      ConnectorError,
    );
  });

  it('splits time windows and computes month/day bounds', () => {
    expect(splitWindow(100, 103)).toEqual([
      { from: 100, to: 101 },
      { from: 102, to: 103 },
    ]);
    expect(splitWindow(100, 100)).toEqual([]);
    expect(monthBounds(2026, 2)).toEqual({
      from: Math.floor(Date.UTC(2026, 1, 1) / 1000),
      to: Math.floor(Date.UTC(2026, 2, 1) / 1000) - 1,
    });
    expect(dayBounds(2026, 11, 26)).toEqual({
      from: Math.floor(Date.UTC(2026, 10, 26) / 1000),
      to: Math.floor((Date.UTC(2026, 10, 26) + 86_400_000) / 1000) - 1,
    });
  });

  it('formats UTC time buckets', () => {
    const seconds = Math.floor(Date.parse('2026-10-18T13:45:00Z') / 1000);
    expect(formatTimeBucket(seconds, 'hour')).toBe('2026-10-18T13:00Z');
    expect(formatTimeBucket(seconds, 'day')).toBe('2026-10-18');
    expect(formatTimeBucket(seconds, 'week')).toBe('2026-10-12');
    expect(formatTimeBucket(seconds, 'month')).toBe('2026-10');
  });
});

describe('money.ts', () => {
  it('converts minor units using currency-specific exponents', () => {
    expect(toMajorUnits(50_000, 'INR')).toBe(500);
    expect(fromMajorUnits(500, 'INR')).toBe(50_000);
    expect(toMajorUnits(1_234, 'JPY')).toBe(1_234);
    expect(fromMajorUnits(1.234, 'KWD')).toBe(1_234);
    expect(currencyExponent('BHD')).toBe(3);
    expect(currencyExponent(undefined)).toBe(2);
    expect(formatMinorUnits(50_000, 'INR')).toContain('500');
  });

  it('adds *_major helpers without mutating the source', () => {
    const source = {
      entity: 'payment',
      amount: 50_000,
      fee: 1_250,
      currency: 'INR',
      nested: { amount: 2_000, currency: 'JPY' },
      items: [{ amount: 300 }],
    };
    const enriched = enrichMoneyRecord(source) as Record<string, any>;
    expect(enriched.amount).toBe(50_000);
    expect(enriched.amount_major).toBe(500);
    expect(enriched.fee_major).toBe(12.5);
    expect(enriched.nested.amount_major).toBe(2_000);
    expect(enriched.items[0].amount_major).toBe(3);
    expect((source as Record<string, unknown>).amount_major).toBeUndefined();
  });
});

describe('redact.ts', () => {
  it('masks email addresses and contacts', () => {
    expect(maskEmail('vivek@example.com')).toBe('v***@example.com');
    expect(maskEmail('a@example.com')).toBe('a***@example.com');
    expect(maskContact('+919876543210')).toBe('+91******3210');
    expect(maskContact('9876543210')).toBe('******3210');
    expect(maskContact('123')).toBe('***');
  });

  it('redacts credentials, card numbers, emails, and phones in free text', () => {
    const redacted = redactSensitiveText(
      'Bearer sk_test_abcdefgh1234 card 4111111111111111 mail vivek@example.com +919876543210',
    );
    expect(redacted).not.toContain('sk_test_abcdefgh1234');
    expect(redacted).not.toContain('4111111111111111');
    expect(redacted).not.toContain('vivek@example.com');
    expect(redacted).not.toContain('9876543210');
    expect(redacted).toContain('[REDACTED]');
    expect(redacted).toContain('[REDACTED_CARD]');
  });

  it('masks customer PII and strips card tokens/fingerprints by default', () => {
    const payment = {
      id: 'pay_ABC123',
      email: 'vivek@example.com',
      contact: '9876543210',
      card: {
        entity: 'card',
        network: 'Visa',
        last4: '1111',
        token: 'tok_abcdef123456',
        fingerprint: 'fp_xyz',
        card_number: '4111111111111111',
      },
      notes: {
        secret_api_key: 'rzp_test_supersecret',
        order_note: 'gift for Ada',
      },
    };

    const sanitized = sanitizeRecord(payment) as Record<string, any>;
    expect(sanitized.email).toBeUndefined();
    expect(sanitized.email_masked).toBe('v***@example.com');
    expect(sanitized.contact).toBeUndefined();
    expect(sanitized.contact_masked).toBe('******3210');
    expect(sanitized.card).toEqual({
      entity: 'card',
      network: 'Visa',
      last4: '1111',
    });
    expect(sanitized.notes.secret_api_key).toBeUndefined();
    expect(sanitized.notes.order_note).toBe('gift for Ada');
    expect(payment.email).toBe('vivek@example.com');
  });

  it('allows a trusted includeUnmaskedPii opt-out but still strips secrets', () => {
    const source = {
      email: 'vivek@example.com',
      contact: '9876543210',
      card_token: 'tok_secret',
    };
    const sanitized = sanitizeRecord(source, {
      includeUnmaskedPii: true,
    }) as Record<string, unknown>;
    expect(sanitized.email).toBe('vivek@example.com');
    expect(sanitized.contact).toBe('9876543210');
    expect(sanitized.card_token).toBeUndefined();
  });

  it('reduces top-level card responses to safe fields only', () => {
    const card = sanitizeCardRecord({
      entity: 'card',
      network: 'Visa',
      type: 'credit',
      issuer: 'HDFC',
      last4: '4242',
      international: false,
      emi: null,
      token: 'tok_secret',
      fingerprint: 'fp_secret',
    });
    expect(Object.keys(card).sort()).toEqual([
      'emi',
      'entity',
      'international',
      'issuer',
      'last4',
      'network',
      'type',
    ]);
    expect(card.token).toBeUndefined();
  });

  it('sanitizes telemetry params and endpoint URLs', () => {
    const params = sanitizeParams({
      payment_id: 'pay_ABC',
      email: 'vivek@example.com',
      contact: '9876543210',
      account_number: '1234567890123456',
      key_secret: 'secret',
      notes: { password: 'hunter2', memo: 'ok' },
    });
    expect(params.email).toBe('v***@example.com');
    expect(params.contact).toBe('******3210');
    expect(params.account_number).toBe('****3456');
    expect(params.key_secret).toBeUndefined();
    expect(params.notes).toEqual({ memo: 'ok' });

    expect(
      sanitizeEndpoint(
        'GET /v1/payments?access_token=supersecret&count=10&email=vivek@example.com',
      ),
    ).toContain('access_token=[REDACTED]');
    expect(
      sanitizeEndpoint('GET /v1/payments?access_token=supersecret&count=10'),
    ).toContain('count=10');
  });
});
