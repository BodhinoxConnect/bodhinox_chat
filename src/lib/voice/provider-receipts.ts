/**
 * What Plivo reported about one ended call, kept small (ca1-d, design 3.3 to 3.6). Server only.
 *
 * Both sources, Plivo's call records and its signed webhook, are reduced to the same few facts and stored through the
 * same function: one voice_webhook_receipts row and its first voice.status job, in one transaction. A repeat of the same
 * source for the same call stores nothing. No raw body is kept, and nothing here names a workspace: that comes later,
 * from our own line row.
 *
 * Numbers and call ids are never logged.
 */
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { LONG_RETRY_ATTEMPTS } from '@/lib/jobs/retry';
import { callerDigits, inboundDigits } from '@/lib/voice/inbound';

export type ReceiptSource = 'webhook' | 'record';

/** The facts of one ended call. Times are instants; numbers are digits with the country code. */
export interface ProviderEndedCall {
  callUuid: string;
  direction: 'inbound' | 'outbound';
  /** Our number: the dialled one of an inbound call. Null when it is not a number. */
  lineNumber: string | null;
  /** Kept for an inbound call only, until the receipt is finished. Null for a withheld number. */
  callerNumber: string | null;
  initiatedAt: Date;
  answeredAt: Date | null;
  endedAt: Date;
  durationSeconds: number | null;
  hangupCode: number | null;
  hangupSource: string | null;
}

export const VOICE_STATUS_JOB = 'voice.status';
/** Looks 0 to 4: at once, then 1, 3, 7 and 15 minutes after the first. The gap before look n is STATUS_LOOK_GAPS_SECONDS[n - 1]. */
export const STATUS_LOOK_GAPS_SECONDS = [60, 120, 240, 480] as const;
export const LAST_STATUS_LOOK = STATUS_LOOK_GAPS_SECONDS.length;

const CALL_UUID = /^[A-Za-z0-9-]{8,64}$/;
const LINE_NUMBER = /^[1-9][0-9]{7,14}$/;
const TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|\+00:?00)?$/;

/** Plivo's "YYYY-MM-DD HH:MM[:SS]", which is UTC. Null for anything else, a date that does not exist included. */
export function plivoTime(value: unknown): Date | null {
  const m = typeof value === 'string' ? TIME.exec(value.trim()) : null;
  if (!m) return null;
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0'].map(Number);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const at = new Date(ms);
  const real = at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day && at.getUTCHours() === hour
    && at.getUTCMinutes() === minute && at.getUTCSeconds() === second;
  return real && year >= 2020 && year <= 2100 ? at : null;
}

/** A whole number in the range, from a number or its decimal text. */
function whole(value: unknown, max: number): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^[0-9]{1,6}$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isInteger(n) && n >= 0 && n <= max ? n : null;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** What both sources are reduced with. Null when the call id, the direction, the start or the end is missing or makes no sense. */
export function endedCall(raw: {
  callUuid: unknown; direction: unknown; from: unknown; to: unknown; initiated: unknown; answered: unknown; ended: unknown;
  duration: unknown; hangupCode: unknown; hangupSource: unknown;
}): ProviderEndedCall | null {
  const callUuid = text(raw.callUuid), direction = text(raw.direction)?.toLowerCase();
  const initiatedAt = plivoTime(raw.initiated), endedAt = plivoTime(raw.ended);
  if (!callUuid || !CALL_UUID.test(callUuid) || (direction !== 'inbound' && direction !== 'outbound')) return null;
  if (!initiatedAt || !endedAt || endedAt.getTime() < initiatedAt.getTime()) return null;
  const answer = plivoTime(raw.answered);
  // Ours is the dialled number of an inbound call and the caller id of an outbound one. The other party of an outbound
  // call is never kept.
  const ours = text(direction === 'inbound' ? raw.to : raw.from);
  const line = ours === null ? null : inboundDigits(ours);
  const source = text(raw.hangupSource)?.toLowerCase().replace(/[ -]+/g, '_') ?? null;
  return {
    callUuid, direction,
    lineNumber: line !== null && LINE_NUMBER.test(line) ? line : null,
    callerNumber: direction === 'inbound' ? callerDigits(text(raw.from)) : null,
    initiatedAt,
    // An answer outside the call is no answer time; the duration still says whether somebody answered.
    answeredAt: answer && answer.getTime() >= initiatedAt.getTime() && answer.getTime() <= endedAt.getTime() ? answer : null,
    endedAt,
    durationSeconds: whole(raw.duration, 86_400),
    hangupCode: whole(raw.hangupCode, 99_999),
    hangupSource: source !== null && /^[a-z_]{1,20}$/.test(source) ? source : null,
  };
}

/**
 * The end of a call from the parameters of a verified webhook. Null for every other event (ringing and answered come
 * from our own voice service) and for an end without a call id, a start or an end time.
 */
export function endedCallFromWebhook(params: ReadonlyMap<string, string>): ProviderEndedCall | null {
  if (params.get('Event') !== 'Hangup') return null;
  return endedCall({
    callUuid: params.get('CallUUID'), direction: params.get('Direction'), from: params.get('From'), to: params.get('To'),
    initiated: params.get('StartTime'), answered: params.get('AnswerTime'), ended: params.get('EndTime'),
    duration: params.get('Duration'), hangupCode: params.get('HangupCauseCode'), hangupSource: params.get('HangupSource'),
  });
}

/** One receipt per source and call: Plivo may send the same callback more than once, and a record is read many times. */
export function receiptDedupeKey(source: ReceiptSource, callUuid: string): string {
  return createHash('sha256').update(`${source}:${callUuid}`).digest('hex');
}

/**
 * One look of the voice.status job at a receipt. A key per look: with one key per receipt a later look would be dropped,
 * because finished job rows are kept. The lane key makes the two receipts of one call run in order.
 */
export async function queueStatusLook(tx: Prisma.TransactionClient, receipt: { id: string; callUuid: string }, look: number, runAt: Date | null = null): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type, payload, dedupe_key, max_attempts, lane_key, run_at)
    VALUES(${VOICE_STATUS_JOB}, ${JSON.stringify({ receiptId: receipt.id, look })}::jsonb, ${`voice-status:${receipt.id}:${look}`},
      ${LONG_RETRY_ATTEMPTS}, ${`voice:${receipt.callUuid}`}, COALESCE(${runAt}::timestamptz, now()))
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

/** Stores the new ones of `calls` with their first job, in the caller's worker transaction. Returns how many were new. */
export async function storeProviderReceipts(tx: Prisma.TransactionClient, source: ReceiptSource, calls: readonly ProviderEndedCall[]): Promise<number> {
  let stored = 0;
  for (const call of calls) {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO voice_webhook_receipts(source, dedupe_key, call_uuid, direction, line_number, caller_number, initiated_at, answered_at, ended_at,
        duration_seconds, hangup_code, hangup_source)
      VALUES(${source}, ${receiptDedupeKey(source, call.callUuid)}, ${call.callUuid}, ${call.direction}, ${call.lineNumber}, ${call.callerNumber},
        ${call.initiatedAt}::timestamptz, ${call.answeredAt}::timestamptz, ${call.endedAt}::timestamptz, ${call.durationSeconds}::int,
        ${call.hangupCode}::int, ${call.hangupSource})
      ON CONFLICT (dedupe_key) DO NOTHING RETURNING id::text`;
    if (!row) continue;
    await queueStatusLook(tx, { id: row.id, callUuid: call.callUuid }, 0);
    stored += 1;
  }
  return stored;
}

/** Receipts and jobs commit together or not at all: a webhook is acknowledged, and read_to moves, only after this. */
export async function persistProviderReceipts(source: ReceiptSource, calls: readonly ProviderEndedCall[]): Promise<number> {
  if (!calls.length) return 0;
  return getWorkerPrisma().$transaction((tx) => storeProviderReceipts(tx, source, calls));
}
