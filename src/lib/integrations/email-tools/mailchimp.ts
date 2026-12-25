// v2.4-g: the Mailchimp Marketing API (https://mailchimp.com/developer/marketing/api/), the only email tool. Every call goes through
// crmFetch: https only, no redirects, no private addresses, a 10 s timeout and a size cap. The host is built from the API key's data
// centre after a strict check (usN only), never from free text, so a key cannot point a request anywhere else.
// Nothing here logs, and no error message carries the key, the address, the email or the answer.
import { crmFetch, parseObject, type CrmAnswer } from '@/lib/integrations/crm/http';
import { CrmError } from '@/lib/integrations/crm/types';

/** A Mailchimp data centre: us1, us21, ... */
const DC = /^us[0-9]{1,3}$/;
/** A Mailchimp API key: 32 hex digits, a dash and the data centre. */
const KEY = /^([0-9a-f]{32})-(us[0-9]{1,3})$/;
const LIST_ID = /^[A-Za-z0-9]{1,32}$/;
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,100}$/;

export interface MailchimpKey { key: string; dc: string }

/** The key and its data centre, or null for anything that is not exactly a Mailchimp key. */
export function parseMailchimpKey(raw: unknown): MailchimpKey | null {
  if (typeof raw !== 'string') return null;
  const match = KEY.exec(raw.trim());
  return match ? { key: match[0], dc: match[2] } : null;
}

export const mailchimpHostAllowed = (host: string): boolean => /^us[0-9]{1,3}\.api\.mailchimp\.com$/.test(host);
const ADAPTER = { hostAllowed: mailchimpHostAllowed };

export function mailchimpBase(dc: string): string {
  if (!DC.test(dc)) throw new CrmError('blocked', 'blocked');
  return `https://${dc}.api.mailchimp.com/3.0`;
}

export type MailchimpFailure = 'refused' | 'exists' | 'key_invalid' | 'list_missing' | 'retry' | 'unexpected';
export type MailchimpResult<T> = { ok: true; value: T } | { ok: false; status: MailchimpFailure };

/**
 * A 400 Mailchimp answers for an address it will not take: compliance state (unsubscribed or cleaned), forgotten, or not a real address
 * ('Invalid Resource'; missing required merge fields would give the same title, which skip_merge_validation on the add rules out).
 */
const REFUSED_TITLES = new Set(['member in compliance state', 'forgotten email not subscribed', 'invalid resource']);

/** What an answer means, without its body. */
export function classifyMailchimpAnswer(answer: CrmAnswer): MailchimpFailure | 'ok' {
  if (answer.status >= 200 && answer.status < 300) return 'ok';
  if (answer.status === 401 || answer.status === 403) return 'key_invalid';
  if (answer.status === 404) return 'list_missing';
  if (answer.status === 429 || answer.status >= 500) return 'retry';
  if (answer.status === 400) {
    const raw = parseObject(answer.body)?.title;
    const title = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (title === 'member exists') return 'exists';
    return REFUSED_TITLES.has(title) ? 'refused' : 'unexpected';
  }
  return 'unexpected';
}

async function call(auth: MailchimpKey, path: string, init: { method: 'GET' | 'POST'; body?: unknown }): Promise<MailchimpResult<Record<string, unknown>>> {
  let answer: CrmAnswer;
  try {
    answer = await crmFetch(ADAPTER, `${mailchimpBase(auth.dc)}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Basic ${Buffer.from(`bodhinox:${auth.key}`).toString('base64')}`,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch (error) {
    // Timeout, network or a too-large answer: try again later. A blocked address never becomes a retry.
    if (error instanceof CrmError && error.kind === 'unavailable') return { ok: false, status: 'retry' };
    return { ok: false, status: 'unexpected' };
  }
  const meaning = classifyMailchimpAnswer(answer);
  if (meaning !== 'ok') return { ok: false, status: meaning };
  const value = parseObject(answer.body);
  return value ? { ok: true, value } : { ok: false, status: 'unexpected' };
}

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null;

/** GET /3.0/: the account the key belongs to. */
export async function mailchimpAccount(auth: MailchimpKey): Promise<MailchimpResult<{ accountId: string; label: string }>> {
  const result = await call(auth, '/?fields=account_id,account_name', { method: 'GET' });
  if (!result.ok) return result;
  const accountId = typeof result.value.account_id === 'string' && ACCOUNT_ID.test(result.value.account_id) ? result.value.account_id : null;
  if (!accountId) return { ok: false, status: 'unexpected' };
  return { ok: true, value: { accountId, label: (text(result.value.account_name, 200) ?? accountId).slice(0, 200) } };
}

export interface MailchimpList { id: string; name: string }

/** GET /3.0/lists: the audiences (first 100). */
export async function mailchimpLists(auth: MailchimpKey): Promise<MailchimpResult<MailchimpList[]>> {
  const result = await call(auth, '/lists?count=100&fields=lists.id,lists.name', { method: 'GET' });
  if (!result.ok) return result;
  if (!Array.isArray(result.value.lists)) return { ok: false, status: 'unexpected' };
  const lists: MailchimpList[] = [];
  for (const raw of result.value.lists as unknown[]) {
    const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    if (typeof entry.id !== 'string' || !LIST_ID.test(entry.id)) return { ok: false, status: 'unexpected' };
    lists.push({ id: entry.id, name: (text(entry.name, 200) ?? entry.id).slice(0, 200) });
  }
  return { ok: true, value: lists };
}

/** GET /3.0/lists/{id}/merge-fields: whether the audience has the FNAME field. */
export async function mailchimpListHasFname(auth: MailchimpKey, listId: string): Promise<MailchimpResult<boolean>> {
  if (!LIST_ID.test(listId)) return { ok: false, status: 'list_missing' };
  const result = await call(auth, `/lists/${listId}/merge-fields?count=100&fields=merge_fields.tag`, { method: 'GET' });
  if (!result.ok) return result;
  if (!Array.isArray(result.value.merge_fields)) return { ok: false, status: 'unexpected' };
  return { ok: true, value: (result.value.merge_fields as unknown[]).some((f) => Boolean(f) && (f as { tag?: unknown }).tag === 'FNAME') };
}

/**
 * The body of the one write: a new member is 'pending' (Mailchimp's double opt-in: the person confirms by email first), with FNAME when
 * the audience has it (the first word of the name: contacts keep one full-name field). It only ever creates: an existing member (also an
 * unsubscribed one) is never changed, not even its name.
 */
export function addMemberBody(email: string, name: string | null, listHasFname: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = { email_address: email, status: 'pending' };
  const firstName = name?.trim().split(/\s+/)[0] ?? '';
  if (listHasFname && firstName) body.merge_fields = { FNAME: firstName.slice(0, 255) };
  return body;
}

/**
 * POST /3.0/lists/{id}/members?skip_merge_validation=true: add one new member. 'Member Exists' counts as done, so a retry after an unclear
 * answer finds the member it added and never adds a second one or sends a second confirmation email; an existing member is left as it is.
 */
export async function mailchimpAddMember(auth: MailchimpKey, listId: string, member: { email: string; name: string | null; listHasFname: boolean }):
  Promise<MailchimpResult<true>> {
  if (!LIST_ID.test(listId)) return { ok: false, status: 'list_missing' };
  const result = await call(auth, `/lists/${listId}/members?skip_merge_validation=true`,
    { method: 'POST', body: addMemberBody(member.email, member.name, member.listHasFname) });
  return result.ok || result.status === 'exists' ? { ok: true, value: true } : result;
}
