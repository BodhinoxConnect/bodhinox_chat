/**
 * The do-not-call list as members use it (ca3-d1): an admin sees it, types a number in and takes one off; an agent adds the number of a call.
 * What a caller asks for in a call is in dnc.ts. Server only. Runs as the app role inside withTenant, so the database checks the workspace and the
 * role once more: it shows no entry of an erased contact, and lets nobody here take off one that came from a complaint. The routes have checked
 * the switch, the live role and the permission. Audit rows hold ids and codes, and no error holds a number.
 */
import { Prisma } from '@prisma/client';

import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { displayPhone } from '@/lib/inbox/masking';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';
import { voiceCallVisibleSql } from './call-list';
import { numberOfCall, typedDncNumber } from './dnc';
import { hasSqlState } from './inbound';
import { audit, VoiceSettingsError, type SettingsMember } from './settings';

export const DNC_PAGE_SIZE = 25;

/**
 * What to say after adding the number of a call. `listed_contact`: it is the number the contact has now, as the call page shows it; a known caller's
 * own number is not kept with the call, so it is another one when the contact was changed since. `no_number`: there is none to put there.
 */
export type ListedNumber = 'listed' | 'listed_contact' | 'no_number';

export interface DncEntryView {
  id: string;
  /** Digits with the country code and no plus. Masked as contacts.phone is. */
  phone_number: string;
  /** Who asked: the caller by voice or by key 9, a member for them, or a complaint our staff wrote down, which only our staff take off. */
  source: 'voice' | 'key' | 'staff' | 'complaint';
  /** Null for a typed number, and once the call is deleted. */
  call_id: string | null;
  created_at: string;
}
export interface DncPage { items: DncEntryView[]; total: number; page: number; page_size: number }

const VISIBLE = Prisma.raw(voiceCallVisibleSql('c'));

/** The numbers that count, the newest first. */
export const listDncEntries = (ctx: SettingsMember, page: number): Promise<DncPage> => withTenant(ctx, async (tx) => {
  const rows = await tx.$queryRaw<(Omit<DncEntryView, 'created_at'> & { created_at: Date })[]>`SELECT id::text AS id, phone_number, source, call_id::text AS call_id, created_at
    FROM voice_dnc_entries WHERE account_id = ${ctx.accountId}::uuid AND removed_at IS NULL
    ORDER BY created_at DESC, id DESC LIMIT ${DNC_PAGE_SIZE} OFFSET ${page * DNC_PAGE_SIZE}`;
  const [{ total }] = await tx.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total FROM voice_dnc_entries
    WHERE account_id = ${ctx.accountId}::uuid AND removed_at IS NULL`;
  const mask = await loadPhoneMask(tx, ctx);
  return {
    items: rows.map((row) => ({ ...row, phone_number: displayPhone(row.phone_number, mask)!, created_at: row.created_at.toISOString() })),
    total, page, page_size: DNC_PAGE_SIZE,
  };
});

/** Nothing happens to a number that counts already, seen by the workspace or not. */
async function addEntry(tx: TenantTransaction, ctx: SettingsMember, number: string, callId: string | null): Promise<void> {
  // No RETURNING: it needs the right to read the list, which an agent has not. Its audit row names the call only.
  const made = await tx.$executeRaw`INSERT INTO voice_dnc_entries(phone_number, source, call_id, created_by)
    VALUES(${number}, 'staff', ${callId}::uuid, ${ctx.userId}::uuid) ON CONFLICT DO NOTHING`;
  if (!made) return;
  const [entry] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM voice_dnc_entries
    WHERE account_id = ${ctx.accountId}::uuid AND phone_number = ${number} AND removed_at IS NULL`;
  await audit(tx, ctx, 'voice.dnc.added', entry?.id ?? null, { source: 'staff', call_id: callId });
}

/**
 * Puts the caller's number of a call on the list. The caller has checked that the member may see the call. `no_number`: a hidden number, one that the
 * list cannot hold, or a browser test. The other two also when it is on the list already. A contact saved without the country code is listed as saved.
 */
export async function listNumberOfCall(tx: TenantTransaction, ctx: SettingsMember, callId: string): Promise<ListedNumber> {
  const found = await numberOfCall(tx, { id: callId, account_id: ctx.accountId });
  if (!found) return 'no_number';
  await addEntry(tx, ctx, found.number, callId);
  return found.ofContact ? 'listed_contact' : 'listed';
}

/** `not_found`: the call is not one this member may see. `no_number`: see listNumberOfCall. `list_busy`: ask again. */
export async function addCallToDnc(ctx: SettingsMember, callId: string): Promise<Exclude<ListedNumber, 'no_number'>> {
  const add = () => withTenant(ctx, async (tx) => {
    const [call] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_calls c WHERE c.account_id = ${ctx.accountId}::uuid AND c.id = ${callId}::uuid AND ${VISIBLE}`;
    if (!call) throw new VoiceSettingsError('not_found');
    // The insert takes the number first and the call second; a wish in this call takes them the other way round, and the app role cannot lock a
    // call. So this one gives way, before PostgreSQL looks for a deadlock (after 1 s) and could end the post of the call instead.
    await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
    const listed = await listNumberOfCall(tx, ctx, callId);
    if (listed === 'no_number') throw new VoiceSettingsError('no_number');
    return listed;
  });
  const waited = (error: unknown) => hasSqlState(error, '55P03');
  try {
    return await add().catch((error: unknown) => { if (waited(error)) return add(); throw error; });
  } catch (error) {
    // 23503: deleted since we looked.
    throw waited(error) ? new VoiceSettingsError('list_busy') : hasSqlState(error, '23503') ? new VoiceSettingsError('not_found') : error;
  }
}

/** `invalid_phone`: not a number typed with its country code (typedDncNumber). */
export async function addPhoneToDnc(ctx: SettingsMember, phone: string): Promise<void> {
  const number = typedDncNumber(phone);
  if (number === null) throw new VoiceSettingsError('invalid_phone');
  await withTenant(ctx, (tx) => addEntry(tx, ctx, number, null));
}

/** The person asked to be called again. The entry stays as proof (retention.ts). `from_complaint`: only our staff take it off. */
export const removeFromDnc = (ctx: SettingsMember, id: string): Promise<void> => withTenant(ctx, async (tx) => {
  // Read first: the update finds neither an entry of a complaint nor one that is gone.
  const [entry] = await tx.$queryRaw<{ source: string; call_id: string | null }[]>`SELECT source, call_id::text AS call_id FROM voice_dnc_entries
    WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid AND removed_at IS NULL`;
  if (entry?.source === 'complaint') throw new VoiceSettingsError('from_complaint');
  const removed = entry && await tx.$executeRaw`UPDATE voice_dnc_entries SET removed_at = now(), removed_by = ${ctx.userId}::uuid
    WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid AND removed_at IS NULL`;
  if (!removed) throw new VoiceSettingsError('not_found');
  await audit(tx, ctx, 'voice.dnc.removed', id, { ...entry, asked_again: true });
});
