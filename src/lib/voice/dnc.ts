/**
 * The do-not-call list of a workspace (ca3-d1), kept by number: who asked not to be phoned any more. Calls only, WhatsApp consent is another
 * wish. It never stops a call coming in: a listed caller is answered as always (inbound.ts does not ask it). Never log a number.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { impossibleNumber } from '@/lib/whatsapp/phone-utils';
import type { LockedCall } from './call-tokens';
import { callerSpellings } from './caller-number';

type CallId = Pick<LockedCall, 'id' | 'account_id'>;

/** The one form an entry has, or null for what the list cannot hold (a short or service number). The table's CHECK refuses the same. */
export function dncNumber(phone: string | null): string | null {
  const number = phone === null ? '' : callerSpellings(phone)[0];
  return /^[1-9]\d{6,14}$/.test(number) ? number : null;
}

/**
 * A number that somebody typed, as an entry has it, or null. The country code must be there, with + or 00: ten digits alone would be kept as another
 * number, and no country is guessed. "(0)" or "(020)" is dialled only without the country code and its 0 is not part of the number; we take it out for India, and refuse it
 * elsewhere, as it can be part of the number there. Invisible marks and any dash of a pasted number do not count.
 * `whole`: also refuse one with a digit too many or too few, where we know the country's form.
 */
export function typedDncNumber(typed: string, whole = true): string | null {
  const seen = typed.replace(/\p{Cf}/gu, ''), digits = seen.replace(/[\s().\p{Pd}]/gu, '');
  const number = /^(\+|00)\d+$/.test(digits) ? dncNumber(digits.replace('+', '')) : null;
  if (number === null || (/\(\s*0(?!0)/.test(seen) && !number.startsWith('91'))) return null;
  return whole && impossibleNumber(number) ? null : number;
}

/**
 * The caller's number at this moment: the contact's, else the one of the call. Null: hidden, not one for the list, or a browser test. Takes no lock
 * on the contact. A contact is linked to a call by its number, so during the call theirs is the caller's; later it can be another.
 */
export async function numberOfCall(tx: TenantTransaction, call: CallId): Promise<{ number: string; ofContact: boolean } | null> {
  const [row] = await tx.$queryRaw<{ contact: string | null; caller: string | null }[]>`SELECT NULLIF(ct.phone_normalized, '') AS contact, c.remote_phone AS caller
    FROM voice_calls c LEFT JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
    WHERE c.account_id = ${call.account_id}::uuid AND c.id = ${call.id}::uuid AND c.channel <> 'web_test'`;
  const number = dncNumber(row?.contact ?? row?.caller ?? null);
  return number === null ? null : { number, ofContact: row.contact !== null };
}

/**
 * Is the caller of this call on the list? Null when there is no number to put there. As the worker: an agent may not read the list, and an entry of
 * an erased contact counts too. The caller has checked that the member may see the call.
 */
export const callerListed = (call: CallId): Promise<boolean | null> => withTenant({ accountId: call.account_id, role: 'owner' }, async (tx) => {
  const found = await numberOfCall(tx, call);
  if (!found) return null;
  const listed = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_dnc_entries
    WHERE account_id = ${call.account_id}::uuid AND phone_number = ${found.number} AND removed_at IS NULL`;
  return listed.length > 0;
}, getWorkerPrisma());

const OFFERED = 'app:opt_out_offered';

/**
 * What `session` says: may the caller hear "your number is on the list"? A yes is noted at the call, so the promise holds when the switch goes
 * off during it. A browser test has no caller: it hears the sentence, and nothing is kept.
 */
export async function offerOptOut(tx: TenantTransaction, call: LockedCall): Promise<'number' | 'hidden'> {
  if (call.channel === 'web_test') return 'number';
  if (await numberOfCall(tx, call) === null) return 'hidden';
  await tx.$executeRaw`INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, applied, occurred_at)
    VALUES(${call.account_id}::uuid, ${call.id}::uuid, ${OFFERED}, 'opt_out_offered', 'app', false, now()) ON CONFLICT DO NOTHING`;
  return 'number';
}

export async function optOutOffered(tx: TenantTransaction, call: CallId): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_call_events
    WHERE account_id = ${call.account_id}::uuid AND call_id = ${call.id}::uuid AND event_key = ${OFFERED}`;
  return rows.length > 0;
}

/**
 * The caller asked in this call for no more calls. Worker role, with the call row locked: the order is call, then entry, as in erasure and
 * retention. True when an entry was made, null when there is no number for one. `maybeRepeat`: nothing stored tells whether this wish was sent before. Then it counts only when the
 * call has made no entry yet, so a late repeat never brings back what an admin removed.
 */
export async function listCaller(tx: TenantTransaction, call: LockedCall, source: 'voice' | 'key', maybeRepeat: boolean): Promise<boolean | null> {
  const found = await numberOfCall(tx, call);
  if (!found) return null;
  const [entry] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO voice_dnc_entries(phone_number, source, call_id)
    SELECT ${found.number}::text, ${source}::text, ${call.id}::uuid
    WHERE NOT ${maybeRepeat}::boolean OR NOT EXISTS (SELECT 1 FROM voice_dnc_entries WHERE account_id = ${call.account_id}::uuid AND call_id = ${call.id}::uuid)
    ON CONFLICT DO NOTHING RETURNING id::text`;
  if (!entry) return false;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id, action, resource_id, metadata)
    VALUES(${call.account_id}::uuid, 'voice.dnc.added', ${entry.id}, ${JSON.stringify({ source, call_id: call.id })}::jsonb)`;
  return true;
}
