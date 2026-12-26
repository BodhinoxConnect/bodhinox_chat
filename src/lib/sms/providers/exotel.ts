// v2.3-a: the Exotel SMS API (https://developer.exotel.com/docs/sms-api). One call per person. The host comes from the region and nothing else;
// every call goes through safeFetch (no redirects, no private addresses). Nothing here logs, and no error carries the key, the number,
// the text or the answer.
//
// Not sent, for certain: a 4xx answer except 408, or a 200 that already says 'failed'. Everything else (a timeout, a dropped connection, 408, 5xx, a 3xx or an
// answer that cannot be read) is unclear: it is thrown as a plain error, so dispatchOnce never sends again. That includes a 503 with code 40405
// ("throttle limit exceeded") until Exotel confirms in writing that such an SMS was not queued.
// NOT CHECKED with a real account: the exact shape of a delivery report and the answer for an unknown message id.
import { randomBytes } from 'node:crypto';
import { safeFetch, type SafeFetchResult } from '@/lib/webhooks/safe-fetch';
import { SmsRefusedError } from '../errors';
import type { SmsAdapter, SmsCategory, SmsCredentials, SmsProviderCode, SmsRegion, SmsReport } from '../types';

export const EXOTEL_TIMEOUT_MS = 15_000;
const HOSTS: Record<SmsRegion, string> = { in: 'api.in.exotel.com', sg: 'api.exotel.com' };
const SID = /^[A-Za-z0-9_-]{1,100}$/;
/** Exotel's name for service (implicit) and transactional templates is the same. */
const TYPES: Record<SmsCategory, string> = { promotional: 'promotional', service_implicit: 'transactional', transactional: 'transactional' };

const REASONS: Record<string, SmsProviderCode> = {
  23005: 'do_not_disturb', 23020: 'opted_out', 23010: 'invalid_number', 23040: 'invalid_number', 23015: 'spam_blocked',
  23035: 'phone_unreachable', 23050: 'phone_unreachable', 24105: 'phone_unreachable', 24120: 'phone_unreachable',
  23072: 'sender_not_registered', 23080: 'sender_not_registered', 23081: 'entity_not_registered', 23281: 'entity_not_registered',
  23070: 'template_mismatch', 23082: 'template_mismatch', 23181: 'template_mismatch', 23182: 'template_mismatch', 23183: 'template_mismatch',
  23184: 'template_mismatch', 23185: 'template_mismatch', 23186: 'template_mismatch', 23083: 'dlt_blocked', 23084: 'dlt_blocked',
  // Refusals of the call itself.
  40404: 'account_not_ready', 40405: 'rate_limited', 40000: 'account_not_ready', 340030: 'account_not_ready', 40002: 'account_not_ready', 40003: 'account_not_ready', 40001: 'no_balance',
  40203: 'invalid_number', 40206: 'sender_not_registered',
};
/** DetailedStatus says more than the numbers 30001 to 30099: only one of Exotel's two lists has those. */
const NAMED_REASONS: Record<string, SmsProviderCode> = {
  FAILED_DND: 'do_not_disturb', FAILED_REJECTED_DND: 'do_not_disturb', FAILED_REJECTED_BLACKLIST: 'opted_out', FAILED_INVALID_NUMBER: 'invalid_number',
  FAILED_INVALID_SENDER: 'sender_not_registered', FAILED_DLT_ENTITY: 'entity_not_registered', FAILED_DLT_TEMPLATE: 'template_mismatch', FAILED_EXPIRED: 'phone_unreachable',
};

function call(credentials: SmsCredentials, path: string, form?: Record<string, string>, timeoutMs = EXOTEL_TIMEOUT_MS): Promise<SafeFetchResult> {
  const body = form && new URLSearchParams(form).toString();
  return safeFetch(`https://${HOSTS[credentials.region]}/v1/Accounts/${encodeURIComponent(credentials.accountSid)}${path}`, {
    method: form ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      Authorization: `Basic ${Buffer.from(`${credentials.apiKey}:${credentials.apiToken}`).toString('base64')}`,
      ...(body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(Buffer.byteLength(body)) } : {}),
    },
    body,
  }, { timeoutMs });
}

function part(body: string, key: 'SMSMessage' | 'RestException'): Record<string, unknown> | null {
  try {
    const value = (JSON.parse(body) as Record<string, unknown> | null)?.[key];
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}
const code = (value: unknown): string | null => (/^\d{1,10}$/.test(String(value ?? '')) ? String(value) : null);

/** One message as Exotel describes it, in a report, a status answer or the answer to a send. */
function readState(sid: unknown, fields: Record<string, unknown>): SmsReport | null {
  if (typeof sid !== 'string' || !SID.test(sid)) return null;
  const providerCode = code(fields.DetailedStatusCode);
  const status = String(fields.Status ?? '').toLowerCase(), detail = String(fields.DetailedStatus ?? '').toUpperCase();
  // 'expired': the operator gave up within the validity period (the same as 23050).
  const failed = ['failed', 'failed-dnd', 'expired'].includes(status) || /^2[34]\d{3}$/.test(providerCode ?? '');
  const base = { providerMessageId: sid, providerCode, reason: null };
  if (failed) return { ...base, state: 'failed', reason: NAMED_REASONS[detail] ?? REASONS[providerCode ?? ''] ?? (status === 'failed-dnd' ? 'do_not_disturb' : status === 'expired' ? 'phone_unreachable' : 'provider_failed') };
  // 20006, "delivered to the operator", is not the phone, whatever Status says.
  const operator = providerCode === '20006' || detail === 'DELIVERED_TO_OPERATOR';
  if (providerCode === '20005' || detail === 'DELIVERED_TO_HANDSET' || (status === 'delivered' && !operator)) return { ...base, state: 'delivered' };
  return operator || ['queued', 'sending', 'submitted', 'sent'].includes(status) ? { ...base, state: 'accepted' } : null;
}

export const exotel: SmsAdapter = {
  ratePerMinute: 200,

  /** Asks for a message that does not exist: a good key gets 200 ("No matching results"). */
  async check(credentials) {
    const answer = await call(credentials, `/SMS/Messages/${randomBytes(16).toString('hex')}.json`);
    if (!answer.ok) return answer.error === 'timeout' || answer.error === 'network' ? 'unreachable' : 'unexpected_answer';
    if (answer.status === 200) return 'ok';
    if (answer.status === 401) return 'invalid_key';
    if (answer.status === 403) return 'account_refused';
    return answer.status === 429 || answer.status >= 500 ? 'unreachable' : 'unexpected_answer';
  },

  async send(credentials, message, timeoutMs) {
    const answer = await call(credentials, '/Sms/send.json', {
      From: message.header, To: `+${message.to}`, Body: message.text, EncodingType: message.unicode ? 'unicode' : 'plain',
      DltEntityId: message.entityId, DltTemplateId: message.templateId, SmsType: TYPES[message.category],
      ...(message.reportUrl === null ? {} : { StatusCallback: message.reportUrl }), ...(message.reference === null ? {} : { CustomField: message.reference }),
    }, timeoutMs);
    if (!answer.ok) {
      // Refused here, before any connection.
      if (answer.error === 'blocked' || answer.error === 'invalid_url') throw new SmsRefusedError('blocked');
      throw new Error('SMS provider outcome unclear');
    }
    const providerCode = code(part(answer.body, 'RestException')?.Code);
    if (answer.status >= 400 && answer.status < 500 && answer.status !== 408) {
      // 429 with 40404 is the used-up limit of a trial account: trying again does not help. A 403 we have no code for is about the account
      // (check() reads it the same way), never about this one person.
      throw new SmsRefusedError(answer.status === 401 ? 'key_invalid' : REASONS[providerCode ?? '']
        ?? (answer.status === 429 ? 'rate_limited' : answer.status === 403 ? 'account_not_ready' : 'rejected'),
        providerCode ?? String(answer.status));
    }
    const sent = answer.status === 200 ? part(answer.body, 'SMSMessage') : null;
    if (!sent || typeof sent.Sid !== 'string' || !SID.test(sent.Sid)) throw new Error('SMS provider outcome unclear');
    const state = readState(sent.Sid, sent);
    if (state?.state === 'failed') throw new SmsRefusedError(state.reason ?? 'provider_failed', state.providerCode);
    return { providerMessageId: sent.Sid, providerCode: state?.providerCode ?? null };
  },

  readReport: (fields) => readState(fields.SmsSid, fields),

  async fetchStatus(credentials, providerMessageId) {
    if (!SID.test(providerMessageId)) return null;
    const answer = await call(credentials, `/SMS/Messages/${providerMessageId}.json`);
    const found = answer.ok && answer.status === 200 ? part(answer.body, 'SMSMessage') : null;
    return found && found.Sid === providerMessageId ? readState(found.Sid, found) : null;
  },
};
