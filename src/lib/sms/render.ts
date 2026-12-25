// v2.3-a: the text of an SMS, built only from a saved template: the fixed text cannot change at send time, each {#...#} mark takes one value,
// and a value is refused when it does not fit its DLT tag. Runs in the route and again in the job, always before the send intent.
import { SMS_BODY_MAX } from './config';
import { SMS_TAGS, type SmsRenderCode, type SmsTag, type SmsVariable } from './types';

export class SmsRenderError extends Error {
  constructor(readonly code: SmsRenderCode, readonly variable: string | null = null) { super(code); this.name = 'SmsRenderError'; }
}

const MARK = /\{#\s*([a-z]+)\s*#\}/gi;
/** For #alphanumeric# TRAI's direction of 18 November 2025 says 40; for #numeric# the DLT portals use the same (their guides, not TRAI). */
export const SMS_ALPHANUMERIC_MAX = 40;

/** The tags of the marks in the approved text, in order ('var' is an older mark without a tag); null when the text holds a broken mark. */
export function templateMarks(body: string): (SmsTag | 'var')[] | null {
  const marks = [...body.matchAll(MARK)].map((m) => m[1].toLowerCase());
  if (/\{#|#\}/.test(body.replace(MARK, ''))) return null;
  return marks.every((m) => m === 'var' || (SMS_TAGS as readonly string[]).includes(m)) ? (marks as (SmsTag | 'var')[]) : null;
}

/** Two or more characters before the dot (or a subdomain), so that "B.Com" and "M.Tech" pass. */
const LINK = /:\/\/|\bwww\.|(?<![a-z0-9-])t\.(?:co|me)(?![a-z0-9])|(?:[a-z0-9-]{2}|[a-z0-9]\.[a-z0-9])\.(?:com|in|net|org|co|io|me|ly|info|biz|app|shop|store|link|xyz|online|site|dev|ai|page|gl|us|uk|cc|tv|to|be|club|live|tech|pro|website|cloud|space|top|vip|click|icu|buzz|cyou|sbs|cfd|mobi|loan|digital)(?![a-z0-9])/i;
/** An Indian mobile or toll-free number, also written with spaces, dots, dashes or slashes. */
const PHONE = /(?<!\d)(?:(?:91|0)?[6-9]\d{9}|1800\d{6,7})(?!\d)/;
/** Not a phone number: the digits of an id joined to its letters (ORD8123456789, ORD-8123456789), and a date (9-1-2027, 09/01/27, 2027-01-09). */
const JOINED_ID = /(?<=\p{L}-?)\d{10,}(?!\d)/gu;
const DATE = /(?<!\d[-/.]?)(?:(?:0?[1-9]|[12]\d|3[01])([-/.])(?:0?[1-9]|1[0-2])\1(?:20)?\d\d|20\d\d([-/.])(?:0?[1-9]|1[0-2])\2(?:0?[1-9]|[12]\d|3[01]))(?![-/.]?\d)/g;
const hasContactDetails = (value: string) => LINK.test(value)
  || PHONE.test(value.replace(JOINED_ID, 'x').replace(DATE, 'x').replace(/(?<=\d)[\s()./-]+(?=\d)/g, ''));

function allowedLink(value: string, host: string | null): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return !!host && /^https?:$/.test(url.protocol) && url.hostname === host && !url.username && !url.password && !url.port && !/\s/.test(value);
}

function checkValue(tag: SmsTag, value: string, host: string | null): SmsRenderCode | null {
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value.replace(/[\u200c\u200d]/g, ''))) return 'invalid_value';
  if (tag === 'url' || tag === 'urlott') return allowedLink(value, host) ? null : 'link_not_allowed';
  if (tag === 'cbn') return /^\+?\d{3,15}$/.test(value) ? null : 'invalid_phone_value';
  if (tag === 'numeric' && !/^\d+$/.test(value)) return 'invalid_number_value';
  if (tag === 'email') return value.length <= 254 && /^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(value) ? null : 'invalid_email_value';
  if ([...value].length > SMS_ALPHANUMERIC_MAX) return 'value_too_long';
  return tag !== 'numeric' && hasContactDetails(value) ? 'contact_details_in_value' : null;
}

export interface SmsTemplateText { body: string; variables: SmsVariable[]; url_host: string | null }

export function renderSms(template: SmsTemplateText, values: Record<string, unknown>): string {
  const marks = templateMarks(template.body);
  if (!marks || marks.length !== template.variables.length) throw new SmsRenderError('invalid_value');
  let index = 0;
  const text = template.body.replace(MARK, () => {
    const { name, tag } = template.variables[index++];
    const raw = Object.hasOwn(values, name) ? values[name] : undefined;
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) throw new SmsRenderError('missing_value', name);
    const refused = checkValue(tag, value, template.url_host);
    if (refused) throw new SmsRenderError(refused, name);
    return value;
  });
  if (text.length > SMS_BODY_MAX) throw new SmsRenderError('text_too_long');
  return text;
}

/** An Indian mobile number as 91 and ten digits, or null. Accepts +91, 91, 0 or nothing in front, and spaces, dots or dashes. */
export function indianMobile(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 30 || !/^\+?[\d\s().-]+$/.test(raw.trim())) return null;
  const match = /^(?:91|0)?([6-9]\d{9})$/.exec(raw.replace(/\D/g, ''));
  return match ? `91${match[1]}` : null;
}
