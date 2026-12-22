/**
 * Phase 6 commerce helper.
 * Money is always an integer count of the currency's minor unit (paise, cents,
 * yen, fils). Floats never hold an amount: they are only produced for display
 * by Intl, and parsing works on the decimal string, not on a float. Display
 * formatting lives in src/lib/format/money.ts.
 */

/** ISO 4217 minor-unit exponents that differ from 2. Every other code uses 2. */
const EXPONENT_OVERRIDES: Record<string, number> = {
  // 0 decimals
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0,
  RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  // 3 decimals
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  // 4 decimals
  CLF: 4, UYW: 4,
};

/** Largest amount accepted anywhere (fits a PostgreSQL bigint and a JS safe integer). */
export const MAX_MINOR = Number.MAX_SAFE_INTEGER;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

/** True for a three-letter upper-case ISO 4217 style code. */
export function isCurrencyCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Z]{3}$/.test(value);
}

/** Number of minor-unit digits for `currency` (INR 2, JPY 0, KWD 3). */
export function currencyExponent(currency: string): number {
  const code = currency.toUpperCase();
  if (!isCurrencyCode(code)) throw new MoneyError('Invalid currency code');
  return EXPONENT_OVERRIDES[code] ?? 2;
}

function assertMinor(minor: number | bigint): bigint {
  const value = typeof minor === 'bigint' ? minor : Number.isSafeInteger(minor) ? BigInt(minor) : null;
  if (value === null) throw new MoneyError('Amount must be an integer number of minor units');
  if (value > BigInt(MAX_MINOR) || value < -BigInt(MAX_MINOR)) throw new MoneyError('Amount is out of range');
  return value;
}

/** "1234.5" style decimal string for a minor amount, exact (no float rounding). */
export function minorToDecimalString(minor: number | bigint, currency: string): string {
  const value = assertMinor(minor);
  const exponent = currencyExponent(currency);
  const negative = value < BigInt(0);
  const digits = (negative ? -value : value).toString().padStart(exponent + 1, '0');
  const whole = exponent === 0 ? digits : digits.slice(0, -exponent);
  const fraction = exponent === 0 ? '' : digits.slice(-exponent);
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

/**
 * Read a machine decimal into minor units: Meta, Shopify and WooCommerce payloads, catalogue sync and
 * strings the app built itself. Accepts "1234", "1234.5" and "₹ 1,234.50"; every comma and space is
 * dropped unread and "." is the decimal mark, so "500,00" is 50000 units here. Anything a person typed
 * goes through parseTypedMoney instead. Rejects more decimals than the currency allows and negatives.
 */
export function parseMoney(input: string | number, currency: string): number {
  const exponent = currencyExponent(currency);
  let text = typeof input === 'number' ? String(input) : input;
  if (typeof input === 'number' && !Number.isFinite(input)) throw new MoneyError('Invalid amount');
  text = text.trim().replace(/^[^\d.-]+/, '').replace(/[,\s ]/g, '');
  const match = /^(\d+)(?:\.(\d*))?$/.exec(text);
  if (!match) throw new MoneyError('Invalid amount');
  const [, whole, fraction = ''] = match;
  if (fraction.length > exponent) throw new MoneyError('Too many decimal places for this currency');
  const minor = BigInt(whole + fraction.padEnd(exponent, '0'));
  if (minor > BigInt(MAX_MINOR)) throw new MoneyError('Amount is out of range');
  return Number(minor);
}

/** The regions (src/lib/format/region.ts) that write "1.234,50"; a test checks the set against Intl. */
export const COMMA_DECIMAL_REGIONS: ReadonlySet<string> = new Set(['de-DE', 'fr-FR', 'es-ES', 'pt-BR', 'pt-PT']);

export function usesCommaDecimal(region: string | null | undefined): boolean {
  return region != null && COMMA_DECIMAL_REGIONS.has(region);
}

/** Plain digits, western grouping (1,234,567) or Indian grouping (12,34,567); then an optional ".50". */
const DOT_AMOUNT = /^(\d+|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d?(?:,\d{2})+,\d{3})(?:\.(\d*))?$/;
/** Plain digits, or groups of three split by dots or by spaces (never both); then an optional ",50". */
const COMMA_AMOUNT = /^(\d+|[1-9]\d{0,2}(?:\.\d{3})+|[1-9]\d{0,2}(?: \d{3})+)(?:,(\d*))?$/;

/** Longest amount text read, after its leading symbol or words. */
const MAX_TYPED = 64;

/** The currency's short symbol ("₹", "€", "$"), or its code when it has none. */
function currencySymbol(currency: string): string {
  return new Intl.NumberFormat('en', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' })
    .formatToParts(0).find((part) => part.type === 'currency')?.value ?? currency.toUpperCase();
}

/**
 * The one parser for an amount a person typed, in the number format of `region` (null: "." decimals).
 * Refuses, never guesses: "500,00" is 500 in Germany and refused in India, "1,234" the other way round.
 * After the number only the currency's own code or symbol may stand ("500 INR", "500 ₹"): "500 USD" in a
 * rupee field is refused. Screens call it through src/lib/format/money-input.ts.
 */
export function parseTypedMoney(text: string, currency: string, region: string | null): number {
  const exponent = currencyExponent(currency);
  const comma = usesCommaDecimal(region);
  let value = text.replace(/[\u00a0\u202f\u2009]/g, ' ').trim().replace(/^[^\d.,-]+/, '');
  // API bodies and CSV cells reach this with no length limit of their own.
  if (value.length > MAX_TYPED) throw new MoneyError('Type the amount again');
  const suffix = /[\d.,]$/.test(value) ? undefined : [currency.toUpperCase(), currencySymbol(currency)].find((mark) => value.endsWith(mark));
  if (suffix) value = value.slice(0, -suffix.length).trimEnd();
  if (!comma) value = value.replace(/\s/g, '');
  const match = (comma ? COMMA_AMOUNT : DOT_AMOUNT).exec(value);
  if (!match) throw new MoneyError('Type the amount again');
  const [, whole, fraction = ''] = match;
  // "1.234" with a 3- or 4-decimal currency could be 1.234 or 1234.
  const unclear = comma && exponent >= 3 && /^\d+\.\d{3}$/.test(value);
  if (unclear || fraction.length > exponent) throw new MoneyError('Type the amount again');
  const minor = BigInt(whole.replace(/\D/g, '') + fraction.padEnd(exponent, '0'));
  if (minor > BigInt(MAX_MINOR)) throw new MoneyError('Amount is out of range');
  return Number(minor);
}

/** The text an amount field starts with: parseTypedMoney reads it back in the same region. */
export function typedMoneyText(minor: number | bigint, currency: string, region: string | null): string {
  const text = minorToDecimalString(minor, currency);
  return usesCommaDecimal(region) ? text.replace('.', ',') : text;
}

/**
 * An amount received by the server, in a CSV cell or in stored flow config. These have no region and are
 * always written with ".", so a malformed grouping ("500,00") is refused.
 */
export function parseAmountField(input: string | number, currency: string): number {
  return typeof input === 'number' ? parseMoney(input, currency) : parseTypedMoney(input, currency, null);
}

/** A database bigint (Prisma returns bigint) as a safe JS number. */
export function minorFromDb(value: bigint | number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const big = typeof value === 'bigint' ? value : BigInt(value);
  if (big > BigInt(MAX_MINOR) || big < -BigInt(MAX_MINOR)) throw new MoneyError('Amount is out of range');
  return Number(big);
}

// ---------------------------------------------------------------------------
// Phase 8 pricing arithmetic (design E4). Exact integers only: products run in
// bigint so taxable × rate never loses precision, results are safe numbers.

function nonNegative(value: number | bigint, field: string): bigint {
  const big = typeof value === 'bigint' ? value : Number.isSafeInteger(value) ? BigInt(value) : null;
  if (big === null || big < BigInt(0)) throw new MoneyError(`${field} must be a non-negative integer`);
  return big;
}

function toSafe(value: bigint): number {
  if (value > BigInt(MAX_MINOR)) throw new MoneyError('Amount is out of range');
  return Number(value);
}

/** round(n / d) with halves rounded up, for non-negative n and positive d: (2n + d) div 2d. */
export function roundHalfUp(numerator: number | bigint, denominator: number | bigint): number {
  const n = nonNegative(numerator, 'numerator');
  const d = nonNegative(denominator, 'denominator');
  if (d === BigInt(0)) throw new MoneyError('denominator must be positive');
  return toSafe((BigInt(2) * n + d) / (BigInt(2) * d));
}

/** round(a × b / d) half up, computed exactly (e.g. tax = mulDivHalfUp(taxable, bps, 10000)). */
export function mulDivHalfUp(a: number | bigint, b: number | bigint, d: number | bigint): number {
  return roundHalfUp(nonNegative(a, 'a') * nonNegative(b, 'b'), d);
}

/**
 * Split `total` across lines in proportion to `weights` (largest remainder):
 * each share is floor(total × w / Σw), then the leftover units go one each to
 * the largest remainders, ties to the lower index. The shares always sum to
 * exactly `total`. All inputs are non-negative integers; a zero total gives
 * zeros, and a positive total needs a positive weight sum.
 */
export function allocateLargestRemainder(total: number, weights: readonly number[]): number[] {
  const t = nonNegative(total, 'total');
  const w = weights.map((x) => nonNegative(x, 'weight'));
  const sum = w.reduce((a, b) => a + b, BigInt(0));
  if (t === BigInt(0)) return w.map(() => 0);
  if (sum === BigInt(0)) throw new MoneyError('Cannot allocate across zero weights');
  const shares = w.map((x) => (t * x) / sum);
  const remainders = w.map((x, index) => ({ index, rem: (t * x) % sum }));
  let left = t - shares.reduce((a, b) => a + b, BigInt(0));
  remainders.sort((a, b) => (a.rem === b.rem ? a.index - b.index : a.rem > b.rem ? -1 : 1));
  for (const { index } of remainders) {
    if (left === BigInt(0)) break;
    shares[index] += BigInt(1);
    left -= BigInt(1);
  }
  return shares.map(toSafe);
}
