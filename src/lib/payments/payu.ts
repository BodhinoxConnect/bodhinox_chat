import { createHash, timingSafeEqual } from 'node:crypto';
import { leaseFetch as fetch } from '@/lib/jobs/lease';
import { isStaging } from '@/lib/runtime/app-env';
import type { CreatePaymentLinkResult, RazorpayLinkPayment, RazorpayLinkStatus, RazorpayPaymentLink, RejectReason } from './razorpay';

/**
 * PayU Payment Links client (v1.5-h, behind PAYU_ENABLED). Server only: the salt, the OAuth client secret and
 * the access token never leave the server and are never logged or put in an error message; neither are
 * customer details (none are ever sent: we deliver the link over WhatsApp).
 *
 * Built against PayU's public docs (docs.payu.in, checked 2026-12-18). The fetch, transactions and cancel
 * response shapes are not documented: anything that cannot be parsed counts as an 'unknown' outcome or
 * status, which changes nothing. A link is created again only after PayU definitely says "not found".
 *
 * Idempotency: our reference id is PayU's invoiceNumber (merchant-chosen, unique) and also udf1, so the
 * link id is the reference itself, and a lookup by reference is a fetch by invoiceNumber.
 */

const TIMEOUT_MS = 15_000;
/** Same as links.ts MAX_EXPIRE_MINUTES (not imported: links.ts imports this module through link-provider.ts). */
const MAX_EXPIRE_MS = 60 * 24 * 180 * 60_000;
/** The token is refreshed this long before PayU says it expires. */
const TOKEN_SKEW_MS = 5 * 60_000;
const SCOPE = 'create_payment_links update_payment_links read_payment_links';

const HOSTS = {
  test: { accounts: 'https://uat-accounts.payu.in', api: 'https://uatoneapi.payu.in' },
  live: { accounts: 'https://accounts.payu.in', api: 'https://oneapi.payu.in' },
} as const;

export interface PayuSecrets {
  /** The merchant key (public): payment_providers.key_id. */
  merchantKey: string;
  /** Webhook hash salt (key_secret_enc). */
  salt: string;
  /** The MID, digits (merchant_id). */
  merchantId: string;
  clientId: string;
  clientSecret: string;
  mode: 'test' | 'live';
}

export type PayuOAuth = Pick<PayuSecrets, 'clientId' | 'clientSecret' | 'mode'>;

export class PayuError extends Error {
  constructor(public readonly reason: RejectReason | 'unknown', public readonly httpStatus: number | null) {
    super(reason === 'unknown' ? 'PayU outcome unknown' : `PayU rejected the request (${reason})`);
    this.name = 'PayuError';
  }
}

/** PayU payment ids as stored: 'payu_' + mihpayid, never colliding with Razorpay's 'pay_' ids. */
export const PAYU_PAYMENT_ID = /^payu_[0-9]{1,30}$/;
const MIHPAYID = /^\d{1,30}$/;
const REFERENCE = /^[A-Za-z0-9_-]{16,40}$/;
/** How long past a link's expiryDate an active:true link still counts as live (timezone assumption margin). */
const EXPIRY_MARGIN_SEC = 3600;
const NOT_FOUND = /not\s*found|does not exist|invalid invoice/i;
const DUPLICATE = /already|duplicate|exist/i;
const DECIMAL = /^\d+(\.\d{1,2})?$/;

// ---------------------------------------------------------------------------
// Amounts and dates

/** Minor units (paise) to PayU's rupee amount. INR only. */
export function toPayuAmount(amountMinor: number): number {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new PayuError('invalid_request', null);
  return amountMinor / 100;
}

/** PayU's rupee amount (a decimal string, or a number) to minor units, or null when it is not a plain amount. Never sums floats. */
export function fromPayuAmount(value: unknown): number | null {
  let text: string;
  if (typeof value === 'string') text = value.trim();
  else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) text = String(value);
  else return null;
  if (!DECIMAL.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(minor) ? minor : null;
}

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
const pad = (n: number) => String(n).padStart(2, '0');

/** 'YYYY-MM-DD HH:mm:ss' in Asia/Kolkata (PayU's expiryDate; the timezone is assumed IST until confirmed). */
export function istDateTime(date: Date): string {
  const d = new Date(date.getTime() + IST_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** Unix seconds for an IST 'YYYY-MM-DD HH:mm:ss', or null. */
export function parseIstDateTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  const ms = Date.UTC(y, mo - 1, d, h, mi, s) - IST_OFFSET_MS;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  // Refuse rolled-over values such as 2026-02-31.
  if (istDateTime(new Date(ms)) !== `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}`) return null;
  return Math.floor(ms / 1000);
}

// ---------------------------------------------------------------------------
// OAuth token (in-process cache)

const tokens = new Map<string, { token: string; expiresAt: number }>();

/** Keyed by the whole credential, so a workspace that types another's client id with a wrong secret never reuses its token. */
const tokenKey = (c: PayuOAuth) => createHash('sha256').update(`${c.mode}|${c.clientId}|${c.clientSecret}`).digest('hex');

/** Test hook: forget every cached token. */
export function clearPayuTokenCache(): void {
  tokens.clear();
}

function checkMode(mode: string): void {
  if (mode !== 'test' && mode !== 'live') throw new PayuError('auth', null);
  // Staging (APP_ENV) only ever uses PayU test credentials; live is refused before any request.
  if (isStaging() && mode !== 'test') throw new PayuError('auth', null);
}

async function accessToken(creds: PayuOAuth, now = Date.now(), fresh = false): Promise<string> {
  if (!creds.clientId || !creds.clientSecret) throw new PayuError('auth', null);
  checkMode(creds.mode);
  const key = tokenKey(creds);
  const cached = tokens.get(key);
  if (!fresh && cached && cached.expiresAt - TOKEN_SKEW_MS > now) return cached.token;
  let response: Response;
  try {
    response = await fetch(`${HOSTS[creds.mode].accounts}/oauth/token`, {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ client_id: creds.clientId, client_secret: creds.clientSecret, grant_type: 'client_credentials', scope: SCOPE }).toString(),
    });
  } catch {
    throw new PayuError('unknown', null);
  }
  const body = (await response.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
  if (response.status >= 500) throw new PayuError('unknown', response.status);
  if (response.status === 429) throw new PayuError('rate_limited', response.status);
  if (!response.ok) throw new PayuError('auth', response.status);
  if (!body || typeof body.access_token !== 'string' || !body.access_token) throw new PayuError('unknown', response.status);
  const seconds = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600;
  tokens.set(key, { token: body.access_token, expiresAt: now + seconds * 1000 });
  return body.access_token;
}

// ---------------------------------------------------------------------------
// API calls

type Json = Record<string, unknown>;

/**
 * A refusal with PayU's own answer. 'not_found' only when PayU's JSON envelope says so: a bare 404 (a wrong
 * path or a gateway route miss) proves nothing about the link, so it is 'unknown' and nothing is re-created.
 */
function rejection(status: number, body: Json | null): PayuError {
  const text = body && typeof body === 'object' && typeof body.message === 'string' ? body.message : '';
  if (NOT_FOUND.test(text)) return new PayuError('not_found', status);
  if (status === 404) return new PayuError('unknown', status);
  if (DUPLICATE.test(text)) return new PayuError('duplicate_reference', status);
  return new PayuError('invalid_request', status);
}

/** One API call; returns the body of a status:0 answer. Throws PayuError (never with provider text, a secret or the token). */
async function call(secrets: PayuSecrets, path: string, init: { method?: string; body?: unknown } = {}): Promise<Json> {
  if (!/^\d{1,20}$/.test(secrets.merchantId)) throw new PayuError('auth', null);
  const token = await accessToken(secrets);
  let response: Response;
  try {
    response = await fetch(`${HOSTS[secrets.mode].api}${path}`, {
      method: init.method ?? 'GET',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${token}`,
        merchantId: secrets.merchantId,
        Accept: 'application/json',
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch {
    throw new PayuError('unknown', null);
  }
  const body = (await response.json().catch(() => null)) as Json | null;
  if (response.status >= 500) throw new PayuError('unknown', response.status);
  if (response.status === 401 || response.status === 403) {
    tokens.delete(tokenKey(secrets));
    throw new PayuError('auth', response.status);
  }
  if (response.status === 429) throw new PayuError('rate_limited', response.status);
  const envelope = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!response.ok) throw rejection(response.status, envelope);
  if (!envelope) throw new PayuError('unknown', response.status);
  // A refusal can come back with HTTP 200.
  if (envelope.status === -1 || envelope.status === '-1') throw rejection(response.status, envelope);
  if (envelope.status !== 0 && envelope.status !== '0') throw new PayuError('unknown', response.status);
  return envelope;
}

interface PayuTxn { mihpayid: string; amountMinor: number; captured: boolean; failed: boolean }

function txnStatus(raw: Json): { captured: boolean; failed: boolean } {
  const status = typeof raw.status === 'string' ? raw.status.toLowerCase() : '';
  const unmapped = typeof raw.unmappedstatus === 'string' ? raw.unmappedstatus.toLowerCase() : '';
  const captured = status === 'success' || unmapped === 'captured';
  return { captured, failed: !captured && ['failure', 'failed', 'dropped', 'bounced'].some((s) => s === status || s === unmapped) };
}

/** Transactions from an (assumed) txns answer, or null when the shape is not recognised. */
function parseTxns(body: Json): PayuTxn[] | null {
  const result = body.result as unknown;
  const list = Array.isArray(result) ? result
    : result && typeof result === 'object'
      ? ['data', 'transactions', 'txns', 'rows'].map((k) => (result as Json)[k]).find(Array.isArray)
      : null;
  if (!Array.isArray(list)) return null;
  const out: PayuTxn[] = [];
  for (const item of list.slice(0, 50)) {
    const t = item as Json | null;
    if (!t || typeof t !== 'object') return null;
    const idRaw = [t.mihpayid, t.payuId, t.id].find((v) => (typeof v === 'string' || typeof v === 'number') && MIHPAYID.test(String(v)));
    const amountMinor = fromPayuAmount(t.amount ?? t.transactionAmount);
    if (idRaw === undefined || amountMinor === null) return null;
    out.push({ mihpayid: String(idRaw), amountMinor, ...txnStatus(t) });
  }
  return out;
}

function deriveStatus(link: Json, totalMinor: number | null, capturedMinor: number, nowSec: number): RazorpayLinkStatus | 'unknown' {
  if (totalMinor !== null && totalMinor > 0 && capturedMinor >= totalMinor) return 'paid';
  if (capturedMinor > 0) return 'partially_paid';
  if (link.active === true) {
    // PayU may leave active:true after the expiry date (undocumented). Past it by more than the IST-assumption
    // margin, the link counts as expired; a late payment on it is still settled (payu-events, settle.ts).
    const expiry = parseIstDateTime(link.expiryDate);
    return expiry !== null && expiry + EXPIRY_MARGIN_SEC <= nowSec ? 'expired' : 'created';
  }
  if (link.active === false) {
    const expiry = parseIstDateTime(link.expiryDate);
    return expiry !== null && expiry <= nowSec ? 'expired' : 'cancelled';
  }
  return 'unknown';
}

function toLink(raw: Json, txns: PayuTxn[], now = Date.now()): RazorpayPaymentLink {
  if (typeof raw.invoiceNumber !== 'string' || !REFERENCE.test(raw.invoiceNumber)) throw new PayuError('unknown', null);
  const totalMinor = fromPayuAmount(raw.totalAmount ?? raw.subAmount);
  const captured = txns.filter((t) => t.captured).reduce((sum, t) => sum + t.amountMinor, 0);
  return {
    id: raw.invoiceNumber,
    shortUrl: typeof raw.paymentLink === 'string' && /^https:\/\/\S{1,490}$/.test(raw.paymentLink) ? raw.paymentLink : null,
    status: deriveStatus(raw, totalMinor, captured, Math.floor(now / 1000)),
    amountMinor: totalMinor ?? 0,
    amountPaidMinor: captured,
    currency: typeof raw.currency === 'string' && /^[A-Z]{3}$/.test(raw.currency) ? raw.currency : 'INR',
    referenceId: raw.invoiceNumber,
    expireBy: parseIstDateTime(raw.expiryDate),
    payments: txns.map((t): RazorpayLinkPayment => ({
      paymentId: `payu_${t.mihpayid}`, amountMinor: t.amountMinor, status: t.captured ? 'captured' : t.failed ? 'failed' : 'other',
    })),
  };
}

export interface CreatePayuLinkArgs {
  amountMinor: number;
  currency: string;
  description?: string;
  referenceId: string;
  expireBy?: Date;
}

function validateCreate(args: CreatePayuLinkArgs): void {
  const invalid = () => new PayuError('invalid_request', null);
  if (args.currency !== 'INR') throw invalid();
  if (!Number.isSafeInteger(args.amountMinor) || args.amountMinor <= 0) throw invalid();
  if (!REFERENCE.test(args.referenceId)) throw invalid();
  if (args.description && args.description.length > 2048) throw invalid();
  if (args.expireBy && args.expireBy.getTime() < Date.now() + 15 * 60_000) throw invalid();
}

/** The create body (exported for tests): no customer block, no redirect URLs, PayU's own delivery off, udf1 = our reference. */
export function createBody(args: CreatePayuLinkArgs, now = Date.now()): Json {
  return {
    subAmount: toPayuAmount(args.amountMinor),
    description: args.description?.trim() || 'Payment',
    source: 'API',
    invoiceNumber: args.referenceId,
    expiryDate: istDateTime(args.expireBy ?? new Date(now + MAX_EXPIRE_MS)),
    currency: 'INR',
    isPartialPaymentAllowed: false,
    maxPaymentsAllowed: 1,
    viaEmail: false,
    viaSms: false,
    viaWhatsapp: false,
    udf: { udf1: args.referenceId },
  };
}

/** Creates a link. Never throws for provider outcomes (see CreatePaymentLinkResult); throws PayuError for bad input before any request. */
export async function createPayuLink(secrets: PayuSecrets, args: CreatePayuLinkArgs): Promise<CreatePaymentLinkResult> {
  validateCreate(args);
  try {
    const body = await call(secrets, '/payment-links', { method: 'POST', body: createBody(args) });
    const result = body.result as Json | null;
    if (!result || result.invoiceNumber !== args.referenceId) return { outcome: 'unknown' };
    const link = toLink({ active: true, ...result }, []);
    return { outcome: 'created', link };
  } catch (error) {
    if (error instanceof PayuError && error.reason !== 'unknown' && error.httpStatus !== null)
      return { outcome: 'rejected', reason: error.reason, httpStatus: error.httpStatus };
    return { outcome: 'unknown' };
  }
}

async function fetchTxns(secrets: PayuSecrets, invoice: string): Promise<PayuTxn[]> {
  let body: Json;
  try {
    body = await call(secrets, `/payment-links/${invoice}/txns`);
  } catch (error) {
    // One docs page names the path /transactions instead (a bare 404 there is a route miss, now 'unknown').
    if (!(error instanceof PayuError) || (error.reason !== 'not_found' && error.httpStatus !== 404)) throw error;
    try {
      body = await call(secrets, `/payment-links/${invoice}/transactions`);
    } catch (second) {
      // The link exists (it was just read), so a missing transactions list is not "not found".
      if (second instanceof PayuError && second.reason === 'not_found') throw new PayuError('unknown', second.httpStatus);
      throw second;
    }
  }
  const txns = parseTxns(body);
  if (!txns) throw new PayuError('unknown', null);
  return txns;
}

/** Reads one link (by invoiceNumber = our reference) and its transactions. Throws PayuError ('not_found' only for the link itself). */
export async function fetchPayuLink(secrets: PayuSecrets, invoice: string): Promise<RazorpayPaymentLink> {
  if (!REFERENCE.test(invoice)) throw new PayuError('invalid_request', null);
  const body = await call(secrets, `/payment-links/${invoice}`);
  const result = body.result as Json | null;
  if (!result || typeof result !== 'object' || result.invoiceNumber !== invoice) throw new PayuError('unknown', null);
  return toLink(result, await fetchTxns(secrets, invoice));
}

/** The link for our reference, or null only when PayU definitely says it does not exist. Throws PayuError otherwise. */
export async function fetchPayuLinkByReference(secrets: PayuSecrets, referenceId: string): Promise<RazorpayPaymentLink | null> {
  try {
    return await fetchPayuLink(secrets, referenceId);
  } catch (error) {
    if (error instanceof PayuError && error.reason === 'not_found') return null;
    throw error;
  }
}

/** Deactivates an unpaid link ("Update a Payment Link" with active:false), then reads it again. Throws PayuError. */
export async function cancelPayuLink(secrets: PayuSecrets, invoice: string): Promise<RazorpayPaymentLink> {
  if (!REFERENCE.test(invoice)) throw new PayuError('invalid_request', null);
  await call(secrets, `/payment-links/${invoice}`, { method: 'PUT', body: { active: false } });
  return fetchPayuLink(secrets, invoice);
}

/** Checks the OAuth client with a fresh token. Only says whether it works; never echoes provider text. */
export async function testCredentials(creds: PayuOAuth): Promise<{ ok: true } | { ok: false; reason: 'auth' | 'unreachable' }> {
  try {
    await accessToken(creds, Date.now(), true);
    return { ok: true };
  } catch (error) {
    if (error instanceof PayuError && error.reason === 'auth') return { ok: false, reason: 'auth' };
    return { ok: false, reason: 'unreachable' };
  }
}

// ---------------------------------------------------------------------------
// Webhooks

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/**
 * Verifies PayU's SHA-512 reverse hash of a form-urlencoded payment webhook:
 * [additionalCharges|]salt|status|udf10|…|udf1|email|firstname|productinfo|amount|txnid|key, compared in constant time.
 * The posted key must be the workspace's merchant key. Never throws.
 */
export function verifyPayuWebhookHash(params: Record<string, string>, merchantKey: string, salt: string): boolean {
  try {
    if (!merchantKey || !salt || str(params.key) !== merchantKey) return false;
    const given = str(params.hash).trim().toLowerCase();
    if (!/^[0-9a-f]{128}$/.test(given)) return false;
    const udfs = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => str(params[`udf${n}`]));
    const fields = [salt, str(params.status), ...udfs, str(params.email), str(params.firstname), str(params.productinfo),
      str(params.amount), str(params.txnid), str(params.key)];
    const additional = str(params.additionalCharges);
    const input = (additional ? `${additional}|` : '') + fields.join('|');
    const expected = Buffer.from(createHash('sha512').update(input).digest('hex'), 'utf8');
    const got = Buffer.from(given, 'utf8');
    return got.length === expected.length && timingSafeEqual(got, expected);
  } catch {
    return false;
  }
}

export interface PayuWebhookEvent {
  txnid: string;
  mihpayid: string;
  status: string;
  unmappedstatus: string | null;
  /** Our reference, only when it looks like one. */
  udf1: string | null;
  /** Minor units, or null when not a plain amount. */
  amountMinor: number | null;
}

/** The ids, status and amount of a verified webhook, or null when they are malformed. Never keeps email, phone, name or address. */
export function parsePayuWebhook(params: Record<string, string>): PayuWebhookEvent | null {
  const txnid = str(params.txnid);
  const mihpayid = str(params.mihpayid);
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(txnid) || !MIHPAYID.test(mihpayid)) return null;
  const status = str(params.status).toLowerCase().slice(0, 32);
  const unmapped = str(params.unmappedstatus).toLowerCase();
  const udf1 = str(params.udf1);
  return {
    txnid, mihpayid, status,
    unmappedstatus: /^[a-z_]{1,32}$/.test(unmapped) ? unmapped : null,
    udf1: REFERENCE.test(udf1) ? udf1 : null,
    amountMinor: fromPayuAmount(params.amount),
  };
}
