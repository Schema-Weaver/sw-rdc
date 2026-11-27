/**
 * PII, card-token, and credential scrubbing.
 *
 * Default behaviour:
 * - emails become `v***@domain.com` under `email_masked`
 * - phone numbers become `+91******1234` under `contact_masked`
 * - card tokens, fingerprints, bank account numbers, OTPs, and secret-looking
 *   note keys are removed
 * - card objects are reduced to the safe fields Schema Weaver allows
 *
 * `includeUnmaskedPii: true` is a trusted server-only opt-out for email and
 * contact masking. Tokens and card secrets are still removed.
 */

const EMAIL_KEY_RE = /(^|_)email$/i;
const CONTACT_KEY_RE = /(^|_)(contact|phone|mobile)$/i;
const MASKED_KEY_SUFFIX = '_masked';

const SENSITIVE_KEY_RE =
  /^(?:access_?token|refresh_?token|token|token_?id|card_?token|key_?secret|api_?secret|client_?secret|secret|password|passwd|authorization|auth|cvv|cvc|otp|otp_?string|fingerprint|card_?number|bank_?account(?:_?number)?|account_?number|vpa|upi_?id|upi)$/i;

const SECRET_NOTE_KEY_RE =
  /(?:secret|token|password|passwd|otp|cvv|cvc|api_?key|key_?secret|authorization|bearer|private_?key)/i;

const CARD_SAFE_FIELDS = new Set([
  'entity',
  'network',
  'type',
  'issuer',
  'last4',
  'international',
  'emi',
]);

const BANK_SAFE_FIELDS = new Set([
  'entity',
  'bank_name',
  'ifsc',
  'account_type',
  'last4',
  'name',
  'beneficiary_name',
]);

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const BEARER_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const LONG_TOKEN_RE = /\b(?:rzp|sk|rk)_[A-Za-z0-9_-]{8,}\b/g;
const CARD_LIKE_RE = /\b(?:\d[ -]?){13,19}\b/g;
const PHONE_LIKE_RE = /\+?\d[\d\s()-]{8,}\d/g;

export interface SanitizeRecordOptions {
  includeUnmaskedPii?: boolean;
  maxDepth?: number;
}

export function maskEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim() : String(value ?? '');
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length === 1) return `${local}***@${domain}`;
  return `${local[0]}***@${domain}`;
}

export function maskContact(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : String(value ?? '');
  if (raw.length === 0) return '***';

  const digits = raw.replace(/\D/g, '');
  if (digits.length === 0) return '***';
  if (digits.length <= 4) return `${'*'.repeat(digits.length)}`;

  const last4 = digits.slice(-4);
  if (raw.startsWith('+')) {
    const country = digits.slice(0, Math.max(1, digits.length - 10));
    return `+${country}${'*'.repeat(Math.max(4, digits.length - country.length - 4))}${last4}`;
  }
  return `${'*'.repeat(Math.max(4, digits.length - 4))}${last4}`;
}

/** Redact credentials and PII from free-form text such as error messages. */
export function redactSensitiveText(value: unknown): string {
  if (typeof value !== 'string') return value === undefined ? '' : String(value);
  return value
    .replace(BEARER_RE, (match) => {
      const prefix = match.toLowerCase().startsWith('basic') ? 'Basic' : 'Bearer';
      return `${prefix} [REDACTED]`;
    })
    .replace(LONG_TOKEN_RE, '[REDACTED_TOKEN]')
    .replace(CARD_LIKE_RE, '[REDACTED_CARD]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(PHONE_LIKE_RE, '[REDACTED_CONTACT]');
}

/**
 * Sanitize a Razorpay record (payment, customer, order, card, etc.).
 * Returns a deep clone; the input object is never mutated.
 */
export function sanitizeRecord<T>(
  record: T,
  options: SanitizeRecordOptions = {},
): T {
  const includeUnmaskedPii = options.includeUnmaskedPii ?? false;
  const maxDepth = options.maxDepth ?? 12;
  const seen = new WeakSet<object>();

  return walk(record, includeUnmaskedPii, 0, maxDepth, seen) as T;
}

function walk(
  value: unknown,
  includeUnmaskedPii: boolean,
  depth: number,
  maxDepth: number,
  seen: WeakSet<object>,
): unknown {
  if (depth > maxDepth) return '[Truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return sanitizeString(value, includeUnmaskedPii);
  }
  if (typeof value !== 'object') return value;

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((entry) =>
      walk(entry, includeUnmaskedPii, depth + 1, maxDepth, seen),
    );
  }

  const source = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};

  for (const [key, child] of Object.entries(source)) {
    if (key.endsWith(MASKED_KEY_SUFFIX)) {
      output[key] = walk(child, includeUnmaskedPii, depth + 1, maxDepth, seen);
      continue;
    }

    if (isSensitiveKey(key)) continue;

    if (!includeUnmaskedPii && EMAIL_KEY_RE.test(key)) {
      output[`${key}${MASKED_KEY_SUFFIX}`] = maskEmail(child);
      continue;
    }

    if (!includeUnmaskedPii && CONTACT_KEY_RE.test(key)) {
      output[`${key}${MASKED_KEY_SUFFIX}`] = maskContact(child);
      continue;
    }

    if (key.toLowerCase() === 'notes') {
      output[key] = sanitizeNotes(child, includeUnmaskedPii, depth + 1, seen);
      continue;
    }

    if (key.toLowerCase() === 'card') {
      output[key] = sanitizeCard(child, includeUnmaskedPii, depth + 1, seen);
      continue;
    }

    if (
      key.toLowerCase() === 'bank_account' ||
      key.toLowerCase() === 'fund_account'
    ) {
      output[key] = sanitizeBankAccount(
        child,
        includeUnmaskedPii,
        depth + 1,
        maxDepth,
        seen,
      );
      continue;
    }

    output[key] = walk(
      child,
      includeUnmaskedPii,
      depth + 1,
      maxDepth,
      seen,
    );
  }

  return output;
}

function sanitizeString(value: string, includeUnmaskedPii: boolean): string {
  if (includeUnmaskedPii) {
    return value
      .replace(BEARER_RE, '[REDACTED]')
      .replace(LONG_TOKEN_RE, '[REDACTED_TOKEN]')
      .replace(CARD_LIKE_RE, '[REDACTED_CARD]');
  }
  return redactSensitiveText(value);
}

function sanitizeNotes(
  value: unknown,
  includeUnmaskedPii: boolean,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (!isPlainObject(value)) {
    return walk(value, includeUnmaskedPii, depth, 16, seen);
  }

  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_NOTE_KEY_RE.test(key) || isSensitiveKey(key)) continue;
    output[key] = walk(child, includeUnmaskedPii, depth + 1, 16, seen);
  }
  return output;
}

function sanitizeCard(
  value: unknown,
  includeUnmaskedPii: boolean,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (!isPlainObject(value)) {
    return walk(value, includeUnmaskedPii, depth, 16, seen);
  }

  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (!CARD_SAFE_FIELDS.has(key)) continue;
    output[key] = walk(child, includeUnmaskedPii, depth + 1, 16, seen);
  }
  return output;
}

function sanitizeBankAccount(
  value: unknown,
  includeUnmaskedPii: boolean,
  depth: number,
  maxDepth: number,
  seen: WeakSet<object>,
): unknown {
  if (!isPlainObject(value)) {
    return walk(value, includeUnmaskedPii, depth, maxDepth, seen);
  }

  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (!BANK_SAFE_FIELDS.has(key)) {
      // Keep nested structures such as `fund_account.bank_account` safe, but
      // drop account numbers and other secret-bearing leaves.
      if (isPlainObject(child) || Array.isArray(child)) {
        output[key] = walk(
          child,
          includeUnmaskedPii,
          depth + 1,
          maxDepth,
          seen,
        );
      }
      continue;
    }
    output[key] = walk(child, includeUnmaskedPii, depth + 1, maxDepth, seen);
  }
  return output;
}

/**
 * Sanitize a top-level Razorpay card object (the response of
 * `GET /payments/:id/card`). Only non-sensitive display fields survive.
 */
export function sanitizeCardRecord<T>(
  record: T,
  options: SanitizeRecordOptions = {},
): Record<string, unknown> {
  if (!isPlainObject(record)) return {};
  const includeUnmaskedPii = options.includeUnmaskedPii ?? false;
  const seen = new WeakSet<object>();
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    if (!CARD_SAFE_FIELDS.has(key)) continue;
    output[key] = walk(child, includeUnmaskedPii, 1, 8, seen);
  }
  return output;
}

/**
 * Sanitize tool arguments for audit telemetry. Preserves parameter names so
 * operators can see what was queried, but masks PII and removes credentials.
 */
export function sanitizeParams(
  params: Record<string, unknown> | undefined,
  maxDepth = 8,
): Record<string, unknown> {
  if (!params) return {};
  const seen = new WeakSet<object>();

  return sanitizeParamValue(params, 0, maxDepth, seen) as Record<
    string,
    unknown
  >;
}

function sanitizeParamValue(
  value: unknown,
  depth: number,
  maxDepth: number,
  seen: WeakSet<object>,
): unknown {
  if (depth > maxDepth) return '[Truncated]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  if (typeof value !== 'object') return value;

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map((entry) => sanitizeParamValue(entry, depth + 1, maxDepth, seen));
  }

  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:account_number|bank_account_number)$/i.test(key)) {
      const digits = String(child ?? '').replace(/\D/g, '');
      output[key] = digits.length > 4 ? `****${digits.slice(-4)}` : '****';
      continue;
    }

    if (isSensitiveKey(key)) continue;

    if (EMAIL_KEY_RE.test(key)) {
      output[key] = maskEmail(child);
      continue;
    }
    if (CONTACT_KEY_RE.test(key)) {
      output[key] = maskContact(child);
      continue;
    }
    if (key.toLowerCase() === 'notes') {
      output[key] = sanitizeNotes(child, false, depth + 1, seen);
      continue;
    }

    output[key] = sanitizeParamValue(child, depth + 1, maxDepth, seen);
  }
  return output;
}

/** Remove credential/PII values from a logged endpoint URL. */
export function sanitizeEndpoint(endpoint: string): string {
  const redacted = endpoint
    .replace(
      /([?&](?:access_token|token|key|key_secret|secret|email|contact|phone|account_number|bank_account_number)=)[^&]*/gi,
      '$1[REDACTED]',
    )
    .replace(BEARER_RE, '[REDACTED]')
    .replace(LONG_TOKEN_RE, '[REDACTED_TOKEN]');

  return redacted.length > 500 ? `${redacted.slice(0, 500)}…` : redacted;
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}
