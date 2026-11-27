/**
 * Minor-unit money helpers.
 *
 * Razorpay returns amounts in the currency's smallest unit (paise for INR,
 * cents for USD, etc.). The connector never converts the raw field; it adds
 * `*_major` display helpers alongside the untouched integer value.
 */

const CURRENCY_EXPONENTS: Record<string, number> = {
  BHD: 3,
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  IQD: 3,
  ISK: 0,
  JOD: 3,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  PYG: 0,
  RWF: 0,
  TND: 3,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
};

export const MONEY_FIELDS = new Set([
  'amount',
  'amount_paid',
  'amount_due',
  'amount_refunded',
  'base_amount',
  'fee',
  'tax',
  'credit',
  'debit',
  'refunded_amount',
  'settled_amount',
  'net_amount',
  'gross_amount',
  'unit_amount',
  'first_payment_min_amount',
  'payment_amount',
]);

export function currencyExponent(currency: string | null | undefined): number {
  if (!currency) return 2;
  return CURRENCY_EXPONENTS[currency.toUpperCase()] ?? 2;
}

/** Convert an integer minor-unit amount to a major-unit number. */
export function toMajorUnits(
  minor: number,
  currency: string | null | undefined = 'INR',
): number {
  const exponent = currencyExponent(currency);
  if (!Number.isFinite(minor)) return 0;
  if (exponent === 0) return Math.round(minor);
  const divisor = 10 ** exponent;
  return Number((minor / divisor).toFixed(exponent));
}

/** Convert a major-unit amount to integer minor units. */
export function fromMajorUnits(
  major: number,
  currency: string | null | undefined = 'INR',
): number {
  const exponent = currencyExponent(currency);
  if (!Number.isFinite(major)) return 0;
  return Math.round(major * 10 ** exponent);
}

export function formatMinorUnits(
  minor: number,
  currency: string | null | undefined = 'INR',
  locale = 'en-IN',
): string {
  const major = toMajorUnits(minor, currency);
  try {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: (currency || 'INR').toUpperCase(),
      minimumFractionDigits: currencyExponent(currency),
      maximumFractionDigits: currencyExponent(currency),
    }).format(major);
  } catch {
    return `${major} ${(currency || 'INR').toUpperCase()}`;
  }
}

/**
 * Deep-clone a record and add `*_major` companions for known money fields.
 * Existing fields are never mutated or overwritten.
 */
export function enrichMoneyRecord<T>(
  record: T,
  fallbackCurrency: string | null | undefined = 'INR',
  maxDepth = 6,
): T {
  return walk(record, fallbackCurrency, 0, maxDepth) as T;
}

function walk(
  value: unknown,
  inheritedCurrency: string | null | undefined,
  depth: number,
  maxDepth: number,
): unknown {
  if (depth > maxDepth) return value;

  if (Array.isArray(value)) {
    return value.map((entry) =>
      walk(entry, inheritedCurrency, depth + 1, maxDepth),
    );
  }

  if (!isPlainObject(value)) return value;

  const currency =
    typeof value.currency === 'string' && value.currency.length > 0
      ? value.currency
      : inheritedCurrency;

  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    output[key] = walk(child, currency, depth + 1, maxDepth);
  }

  for (const field of MONEY_FIELDS) {
    const amount = output[field];
    if (typeof amount === 'number' && Number.isInteger(amount)) {
      const majorKey = `${field}_major`;
      if (!(majorKey in output)) {
        output[majorKey] = toMajorUnits(amount, currency);
      }
    }
  }

  return output;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}
