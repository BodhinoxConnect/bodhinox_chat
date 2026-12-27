// One AI call for the people who may see it (ca1-e): its details, its transcript and its recording. The route has checked the
// switch, the session, the role, the permission and the rate limit; here the member must also see the call
// (voiceCallVisibleSql). A hidden call and one of another workspace are both not_found, as a call that does not exist.
//
// Words and audio leave only after an audit row names who asked: voice.transcript.viewed and voice.recording.played, once
// per member and call in PLAY_AUDIT_MINUTES. No storage address is ever made, and nothing here is logged.
import { Prisma } from '@prisma/client';

import { can } from '@/lib/auth/permissions';
import { PLAY_AUDIT_MINUTES } from '@/lib/calls/recording-limits';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { loadPhoneMask } from '@/lib/inbox/masking-apply';
import { checkedToFor, toVoiceItem, voiceCallRows, voiceCallVisibleSql, type VoiceCallListItem } from './call-list';
import { VOICE_SETTINGS_DEFAULTS } from './config';
import { callerListed } from './dnc';
import { voiceLinesEnabled } from './flag';
import type { OutboundRefusal } from './outbound-gate';
import type { EndedBy } from './state';

export class VoiceReviewError extends Error {
  constructor(readonly code: 'not_found' | 'invalid_cursor', readonly status: 404 | 400) {
    super(code);
    this.name = 'VoiceReviewError';
  }
}
const notFound = () => new VoiceReviewError('not_found', 404);

/** The end reasons the call page has a sentence for: what the voice service, ca1-b's gate, the sweep and the app store. */
export const VOICE_REASONS = [
  'caller_hung_up', 'agent_ended', 'max_length', 'silence', 'not_answered', 'session_refused', 'provider_error', 'service_error',
  'voice_off', 'ai_off', 'line_off', 'line_paused', 'no_agent', 'plan_off', 'workspace_suspended', 'workspace_busy', 'platform_busy',
  'provider_ended', 'no_word', 'service_never_joined', 'test_cancelled', 'dispatch_failed',
  'no_balance', 'spend_cap', 'rent_due',
  // ca3-c, only calls the AI makes. From 'person_hung_up' on these are keys of OUTBOUND_KEYS, or codes of the last check.
  'busy', 'dial_failed', 'not_dialled', 'voicemail', 'dial_refused',
  'person_hung_up', 'not_started', 'do_not_call', 'contact_blocked', 'request_gone', 'talked', 'number_unusable', 'line_not_ready', 'calls_out_off', 'number_not_paid',
] as const;
/** 'technical' stands for every code without a sentence: the raw code is never sent. */
export type VoiceReasonKey = (typeof VOICE_REASONS)[number] | 'technical';

type LastCheckCode = 'dispatch_failed' | 'call_gone' | 'contact_busy' | 'caller_hung_up' | 'too_late' | 'agent_changed' | 'number_changed' | 'no_price' | 'not_configured' | 'no_agent' | 'rent_due';
/**
 * For a call the AI makes: codes that share one sentence, and those whose sentence above speaks of a call coming in. A new code of the gate that is
 * neither here nor above does not compile.
 */
const OUTBOUND_KEYS: Record<LastCheckCode | Exclude<OutboundRefusal, (typeof VOICE_REASONS)[number]>, (typeof VOICE_REASONS)[number]> = {
  caller_hung_up: 'person_hung_up', dispatch_failed: 'not_started', too_late: 'not_started', contact_busy: 'not_started', call_gone: 'request_gone', rent_due: 'number_not_paid',
  no_number: 'number_unusable', number_unclear: 'number_unusable', number_is_ours: 'number_unusable', number_changed: 'number_unusable',
  no_agent: 'line_not_ready', agent_changed: 'line_not_ready', line_gone: 'line_not_ready', line_not_active: 'line_not_ready', line_leaving: 'line_not_ready',
  line_number_unclear: 'line_not_ready', no_trunk: 'line_not_ready', kyc_missing: 'line_not_ready', kyc_stale: 'line_not_ready', declaration_missing: 'line_not_ready',
  switch_off: 'calls_out_off', paused: 'calls_out_off', channel_off: 'calls_out_off', lines_off: 'calls_out_off', wallet_off: 'calls_out_off',
  no_price: 'calls_out_off', not_configured: 'calls_out_off', rules_missing: 'calls_out_off',
};

export function voiceReasonKey(code: string | null, direction: 'inbound' | 'outbound' = 'inbound'): VoiceReasonKey | null {
  if (code === null) return null;
  if (direction === 'outbound' && Object.hasOwn(OUTBOUND_KEYS, code)) return OUTBOUND_KEYS[code as keyof typeof OUTBOUND_KEYS];
  // Plivo's own word for the same thing (ca1-d).
  if (code === 'provider_not_answered') return 'not_answered';
  return (VOICE_REASONS as readonly string[]).includes(code) ? (code as VoiceReasonKey) : 'technical';
}

export interface VoiceCallDetail extends VoiceCallListItem {
  language: string | null;
  ended_by: EndedBy | null;
  reason: VoiceReasonKey | null;
  recording_seconds: number | null;
  /** Stored words of a call that has ended. */
  has_transcript: boolean;
  /** Older than the workspace's keeping time: words and audio are gone, whether or not this call had any. */
  past_keeping_time: boolean;
  /** The member may read the transcript and play the recording. */
  can_review: boolean;
  /** The member may delete the call once it has ended. */
  can_delete: boolean;
  /** ca3-d1: the caller's number is on the do-not-call list. Null: no number to put there (hidden, a browser test), or VOICE_LINES_ENABLED is off. */
  do_not_call: boolean | null;
  /** ca3-d1: the member may record a complaint about this call, with a number or without. Never for a browser test, or while VOICE_LINES_ENABLED is off. */
  can_complain: boolean;
}

export async function voiceCallDetail(ctx: TenantContext, callId: string): Promise<VoiceCallDetail> {
  const { row, mask, extra } = await withTenant(ctx, async (tx) => {
    const [found] = await voiceCallRows(tx, ctx.accountId, Prisma.sql`c.id = ${callId}::uuid`);
    if (!found) throw notFound();
    const [more] = await tx.$queryRaw<{ has_transcript: boolean; past_keeping_time: boolean }[]>`
      SELECT c.ended_at IS NOT NULL AND EXISTS (SELECT 1 FROM voice_call_turns t WHERE t.account_id = c.account_id AND t.call_id = c.id) AS has_transcript,
        c.started_at < now() - make_interval(days => COALESCE((SELECT s.retention_days FROM voice_settings s WHERE s.account_id = c.account_id),
          ${VOICE_SETTINGS_DEFAULTS.retention_days}::int)) AS past_keeping_time
      FROM voice_calls c WHERE c.account_id = ${ctx.accountId}::uuid AND c.id = ${callId}::uuid`;
    // Deleted between the two reads.
    if (!more) throw notFound();
    const may = async (permission: 'voice.review' | 'voice.settings') =>
      ctx.role !== undefined && can(tx, { accountId: ctx.accountId, role: ctx.role }, permission);
    return {
      row: found, mask: await loadPhoneMask(tx, ctx),
      extra: { ...more, can_review: await may('voice.review'), can_delete: await may('voice.settings') },
    };
  });
  const now = new Date();
  return {
    ...toVoiceItem(row, mask, await checkedToFor([row], now), now),
    language: row.language, ended_by: row.ended_by, reason: voiceReasonKey(row.end_reason, row.direction), recording_seconds: row.recording_seconds,
    ...extra,
    do_not_call: voiceLinesEnabled() ? await callerListed({ id: row.id, account_id: ctx.accountId }) : null,
    // What POST /api/voice/complaints asks: voice.settings. The call is one this member sees.
    can_complain: voiceLinesEnabled() && extra.can_delete && row.channel !== 'web_test',
  };
}

const VISIBLE = Prisma.raw(voiceCallVisibleSql('c'));

export type VoiceReviewAction = 'voice.transcript.viewed' | 'voice.recording.played' | 'voice.capture.viewed';

/**
 * Writes one audit row per member, call and action in PLAY_AUDIT_MINUTES, and throws when it cannot: the caller then sends
 * nothing. As the worker role, because row security shows audit rows to admins only: an agent's own check would never find
 * the earlier one. The lock is for the requests one play sends at the same time: without it each would write its own row.
 */
export async function auditVoiceReview(ctx: TenantContext & { userId: string }, callId: string, action: VoiceReviewAction): Promise<void> {
  await withTenant({ accountId: ctx.accountId, role: 'owner' }, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`voice-review:${action}:${ctx.userId}:${callId}`}, 0))`;
    const seen = await tx.$queryRaw<unknown[]>`SELECT 1 FROM audit_logs WHERE account_id = ${ctx.accountId}::uuid
      AND created_at > now() - make_interval(mins => ${PLAY_AUDIT_MINUTES}::int) AND action = ${action}
      AND user_id = ${ctx.userId}::uuid AND resource_id = ${callId} LIMIT 1`;
    if (!seen.length) await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${ctx.accountId}::uuid, ${ctx.userId}::uuid, ${action}, ${callId}, '{}'::jsonb)`;
  }, getWorkerPrisma());
}

export const TRANSCRIPT_PAGE = 500;

export interface VoiceTurn {
  seq: number;
  speaker: 'caller' | 'agent';
  /** Plain text a caller controls: never HTML, Markdown or a link. */
  content: string;
  language: string | null;
  /** From the start of the call, not of the audio (which starts at the answer). Null when the service sent no time. */
  started_ms: number | null;
  interrupted: boolean;
}
export interface VoiceTranscriptPage { turns: VoiceTurn[]; next_seq: number | null }

/** The `from_seq` of a request: the next_seq of the page before, 0 without one. */
export function parseFromSeq(value: string | null): number {
  if (!value) return 0;
  if (!/^\d{1,4}$/.test(value)) throw new VoiceReviewError('invalid_cursor', 400);
  return Number(value);
}

/** Up to TRANSCRIPT_PAGE turns from `fromSeq` on, audited before they are returned. Empty while the call runs. */
export async function readVoiceTranscript(ctx: TenantContext & { userId: string }, callId: string, fromSeq: number): Promise<VoiceTranscriptPage> {
  const rows = await withTenant(ctx, async (tx: TenantTransaction) => {
    const [call] = await tx.$queryRaw<{ ended: boolean }[]>(Prisma.sql`SELECT c.ended_at IS NOT NULL AS ended FROM voice_calls c
      WHERE c.account_id = ${ctx.accountId}::uuid AND c.id = ${callId}::uuid AND ${VISIBLE}`);
    if (!call) throw notFound();
    if (!call.ended) return [];
    return tx.$queryRaw<VoiceTurn[]>`SELECT seq, speaker, content, language, started_ms, interrupted FROM voice_call_turns
      WHERE account_id = ${ctx.accountId}::uuid AND call_id = ${callId}::uuid AND seq >= ${fromSeq}::int
      ORDER BY seq LIMIT ${TRANSCRIPT_PAGE + 1}`;
  });
  if (rows.length) await auditVoiceReview(ctx, callId, 'voice.transcript.viewed');
  return { turns: rows.slice(0, TRANSCRIPT_PAGE), next_seq: rows[TRANSCRIPT_PAGE]?.seq ?? null };
}

export interface OpenVoiceRecording { id: string; mime_type: string; byte_size: number }

/** The finished recording of a call this member may see. Anything else is not found. */
export async function openVoiceRecording(ctx: TenantContext, callId: string): Promise<OpenVoiceRecording> {
  const [row] = await withTenant(ctx, (tx) => tx.$queryRaw<OpenVoiceRecording[]>(Prisma.sql`
    SELECT r.id::text AS id, r.mime_type, r.byte_size::int AS byte_size
    FROM voice_call_recordings r JOIN voice_calls c ON c.account_id = r.account_id AND c.id = r.call_id
    WHERE r.account_id = ${ctx.accountId}::uuid AND r.call_id = ${callId}::uuid AND r.status = 'ready' AND ${VISIBLE}`));
  if (!row) throw notFound();
  return row;
}
