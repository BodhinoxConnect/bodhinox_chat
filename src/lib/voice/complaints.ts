/**
 * ca3-d1: complaints about AI calls that an admin writes down, sees and closes. Codes only: no words, and no phone number, which stands in the
 * do-not-call list alone. Server only. Runs as the app role inside withTenant, so the database checks the workspace and the admin role once more;
 * the routes have checked the switch, the live role and voice.settings. Audit rows hold ids and codes.
 */
import { Prisma } from '@prisma/client';

import { can } from '@/lib/auth/permissions';
import { dataError } from '@/lib/data/errors';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { voiceCallVisibleSql } from './call-list';
import { callerSpellings } from './caller-number';
import { audit, VoiceSettingsError, type SettingsMember } from './settings';

export const COMPLAINT_KINDS = ['unwanted_call', 'ai_not_said', 'wrong_information', 'privacy', 'other'] as const;
/** Who sent it to the workspace. */
export const COMPLAINT_SOURCES = ['caller', 'operator', 'authority', 'other'] as const;
export const COMPLAINT_RESULTS = ['solved', 'not_ours', 'not_true'] as const;
export const COMPLAINT_PAGE_SIZE = 25;

export type ComplaintResult = (typeof COMPLAINT_RESULTS)[number];
export interface ComplaintInput {
  kind: (typeof COMPLAINT_KINDS)[number];
  source: (typeof COMPLAINT_SOURCES)[number];
  call_id: string | null;
}
export interface ComplaintView extends ComplaintInput {
  id: string;
  /** Our staff wrote it down: only they close it. */
  by_staff: boolean;
  created_at: string;
  closed_at: string | null;
  result: ComplaintResult | null;
}
export interface ComplaintPage { items: ComplaintView[]; total: number; page: number; page_size: number }
export interface RecordedComplaint {
  complaint: ComplaintView;
  /** For an unwanted call that was named: its number is on the do-not-call list now (or was already), or there is none to put there. Else null. */
  do_not_call: 'listed' | 'no_number' | null;
}

type Row = Omit<ComplaintView, 'created_at' | 'closed_at'> & { created_at: Date; closed_at: Date | null };
const COLUMNS = Prisma.sql`id::text AS id, kind, source, by_staff, call_id::text AS call_id, created_at, closed_at, result`;
const VISIBLE = Prisma.raw(voiceCallVisibleSql('c'));
const view = (row: Row): ComplaintView => ({ ...row, created_at: row.created_at.toISOString(), closed_at: row.closed_at?.toISOString() ?? null });

/** The open ones first, then the newest. */
export const listComplaints = (ctx: SettingsMember, page: number): Promise<ComplaintPage> => withTenant(ctx, async (tx) => {
  const rows = await tx.$queryRaw<Row[]>`SELECT ${COLUMNS} FROM voice_complaints WHERE account_id = ${ctx.accountId}::uuid
    ORDER BY closed_at IS NOT NULL, created_at DESC, id DESC LIMIT ${COMPLAINT_PAGE_SIZE} OFFSET ${page * COMPLAINT_PAGE_SIZE}`;
  const [{ total }] = await tx.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total FROM voice_complaints WHERE account_id = ${ctx.accountId}::uuid`;
  return { items: rows.map(view), total, page, page_size: COMPLAINT_PAGE_SIZE };
});

/**
 * Puts the caller's number of a call on the do-not-call list: the contact's, as the call page shows it, else the one of the call. False: a hidden
 * number, one that the list cannot hold, or a browser test. True also when it is on the list already, seen by the workspace or not.
 */
async function listNumberOfCall(tx: TenantTransaction, ctx: SettingsMember, callId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ phone: string | null }[]>`SELECT COALESCE(NULLIF(ct.phone_normalized, ''), c.remote_phone) AS phone
    FROM voice_calls c LEFT JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
    WHERE c.account_id = ${ctx.accountId}::uuid AND c.id = ${callId}::uuid AND c.channel <> 'web_test'`;
  const number = row?.phone ? callerSpellings(row.phone)[0] : '';
  // As the table's CHECK, which would undo the complaint too.
  if (!/^[1-9]\d{6,14}$/.test(number)) return false;
  const [entry] = await tx.$queryRaw<{ id: string }[]>`INSERT INTO voice_dnc_entries(phone_number, source, call_id, created_by)
    VALUES(${number}, 'staff', ${callId}::uuid, ${ctx.userId}::uuid) ON CONFLICT DO NOTHING RETURNING id::text`;
  if (entry) await audit(tx, ctx, 'voice.dnc.added', entry.id, { source: 'staff', call_id: callId });
  return true;
}

/** `not_found`: the call is not one this member may see. The complaint and the entry on the do-not-call list are made together or not at all. */
export const recordComplaint = (ctx: SettingsMember, { kind, source, call_id }: ComplaintInput): Promise<RecordedComplaint> => withTenant(ctx, async (tx) => {
  if (call_id !== null) {
    // An owner may have taken the calls from admins.
    const [call] = await can(tx, ctx, 'voice.use')
      ? await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_calls c WHERE c.account_id = ${ctx.accountId}::uuid AND c.id = ${call_id}::uuid AND ${VISIBLE}` : [];
    if (!call) throw new VoiceSettingsError('not_found');
  }
  // account_id is the database's default. Before the entry: the foreign key holds the call, so the order is call, then
  // entry, as in a call and in an erasure, which waits here and then finds the entry.
  const [row] = await tx.$queryRaw<Row[]>`INSERT INTO voice_complaints(kind, source, call_id, created_by)
    VALUES(${kind}, ${source}, ${call_id}::uuid, ${ctx.userId}::uuid) RETURNING ${COLUMNS}`
    // Deleted since we looked.
    .catch((error: unknown) => { throw call_id !== null && dataError(error).code === '23503' ? new VoiceSettingsError('not_found') : error; });
  await audit(tx, ctx, 'voice.complaint.recorded', row.id, { kind, source, call_id });
  const do_not_call = kind !== 'unwanted_call' || call_id === null ? null : await listNumberOfCall(tx, ctx, call_id) ? 'listed' : 'no_number';
  return { complaint: view(row), do_not_call };
});

/** Once. `complaint_by_staff`: ours to close. `complaint_closed`: somebody did already; the first result stays. */
export const closeComplaint = (ctx: SettingsMember, id: string, result: ComplaintResult): Promise<ComplaintView> => withTenant(ctx, async (tx) => {
  const [row] = await tx.$queryRaw<Row[]>`UPDATE voice_complaints SET closed_at = now(), result = ${result}
    WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid AND closed_at IS NULL AND NOT by_staff RETURNING ${COLUMNS}`;
  if (!row) {
    const [found] = await tx.$queryRaw<{ by_staff: boolean }[]>`SELECT by_staff FROM voice_complaints WHERE account_id = ${ctx.accountId}::uuid AND id = ${id}::uuid`;
    throw new VoiceSettingsError(!found ? 'not_found' : found.by_staff ? 'complaint_by_staff' : 'complaint_closed');
  }
  await audit(tx, ctx, 'voice.complaint.closed', id, { result });
  return view(row);
});
