// ie-g: the IndiaMART Lead Manager Pull API, version 2 (https://help.indiamart.com/knowledge-base/lms-crm-integration-v2/).
//
// Confirmed by that page: the address and its three parameters, both time formats (IST), at most 7 days per call, one call every 5 minutes
// (429), a 15 minute block after more than 5 calls a minute (429 "Too Many Requests"), a key that expires after 7 days without use (401),
// the CODE / RESPONSE envelope, the enquiry types, and that UNIQUE_QUERY_ID, QUERY_TYPE, QUERY_TIME, SENDER_NAME ('IndiaMART Buyer' when
// unknown), SENDER_COUNTRY_ISO and either SENDER_MOBILE or SENDER_EMAIL are always there.
// Assumed until a real seller key was tried: the names of the optional fields (SENDER_COMPANY, SENDER_CITY, SENDER_STATE, SUBJECT,
// QUERY_PRODUCT_NAME, QUERY_MESSAGE), that QUERY_TIME reads "YYYY-MM-DD HH:MM:SS" in IST, and that SENDER_MOBILE reads "+91-9876543210".
// Anything that does not match is stored as empty, never guessed.
//
// Every call goes through crmFetch: https to the one host, no redirects, no private addresses, 10 s, a size cap. The key travels in the
// query string (IndiaMART offers no other way), so nothing here logs and nothing returned or thrown carries the address or their text.
import { createHash } from 'node:crypto';
import { crmFetch, parseObject, type CrmAnswer } from '@/lib/integrations/crm/http';
import { CrmError } from '@/lib/integrations/crm/types';
import { parseInternationalPhone } from '@/lib/whatsapp/phone-utils';
import { MIN_CALL_GAP_MS } from './config';

export const INDIAMART_HOST = 'mapi.indiamart.com';
const ADAPTER = { hostAllowed: (host: string) => host === INDIAMART_HOST };
const BASE = `https://${INDIAMART_HOST}/wservce/crm/crmListing/v2/`;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const MAX_LEADS = 5_000;
const IST_MS = 5.5 * 3_600_000;
const MINUTE = 60_000;

/** The key as pasted, or null for anything that cannot be one. */
export function parseIndiamartKey(raw: unknown): string | null {
  const key = typeof raw === 'string' ? raw.trim() : '';
  return /^[A-Za-z0-9+/=_-]{16,200}$/.test(key) ? key : null;
}

/** Tells two keys apart without storing either in the clear. */
export const indiamartKeyFingerprint = (key: string): string => createHash('sha256').update(key).digest('hex');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n: number) => String(n).padStart(2, '0');

/** '01-Jan-202215:50:00': IndiaMART's own format, in Indian time, with no space before the hour. */
export function formatIstStamp(date: Date): string {
  const ist = new Date(date.getTime() + IST_MS);
  return `${two(ist.getUTCDate())}-${MONTHS[ist.getUTCMonth()]}-${ist.getUTCFullYear()}`
    + `${two(ist.getUTCHours())}:${two(ist.getUTCMinutes())}:${two(ist.getUTCSeconds())}`;
}

export function indiamartUrl(key: string, start: Date, end: Date): string {
  // A key holds + and =, which a query string would read as something else.
  return `${BASE}?glusr_crm_key=${encodeURIComponent(key)}&start_time=${formatIstStamp(start)}&end_time=${formatIstStamp(end)}`;
}

export type IndiamartFailure = 'key_invalid' | 'throttled' | 'blocked' | 'bad_request' | 'too_large' | 'retry';

/** What an answer means. Their CODE wins over the HTTP status; their MESSAGE is read here and goes no further. */
export function classifyIndiamartAnswer(httpStatus: number, body: string): 'leads' | 'empty' | IndiamartFailure {
  const json = parseObject(body);
  const own = json?.CODE === undefined || json.CODE === null || json.CODE === '' ? NaN : Number(json.CODE);
  const code = Number.isInteger(own) ? own : httpStatus;
  if (code === 200) return Array.isArray(json?.RESPONSE) ? 'leads' : 'retry';
  if (code === 204) return 'empty';
  // A bare HTTP 403 can come from a proxy or firewall in between: only IndiaMART's own 403 says the key is refused.
  if (code === 401 || own === 403) return 'key_invalid';
  if (code === 429) {
    const message = typeof json?.MESSAGE === 'string' ? json.MESSAGE : '';
    return json?.APP_AUTH_FAILURE_CODE !== undefined || /too\s+many\s+requests/i.test(message) ? 'blocked' : 'throttled';
  }
  return code === 400 ? 'bad_request' : 'retry';
}

export interface IndiamartLead {
  uniqueQueryId: string;
  queryType: string | null;
  queryTime: Date | null;
  name: string | null;
  /** Digits with the country code. */
  phone: string | null;
  email: string | null;
  company: string | null;
  city: string | null;
  state: string | null;
  countryIso: string | null;
  subject: string | null;
  product: string | null;
  message: string | null;
}

/** Text without control characters, a <br> as a line break, cut to the column's length. */
function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.replace(/<br\s*\/?>/gi, '\n').replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  return clean.slice(0, max).trim() || null;
}
const line = (value: unknown, max: number): string | null => text(typeof value === 'string' ? value.replace(/\s+/g, ' ') : value, max);

function queryTime(value: unknown): Date | null {
  const match = typeof value === 'string' ? /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(value.trim()) : null;
  const time = match ? Date.parse(`${match[1]}T${match[2]}+05:30`) : NaN;
  // A time in the future was read wrongly: it would make an old enquiry look new.
  return Number.isNaN(time) || time > Date.now() + 10 * MINUTE ? null : new Date(time);
}

/** One enquiry, or null when it has no usable id. */
export function parseIndiamartLead(raw: unknown): IndiamartLead | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.UNIQUE_QUERY_ID === 'number' ? String(r.UNIQUE_QUERY_ID) : r.UNIQUE_QUERY_ID;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const type = typeof r.QUERY_TYPE === 'string' ? r.QUERY_TYPE.trim().toUpperCase() : '';
  const iso = typeof r.SENDER_COUNTRY_ISO === 'string' ? r.SENDER_COUNTRY_ISO.trim().toUpperCase() : '';
  const name = line(r.SENDER_NAME, 200);
  const mobile = typeof r.SENDER_MOBILE === 'string' || typeof r.SENDER_MOBILE === 'number' ? String(r.SENDER_MOBILE).trim() : '';
  const digits = mobile.replace(/[\s().-]/g, '');
  const email = typeof r.SENDER_EMAIL === 'string' ? r.SENDER_EMAIL.trim() : '';
  return {
    uniqueQueryId: id,
    queryType: /^[A-Z]{1,8}$/.test(type) ? type : null,
    queryTime: queryTime(r.QUERY_TIME),
    name: name && name.toLowerCase() !== 'indiamart buyer' ? name : null,
    // A number without its country code counts only when IndiaMART itself says the buyer is in India.
    phone: parseInternationalPhone(mobile) ?? (iso === 'IN' && /^[6-9]\d{9}$/.test(digits) ? `91${digits}` : null),
    email: /^[^\s@\u0000-\u001f\u007f]{1,64}@[^\s@\u0000-\u001f\u007f]{1,255}$/.test(email) ? email : null,
    company: line(r.SENDER_COMPANY, 200),
    city: line(r.SENDER_CITY, 100),
    state: line(r.SENDER_STATE, 100),
    countryIso: /^[A-Z]{2}$/.test(iso) ? iso : null,
    subject: line(r.SUBJECT, 500),
    product: line(r.QUERY_PRODUCT_NAME, 500),
    message: text(r.QUERY_MESSAGE, 4000),
  };
}

export type IndiamartAnswer = { kind: 'leads'; leads: IndiamartLead[] } | { kind: 'empty' } | { kind: IndiamartFailure };

/** The enquiries between two times: all of them, or 'too_large' (ask for a shorter time). A provider or network problem is an answer too, never an exception. */
export async function fetchIndiamartLeads(key: string, start: Date, end: Date): Promise<IndiamartAnswer> {
  let answer: CrmAnswer;
  try {
    answer = await crmFetch(ADAPTER, indiamartUrl(key, start, end), { method: 'GET' }, MAX_ANSWER_BYTES);
  } catch (error) {
    return { kind: error instanceof CrmError && error.code === 'bad_answer' ? 'too_large' : 'retry' };
  }
  const kind = classifyIndiamartAnswer(answer.status, answer.body);
  if (kind !== 'leads') return { kind };
  const rows = parseObject(answer.body)?.RESPONSE as unknown[];
  // Never cut off: the caller would move on past the rest.
  if (rows.length > MAX_LEADS) return { kind: 'too_large' };
  return { kind, leads: rows.map(parseIndiamartLead).filter((lead): lead is IndiamartLead => lead !== null) };
}

/** How long to leave the key alone after an answer. `failureCount`: the failures in a row before this one. */
export function nextPullDelayMs(kind: IndiamartAnswer['kind'], failureCount: number): number {
  const n = Math.max(0, failureCount);
  switch (kind) {
    case 'throttled': return Math.min(6 * 2 ** Math.min(n, 3), 60) * MINUTE;
    case 'blocked': return 20 * MINUTE;
    case 'retry': return Math.min(10 * 2 ** Math.min(n, 3), 60) * MINUTE;
    case 'bad_request': return 60 * MINUTE;
    case 'too_large': return MIN_CALL_GAP_MS;
    default: return 10 * MINUTE;
  }
}
