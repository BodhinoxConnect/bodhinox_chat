// AI calls in the Calls list (ca1-e): the reads of voice_calls, who may see one, and the list that holds WhatsApp calls and
// AI calls together. Read only. App role (withTenant), so row security applies; every column is named, and provider ids,
// the LiveKit id, the engine and the raw end reason never leave this file and review.ts.
//
// Who sees a call (voiceCallVisibleSql, used by the list, the page, the transcript and the audio): with a conversation,
// exactly the members who see that conversation. Without one, owners and admins, and the member who started a browser test.
//
// Only a request with include=voice reads this list. ca2-e: the chat asks for its calls here, the contact timeline reads
// listContactVoiceCallsBetween and the numbers are in stats.ts. The missed marks, the reports, the export and the public API
// stay WhatsApp only.
import { Prisma } from '@prisma/client';

import { can } from '@/lib/auth/permissions';
import {
  afterCursorSql, anyReturnedCall, CALL_PAGE_MAX, callPhase, callReturnedSql, CURSOR_AT, pageOf, placedCalls, withoutJit,
  type CallFilter, type CallListItem, type PlacedCall,
} from '@/lib/calls/call-list';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { conversationVisibleSql, SESSION_ROLE_SQL } from '@/lib/inbox/inbox-scope';
import { loadPhoneMask, maskCallRow } from '@/lib/inbox/masking-apply';
import { voiceConfirmation, voiceProvenSql, type VoiceConfirmation } from './confirmation';
import { voiceCheckedTo } from './provider-check';
import type { EndedBy, VoiceStatus } from './state';

export type VoiceRecordingState = 'none' | 'pending' | 'ready' | 'failed';

/** One AI call. A row of the list without `kind` is a WhatsApp call (CallListItem). */
export interface VoiceCallListItem {
  kind: 'voice';
  id: string;
  channel: 'pstn' | 'whatsapp' | 'web_test';
  direction: 'inbound' | 'outbound';
  status: VoiceStatus;
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  /** Null while live, when never answered, and when the real end is unknown. */
  duration_seconds: number | null;
  /** Missed calls only (voiceMissedSql); null for every other call. */
  returned: boolean | null;
  contact: { id: string; name: string | null; phone: string | null } | null;
  /** Digits with the country code and no plus, only while no contact carries the number. Masked as contacts.phone is. */
  remote_phone: string | null;
  line: { id: string; label: string } | null;
  agent: { id: string; name: string } | null;
  confirmation: VoiceConfirmation;
  /** Browser tests only. */
  started_by: { id: string; name: string | null } | null;
  recording: VoiceRecordingState;
}

export type AnyCallListItem = CallListItem | VoiceCallListItem;
export interface AnyCallPage { calls: AnyCallListItem[]; next_cursor: string | null }

const ALIAS = /^[a-z_][a-z0-9_]*$/;
function assertAlias(alias: string): void {
  if (!ALIAS.test(alias)) throw new Error('Invalid SQL alias');
}

/** SQL boolean: the member of this tenant transaction may see AI call row `alias` (the rule at the top of this file). */
export function voiceCallVisibleSql(alias: string): string {
  assertAlias(alias);
  return `((${alias}.conversation_id IS NOT NULL AND EXISTS (SELECT 1 FROM conversations cv
      WHERE cv.account_id = ${alias}.account_id AND cv.id = ${alias}.conversation_id AND ${conversationVisibleSql('cv')}))
    OR (${alias}.conversation_id IS NULL
      AND (${SESSION_ROLE_SQL} NOT IN ('agent','viewer')
        OR (${alias}.channel = 'web_test' AND ${alias}.started_by IS NOT NULL AND ${alias}.started_by = app_user_id()))))`;
}

/**
 * SQL boolean: AI call row `alias` is one somebody should call back. A call that failed before the answer counts: the
 * customer rang and our side broke. A browser test never does, nor does 'unknown' (nobody knows what happened).
 */
export function voiceMissedSql(alias: string): string {
  assertAlias(alias);
  return `(${alias}.direction = 'inbound' AND ${alias}.channel <> 'web_test'
    AND (${alias}.status = 'missed' OR (${alias}.status = 'failed' AND ${alias}.answered_at IS NULL)))`;
}

/** SQL boolean for a missed AI call row `alias`: a later WhatsApp call, or a later answered and trusted AI call, reached the contact. */
export function voiceReturnedSql(alias: string): string {
  assertAlias(alias);
  return `(${callReturnedSql(alias)} OR EXISTS (SELECT 1 FROM voice_calls rv
    WHERE rv.account_id = ${alias}.account_id AND rv.contact_id = ${alias}.contact_id AND rv.started_at > ${alias}.started_at
      AND rv.answered_at IS NOT NULL AND rv.channel <> 'web_test' AND ${voiceProvenSql('rv').sql}))`;
}

const VISIBLE = Prisma.raw(voiceCallVisibleSql('c'));
const MISSED = Prisma.raw(voiceMissedSql('c'));
const RETURNED = Prisma.raw(voiceReturnedSql('c'));
/** Talk time in seconds of AI call `c`; NULL while live, when never answered, and when the real end is unknown. */
export const VOICE_TALK_SECONDS = Prisma.sql`CASE WHEN c.answered_at IS NOT NULL AND c.status IN ('completed', 'failed')
        THEN COALESCE(c.duration_seconds, GREATEST(0, round(EXTRACT(EPOCH FROM c.ended_at - c.answered_at)))::int) END`;

export interface VoiceCallRow {
  id: string; channel: VoiceCallListItem['channel']; direction: VoiceCallListItem['direction']; status: VoiceStatus;
  started_at: Date; cursor_at: string; answered_at: Date | null; ended_at: Date | null; provider_confirmed_at: Date | null;
  duration_seconds: number | null; returned: boolean | null; remote_phone: string | null;
  contact_id: string | null; contact_name: string | null; contact_phone: string | null;
  line_id: string | null; line_label: string | null; agent_id: string | null; agent_name: string | null;
  started_by: string | null; started_by_name: string | null; recording: VoiceRecordingState;
  // The call page only (review.ts).
  language: string | null; ended_by: EndedBy | null; end_reason: string | null; recording_seconds: number | null;
}

/** AI calls `c` this member may see, with the given condition and tail (ORDER BY, LIMIT). */
export function voiceCallRows(tx: TenantTransaction, accountId: string, where: Prisma.Sql, tail: Prisma.Sql = Prisma.empty): Promise<VoiceCallRow[]> {
  return tx.$queryRaw<VoiceCallRow[]>(Prisma.sql`
    SELECT c.id::text AS id, c.channel, c.direction, c.status, c.started_at, ${CURSOR_AT} AS cursor_at, c.answered_at, c.ended_at,
      c.provider_confirmed_at,
      ${VOICE_TALK_SECONDS} AS duration_seconds,
      CASE WHEN ${MISSED} THEN ${RETURNED} END AS returned,
      c.remote_phone, ct.id::text AS contact_id, ct.name AS contact_name, ct.phone AS contact_phone,
      l.id::text AS line_id, l.label AS line_label, ag.id::text AS agent_id, ag.name AS agent_name,
      CASE WHEN c.channel = 'web_test' THEN c.started_by::text END AS started_by,
      CASE WHEN c.channel = 'web_test' THEN (SELECT p.full_name FROM profiles p WHERE p.user_id = c.started_by LIMIT 1) END AS started_by_name,
      COALESCE(r.status, 'none') AS recording,
      c.language, c.ended_by, c.end_reason, r.duration_seconds AS recording_seconds
    FROM voice_calls c
    LEFT JOIN contacts ct ON ct.account_id = c.account_id AND ct.id = c.contact_id
    LEFT JOIN voice_lines l ON l.account_id = c.account_id AND l.id = c.line_id
    LEFT JOIN ai_agents ag ON ag.account_id = c.account_id AND ag.id = c.agent_id
    LEFT JOIN voice_call_recordings r ON r.account_id = c.account_id AND r.call_id = c.id
    WHERE c.account_id = ${accountId}::uuid AND ${VISIBLE} AND ${where} ${tail}`);
}

export function toVoiceItem(row: VoiceCallRow, mask: boolean, checkedTo: Date | null, now: Date): VoiceCallListItem {
  return maskCallRow({
    kind: 'voice' as const, id: row.id, channel: row.channel, direction: row.direction, status: row.status,
    started_at: row.started_at.toISOString(),
    answered_at: row.answered_at?.toISOString() ?? null,
    ended_at: row.ended_at?.toISOString() ?? null,
    duration_seconds: row.duration_seconds, returned: row.returned,
    contact: row.contact_id ? { id: row.contact_id, name: row.contact_name?.trim() || null, phone: row.contact_phone || null } : null,
    remote_phone: row.remote_phone,
    line: row.line_id ? { id: row.line_id, label: row.line_label ?? '' } : null,
    agent: row.agent_id ? { id: row.agent_id, name: row.agent_name ?? '' } : null,
    confirmation: voiceConfirmation(row, now, checkedTo),
    started_by: row.started_by ? { id: row.started_by, name: row.started_by_name?.trim() || null } : null,
    recording: row.recording,
  }, mask);
}

/**
 * How far Plivo's records were read, asked only when a row would otherwise say "not confirmed". A failed read gives null,
 * so the badge says "could not be checked", never "not confirmed". Call it outside a tenant transaction: it uses the
 * worker client.
 */
export async function checkedToFor(rows: readonly VoiceCallRow[], now: Date): Promise<Date | null> {
  if (!rows.some((row) => voiceConfirmation(row, now, now) === 'not_confirmed')) return null;
  try {
    return await voiceCheckedTo();
  } catch (error) {
    console.error('[voice] provider check time not read', error instanceof Error ? error.name : 'unknown');
    return null;
  }
}

/** The filter for AI calls `c`, without its page position. A call that is also a WhatsApp call is one line (ca6-b). */
function whereVoice(accountId: string, f: Omit<CallFilter, 'cursor' | 'limit'>): Prisma.Sql {
  const parts: Prisma.Sql[] = [Prisma.sql`c.whatsapp_call_id IS NULL`];
  if (f.tab === 'missed') parts.push(MISSED);
  if (f.tab === 'incoming') parts.push(Prisma.sql`c.direction = 'inbound'`);
  if (f.tab === 'outgoing') parts.push(Prisma.sql`c.direction = 'outbound'`);
  if (f.lineId) parts.push(Prisma.sql`c.line_id = ${f.lineId}::uuid`);
  // A contact's history: a phone call the provider has not confirmed may be forged, so it never shows under a real customer.
  if (f.contactId) parts.push(Prisma.sql`c.contact_id = ${f.contactId}::uuid AND ${voiceProvenSql('c')}`);
  if (f.conversationId) {
    // A chat's calls: its own, and on WhatsApp also its contact's phone calls that belong to no chat. Never an unconfirmed one
    // or a browser test. Naming the contact reads the (account, contact, started_at) index, as for WhatsApp calls.
    const chat = (column: string) => Prisma.sql`SELECT ${Prisma.raw(column)} FROM conversations fc WHERE fc.account_id = ${accountId}::uuid AND fc.id = ${f.conversationId}::uuid`;
    parts.push(Prisma.sql`c.channel <> 'web_test' AND ${voiceProvenSql('c')} AND c.contact_id = (${chat('fc.contact_id')})
      AND COALESCE(c.conversation_id, (${chat('fc.id')} AND fc.channel = 'whatsapp')) = ${f.conversationId}::uuid`);
  }
  if (f.from) parts.push(Prisma.sql`c.started_at >= ${f.from.toISOString()}::timestamptz`);
  if (f.to) parts.push(Prisma.sql`c.started_at < ${f.to.toISOString()}::timestamptz`);
  return Prisma.join(parts, ' AND ');
}

async function placedVoiceCalls(tx: TenantTransaction, ctx: TenantContext, filter: CallFilter): Promise<PlacedCall<VoiceCallRow>[]> {
  const parts = [whereVoice(ctx.accountId, filter)];
  if (filter.tab === 'missed') parts.push(callPhase(filter) === 0 ? Prisma.sql`NOT ${RETURNED}` : RETURNED);
  const after = afterCursorSql(filter);
  if (after) parts.push(after);
  const rows = await voiceCallRows(tx, ctx.accountId, Prisma.join(parts, ' AND '),
    Prisma.sql`ORDER BY c.started_at DESC, c.id DESC LIMIT ${filter.limit + 1}`);
  return rows.map((row) => ({ at: row.cursor_at, id: row.id, item: row }));
}

async function anyReturnedVoiceCall(tx: TenantTransaction, ctx: TenantContext, filter: CallFilter): Promise<boolean> {
  const [{ more }] = await tx.$queryRaw<{ more: boolean }[]>(Prisma.sql`SELECT EXISTS (SELECT 1 FROM voice_calls c
    WHERE c.account_id = ${ctx.accountId}::uuid AND ${VISIBLE} AND ${whereVoice(ctx.accountId, filter)} AND ${RETURNED}) AS more`);
  return more;
}

/** Newest first, by the microsecond text and then the id: the order PostgreSQL gives each table, so one cursor fits both. */
export function mergePlaced<A, B>(a: readonly PlacedCall<A>[], b: readonly PlacedCall<B>[]): PlacedCall<A | B>[] {
  const key = (row: PlacedCall<A | B>) => `${row.at} ${row.id}`;
  return [...a, ...b].sort((x, y) => (key(x) < key(y) ? 1 : key(x) > key(y) ? -1 : 0));
}

/**
 * One page of WhatsApp calls and AI calls together. `whatsapp`: WhatsApp calling is switched on. A member without voice.use
 * gets the WhatsApp calls and no error. A filter of one kind (number, answered by; line) hides the other. With a conversation
 * (ca2-e): the calls of that chat, see whereVoice.
 */
export async function listAllCalls(ctx: TenantContext, filter: CallFilter, { whatsapp }: { whatsapp: boolean }): Promise<AnyCallPage> {
  const whatsappRows = whatsapp && filter.source !== 'voice' && !filter.lineId;
  const voiceWanted = filter.source !== 'whatsapp' && !filter.numberId && !filter.agentId;
  const { page, mask } = await withTenant(ctx, async (tx) => {
    await withoutJit(tx);
    const voiceRows = voiceWanted && ctx.role !== undefined && await can(tx, { accountId: ctx.accountId, role: ctx.role }, 'voice.use');
    const rows = mergePlaced(whatsappRows ? await placedCalls(tx, ctx, filter) : [], voiceRows ? await placedVoiceCalls(tx, ctx, filter) : []);
    return {
      page: await pageOf(filter, rows, async () => (whatsappRows && await anyReturnedCall(tx, ctx, filter))
        || (voiceRows && await anyReturnedVoiceCall(tx, ctx, filter))),
      mask: await loadPhoneMask(tx, ctx),
    };
  });
  const isVoice = (row: CallListItem | VoiceCallRow): row is VoiceCallRow => 'cursor_at' in row;
  const now = new Date();
  const checkedTo = await checkedToFor(page.calls.filter(isVoice), now);
  return { ...page, calls: page.calls.map((row) => (isVoice(row) ? toVoiceItem(row, mask, checkedTo, now) : row)) };
}

/**
 * ca2-e: a contact's newest 100 confirmed AI calls in [after, before) that this member may see, for one page of the contact
 * timeline. In the caller's tenant transaction, after its check of voice.use.
 */
export async function listContactVoiceCallsBetween(tx: TenantTransaction, ctx: TenantContext, contactId: string,
  range: { before: Date | null; after: Date | null }): Promise<VoiceCallListItem[]> {
  const where = whereVoice(ctx.accountId, { tab: 'all', numberId: null, agentId: null, contactId, conversationId: null, from: range.after, to: range.before });
  const rows = await voiceCallRows(tx, ctx.accountId, Prisma.sql`c.channel <> 'web_test' AND ${where}`,
    Prisma.sql`ORDER BY c.started_at DESC, c.id DESC LIMIT ${CALL_PAGE_MAX}`);
  if (!rows.length) return [];
  const mask = await loadPhoneMask(tx, ctx), now = new Date();
  // Every row is confirmed, so how far the provider was read does not matter.
  return rows.map((row) => toVoiceItem(row, mask, null, now));
}
