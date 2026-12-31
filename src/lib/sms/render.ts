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

// Links and phone numbers in a value. Both are looked for in a plain copy of it (see plain()); the text that is sent stays as typed.
/** Link endings that count without a path too. Unknown ones count only with a path (UNKNOWN_LINK). */
const ENDINGS = 'com|in|net|org|co|io|me|ly|info|biz|app|shop|store|link|xyz|online|site|dev|ai|page|gl|us|uk|cc|tv|to|be|club|live|tech|pro|website|cloud'
  + '|space|top|vip|click|icu|buzz|cyou|sbs|cfd|mobi|loan|digital|win|bid|fun|zip|gd|gy|ee|mp|ru|cn|su|pw|tk|gq|ws|xn--[a-z0-9-]+';
const LINKS = [
  /:\/\/|\bwww\.|(?<![a-z0-9-])t\.(?:co|me)(?![a-z0-9])/i,
  // Two or more characters before the dot (or a subdomain), so that "b.com" and "m.tech" pass; with a path any name counts (x.com/a).
  new RegExp(`(?:[\\p{L}\\p{M}\\d-]{2}|[a-z0-9]\\.[a-z0-9])\\.(?:${ENDINGS})(?![a-z0-9])|[a-z0-9]\\.(?:${ENDINGS})(?::\\d+)?[/?]\\S`, 'iu'),
  /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\/\S/,
];
/** name.ending/path with any other ending, but not a house number ("Flat.No/12"). A single letter counts only in lower case (s.id/x, not S.Sharma/A). */
const UNKNOWN_LINK = /(?<![\p{L}\p{M}\d-])(?=[\d-]*\p{L})(?:[\p{L}\p{M}\d-]{2,}|(?<!\/)\p{Ll})\.(?![Nn][Oo][Ss]?\/\d)[A-Za-z]{2,}(?::\d+)?\/[^\s-]/u;
/** A title or a short address word is not the name of a site: "Dr.Rao/Mrs.Rao", "Opp.Temple/Main Rd". */
const SHORT_WORD = /(?<![\p{L}\p{M}\d.-])(?:mr|mrs|ms|dr|smt|shri|sri|prof|adv|er|md|st|opp|nr|no|rs)\./giu;
/** Initials with a capital word are a name or a degree: "J.P.Tech", "A.K.Store", "B.Com/M.Com". */
const INITIALS = /(?<![\p{L}\p{M}\d.-])(?:[A-Z]\.){1,4}[A-Z][A-Za-z]*(?:\/(?:[A-Z]\.){1,4}[A-Z][A-Za-z]*)*(?![\p{L}\p{M}\d/?:-]|\.[\p{L}\d])/gu;
/** Two sentences without a space between them: "Ready.In 2 days". */
const SENTENCE = /\.(?=(?:In|To) \d)/g;

/** An Indian mobile or toll-free number, digits only. */
const PHONE = /^(?:(?:(?:00)?91)?0?[6-9]\d{9}|1800\d{6,7})$/;
/** Numbers with anything between them but a letter or a currency sign: a phone number may be written that way. */
const DIGIT_RUN = /\d+(?:[^\p{L}\p{N}\p{Sc}]+\d+)*/gu;
/** Not a phone number, so its digits are not joined with the next: a date (9-1-2027, 09/01/27, 2027-01-09), a time, the zeros that end an
 * amount (7,000 and 700.00), and a flat number before a PIN code. */
const BREAKS = [
  /(?<!\d[-/.]?)(?:(?:0?[1-9]|[12]\d|3[01])([-/.])(?:0?[1-9]|1[0-2])\1(?:20)?\d\d|20\d\d([-/.])(?:0?[1-9]|1[0-2])\2(?:0?[1-9]|[12]\d|3[01]))(?![-/.]?\d)/g,
  /(?<![\d:])(?:[01]?\d|2[0-3]):[0-5]\d(?![\d:])/g,
  /(?<=\d)(?:\.00|,000)(?!\.?\d)/g,
  /(?<!\p{L})(?:(?:flat|house|plot|door|room)(?:\s*no)?|h\.?\s*no|फ्लैट|फ्लॅट|मकान|ফ্ল্যাট|ਫਲੈਟ|ફ્લેટ|பிளாட்|ఫ్లాట్|ಫ್ಲಾಟ್|ഫ്ലാറ്റ്)[\s.:-]*\d{1,4}(?=[\s,-]+[1-8]\d{5}(?!\d))/giu,
];
/** Only amounts with paise: "700.50 800.75". */
const AMOUNTS = /^\d{1,7}\.\d\d(?:[^\d.]+\d{1,7}\.\d\d)+$/;
/** The digits of an id joined to its Latin letters (ORD8123456789, ORD-8123456789), unless the value speaks of calling. */
const JOINED_ID = /(?<=[A-Za-z][-_]?)\d{10,}(?!\d)/g;
const CALL_WORD = /(?<!\p{L})(?:call|(?:tele)?phone|mob|contact|whats|dial|helpline|(?:ph|tel|cell|wa)(?:no)?(?!\p{L}))/iu;

/** Wide and styled characters as plain ones, invisible ones removed, Indian and Arabic digits as 0 to 9. */
const plain = (value: string): string => value.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').replace(/。/g, '.')
  .replace(/(?![0-9])\p{Nd}/gu, (digit) => {
    const at = digit.codePointAt(0)!;
    const zero = [0x660, 0x6f0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66].find((z) => at >= z && at < z + 10);
    return zero ? String(at - zero) : digit;
  });

function hasLink(text: string): boolean {
  if (LINKS[0].test(text)) return true;
  const rest = text.replace(INITIALS, ' ').replace(SENTENCE, '. ');
  return LINKS.some((link) => link.test(rest)) || UNKNOWN_LINK.test(rest.replace(SHORT_WORD, ' '));
}

function hasPhone(text: string, fromCustomer: boolean): boolean {
  const rest = BREAKS.reduce((left, pattern) => left.replace(pattern, 'x'), fromCustomer || CALL_WORD.test(text) ? text : text.replace(JOINED_ID, 'x'));
  return (rest.match(DIGIT_RUN) ?? []).filter((run) => !AMOUNTS.test(run)).some((run) => {
    const groups = run.match(/\d+/g)!;
    return groups.some((_, from) => groups.some((_group, to) => to >= from && PHONE.test(groups.slice(from, to + 1).join(''))));
  });
}

export const hasContactDetails = (value: string, fromCustomer: boolean): boolean => { const text = plain(value); return hasLink(text) || hasPhone(text, fromCustomer); };

/** Written exactly as a phone reads it: a browser would also accept a backslash, a missing or third slash and an invisible character. */
function allowedLink(value: string, host: string | null): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return !!host && /^https?:\/\/[^/\s\\\u200c\u200d][^\s\\\u200c\u200d]*$/i.test(value) && url.hostname === host && !url.username && !url.password && !url.port;
}

function checkValue(tag: SmsTag, value: string, host: string | null, fromCustomer: boolean): SmsRenderCode | null {
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value.replace(/[\u200c\u200d]/g, ''))) return 'invalid_value';
  if (tag === 'url' || tag === 'urlott') return allowedLink(value, host) ? null : 'link_not_allowed';
  if (tag === 'cbn') return /^\+?\d{3,15}$/.test(value) ? null : 'invalid_phone_value';
  if (tag === 'numeric' && !/^\d+$/.test(value)) return 'invalid_number_value';
  if (tag === 'email') return value.length <= 254 && /^[^\s@/:]+@[^\s@/:]+\.[^\s@/:]+$/.test(value) ? null : 'invalid_email_value';
  if ([...value].length > SMS_ALPHANUMERIC_MAX) return 'value_too_long';
  return tag !== 'numeric' && hasContactDetails(value, fromCustomer) ? 'contact_details_in_value' : null;
}

export interface SmsTemplateText { body: string; variables: SmsVariable[]; url_host: string | null }

/** The template's text with `value` in place of each mark, for a preview: nothing is checked. */
export function fillSmsMarks(template: Pick<SmsTemplateText, 'body' | 'variables'>, value: (name: string) => string): string {
  let index = 0;
  return template.body.replace(MARK, () => value(template.variables[index++]?.name ?? ''));
}

/** Why a typed value does not fit its DLT tag, by the rule of the send; null for an empty one. */
export function smsValueProblem(template: Pick<SmsTemplateText, 'url_host'>, variable: SmsVariable, value: string, byCustomer = false): string | null {
  if (!value.trim()) return null;
  try {
    renderSms({ body: `{#${variable.tag}#}`, variables: [variable], url_host: template.url_host }, { [variable.name]: value }, byCustomer ? [variable.name] : []);
    return null;
  } catch (error) { return error instanceof SmsRenderError ? error.code : 'generic'; }
}

/** `customerValues`: the variables whose value the customer chose (the name on their profile). For them "Raju9876543210" is a phone number, not an
 * id like "ORD8123456789". */
export function renderSms(template: SmsTemplateText, values: Record<string, unknown>, customerValues: readonly string[] = []): string {
  const marks = templateMarks(template.body);
  if (!marks || marks.length !== template.variables.length) throw new SmsRenderError('invalid_value');
  let index = 0;
  const text = template.body.replace(MARK, () => {
    const { name, tag } = template.variables[index++];
    const raw = Object.hasOwn(values, name) ? values[name] : undefined;
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) throw new SmsRenderError('missing_value', name);
    const refused = checkValue(tag, value, template.url_host, customerValues.includes(name));
    if (refused) throw new SmsRenderError(refused, name);
    return value;
  });
  if (text.length > SMS_BODY_MAX) throw new SmsRenderError('text_too_long');
  return text;
}

/** A contact's stored number (phone_normalized: digits with the country code), or null when it is not an Indian mobile. Ten digits without 91 are
 * another country's number: +65 8123 4567 must never become an Indian stranger. */
export const contactIndianMobile = (phone: string | null | undefined): string | null => (phone && /^91[6-9]\d{9}$/.test(phone) ? phone : null);

/** For a number an admin types in a test. An Indian mobile number as 91 and ten digits, or null. Accepts +91, 91, 0 or nothing in front, and spaces, dots or dashes. */
export function indianMobile(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 30 || !/^\+?[\d\s().-]+$/.test(raw.trim())) return null;
  const match = /^(?:91|0)?([6-9]\d{9})$/.exec(raw.replace(/\D/g, ''));
  return match ? `91${match[1]}` : null;
}
