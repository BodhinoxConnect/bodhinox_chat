/**
 * What the voice service reports about a call (ca1-b, design 4.8, 4.9 and 4.11): turns and events, totals, the end.
 *
 * Every write names the call of the token row, inside withTenant for the token's workspace, with the call row locked
 * first. Repeats are harmless, also at the limits: the first turn, event and end stored win. Speech goes to
 * voice_call_turns and nowhere else, never to a log. The call's status never blocks a post; only the token does.
 */
import { z } from 'zod';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { voiceLinesEnabled } from '@/lib/voice/flag';
import { VOICE_END_GRACE_SECONDS, type VoiceEvent } from '@/lib/voice/state';
import { applyVoiceEvent } from './apply-event';
import { endCallTokens, renewSlot, type LockedCall, type TokenRef } from './call-tokens';
import { listCaller, optOutOffered } from './dnc';
import { logVoice, VoiceRefusal } from './internal-http';
import { checkUpload, lockOrRefuse, settleRecording, type RecordingStatus } from './recording-upload';
import { callerOptsOut } from './safety/opt-out';

/** Turn numbers stay below this, so a call can never hold more turns and a repeat never meets a limit. */
export const MAX_CALL_TURNS = 2_000;
export const MAX_CALL_EVENTS = 500;
const MAX_CONTENT = 2_000;
const MAX_OFFSET_MS = 1_200_000;
const MAX_MISSING_RANGES = 50;
const CLOCK_MARGIN_MS = 60_000;

/**
 * The events the service may report. 'answered' is the only one that changes the call; 'opt_out' puts the caller on the do-not-call list (ca3-d1);
 * 'ready' says that the agent waits for the phone of a call we make (ca3-c).
 */
export const VOICE_SERVICE_EVENTS = ['answered', 'ai_retry', 'backup_used', 'opt_out', 'ready'] as const;

/** ca3-c: dials the phone of one call, `{ callId }`. */
export const VOICE_DIAL_PLACE_JOB = 'voice.dial_place';

const offset = z.int().min(0).max(MAX_OFFSET_MS).nullable();
const unixMs = z.int().min(0);
const count = z.int().min(0).max(10_000);
const latency = z.int().min(0).max(600_000).nullable();
const amount = z.int().min(0).max(10_000_000).nullable();

const turnSchema = z.strictObject({
  seq: z.int().min(0).max(MAX_CALL_TURNS - 1),
  speaker: z.enum(['caller', 'agent']),
  // Characters as PostgreSQL and Python count them. A NUL or half a surrogate pair cannot be stored as text.
  content: z.string().min(1).max(MAX_CONTENT * 2).refine((text) => [...text].length <= MAX_CONTENT && !text.includes('\0') && !/\p{Surrogate}/u.test(text)),
  started_ms: offset,
  ended_ms: offset,
  language: z.string().regex(/^[a-z]{2,3}-[A-Z]{2}$/).nullable(),
  interrupted: z.boolean(),
}).refine((turn) => turn.started_ms === null || turn.ended_ms === null || turn.ended_ms >= turn.started_ms);

const eventSchema = z.strictObject({
  key: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/),
  kind: z.enum(VOICE_SERVICE_EVENTS),
  code: z.string().regex(/^[a-z0-9_]{1,60}$/).nullable(),
  value_ms: offset,
  at_ms: unixMs,
}).refine((event) => event.kind !== 'opt_out' || event.code === 'voice' || event.code === 'key');

export const turnsSchema = z.strictObject({
  turns: z.array(turnSchema).max(50),
  events: z.array(eventSchema).max(50),
}).refine((body) => body.turns.length + body.events.length > 0)
  .refine((body) => new Set(body.turns.map((turn) => turn.seq)).size === body.turns.length);
export type TurnsBody = z.infer<typeof turnsSchema>;

export const metricsSchema = z.strictObject({
  caller_turns: count, agent_turns: count, interruptions: count,
  first_reply_ms: latency, reply_p50_ms: latency, reply_p95_ms: latency, stop_p90_ms: latency,
  stt_seconds: amount, tts_characters: amount, llm_input_tokens: amount, llm_output_tokens: amount,
});
export type MetricsBody = z.infer<typeof metricsSchema>;

export const finishSchema = z.strictObject({
  outcome: z.enum(['ended', 'not_answered', 'failed']),
  ended_by: z.enum(['caller', 'agent', 'limit', 'service']),
  reason: z.enum(['caller_hung_up', 'agent_ended', 'max_length', 'silence', 'not_answered', 'session_refused', 'provider_error', 'service_error',
    // ca3-c, only calls we make, each with its own outcome (contradicts). The service's word is no proof that nobody was phoned: 'app:dial_sent' decides that.
    'busy', 'dial_failed', 'not_dialled', 'voicemail']),
  answered_at_ms: unixMs.nullable(),
  ended_at_ms: unixMs,
  duration_seconds: z.int().min(0).max(1_200).nullable(),
  last_seq: z.int().min(-1).max(MAX_CALL_TURNS - 1),
  recording: z.enum(['none', 'pending', 'uploaded', 'failed']),
  engine: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(),
});
export type FinishBody = z.infer<typeof finishSchema>;

/** The one outcome that each reason of ca3-c goes with. All but 'ended' say that nobody was reached. */
const OUTBOUND_OUTCOMES: Partial<Record<FinishBody['reason'], FinishBody['outcome']>> = {
  busy: 'not_answered', dial_failed: 'failed', not_dialled: 'failed', voicemail: 'ended',
};

/** A reason of ca3-c, or a 'not_answered' of a call we make, that cannot be true for this call. Stored, "nobody was reached" about an answered call would let the app phone that person again. */
function contradicts(call: LockedCall, body: FinishBody): boolean {
  const outcome = OUTBOUND_OUTCOMES[body.reason], answered = body.answered_at_ms !== null || body.duration_seconds !== null;
  if (!outcome) return call.direction === 'outbound' && body.outcome !== 'ended' && [body.outcome, body.reason].includes('not_answered') && answered;
  if (call.direction !== 'outbound' || body.outcome !== outcome) return true;
  return outcome !== 'ended' && (call.answered_at !== null || answered);
}

const inCall = <T>(ref: TokenRef, fn: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
  withTenant({ accountId: ref.accountId, role: 'owner' }, fn, getWorkerPrisma());

/** A time the service reported, moved into what is possible for this call: 60 s before its row to 60 s from now. */
export function withinCall(ms: number, createdAt: Date, now: Date): Date {
  return new Date(Math.min(Math.max(ms, createdAt.getTime() - CLOCK_MARGIN_MS), now.getTime() + CLOCK_MARGIN_MS));
}

/** The turn numbers from 0 to `lastSeq` that are not stored, as [from, to] ranges, at most 50. `stored` is ascending. */
export function missingRanges(stored: readonly number[], lastSeq: number): [number, number][] {
  const ranges: [number, number][] = [];
  let next = 0;
  for (const seq of [...stored.filter((n) => n <= lastSeq), lastSeq + 1]) {
    if (seq > next) ranges.push([next, seq - 1]);
    if (ranges.length === MAX_MISSING_RANGES) break;
    next = seq + 1;
  }
  return ranges;
}

export async function storeTurns(ref: TokenRef, body: TurnsBody): Promise<{ stored: number; duplicates: number }> {
  const result = await inCall(ref, async (tx) => {
    const { call, token } = await lockOrRefuse(tx, ref, 'turns');
    const turns = await insertTurns(tx, ref.accountId, call.id, body.turns);
    const events = await insertEvents(tx, call, token.issue_no, body.events);
    // ca3-d1. The service tells the caller "your number is on the list" as soon as this post is accepted. So the event counts also without a place
    // among the 500, and when the switch went off after `session` had offered it. The phrases are looked for only while the switch is on.
    const reported = body.events.some((event) => event.kind === 'opt_out') && (voiceLinesEnabled() || await optOutOffered(tx, call));
    // Refused only when nothing of the post has a place: events over the limit must never cost the turns beside them.
    if (events.dropped && !events.stored && !events.known && !body.turns.length && !reported) throw new VoiceRefusal(409, 'call_limit');
    // Only what this post brought: a repeat of an old one is no new wish, and an admin may have taken the number out since.
    const event = reported ? events.optOut : null;
    const words = voiceLinesEnabled() && body.turns.some((turn) => turn.speaker === 'caller' && turns.fresh.has(turn.seq) && callerOptsOut(turn.content));
    const listed = event || words ? await listCaller(tx, call, event?.code ?? 'voice', !words && !event?.stored) : false;
    // The caller hears that the number is on the list, but the contact lost it since `session` said so (offerOptOut leaves no note for a hidden one).
    const unlisted = event !== null && listed === null && await optOutOffered(tx, call);
    await renewSlot(tx, ref.tokenId);
    const stored = turns.stored + events.stored;
    return { stored, duplicates: body.turns.length + body.events.length - stored, conflicts: turns.conflicts, dropped: events.dropped, listed, unlisted };
  });
  if (result.conflicts) logVoice({ route: 'turns', code: 'turn_conflict', accountId: ref.accountId });
  if (result.dropped) logVoice({ route: 'turns', code: 'event_limit', accountId: ref.accountId });
  if (result.listed) logVoice({ route: 'turns', code: 'opt_out_listed' });
  if (result.unlisted) logVoice({ route: 'turns', code: 'opt_out_no_number', accountId: ref.accountId });
  return { stored: result.stored, duplicates: result.duplicates };
}

async function insertTurns(tx: TenantTransaction, accountId: string, callId: string, turns: TurnsBody['turns'],
): Promise<{ stored: number; conflicts: number; fresh: Set<number> }> {
  if (!turns.length) return { stored: 0, conflicts: 0, fresh: new Set() };
  const rows = JSON.stringify(turns);
  const inserted = await tx.$queryRaw<{ seq: number }[]>`
    INSERT INTO voice_call_turns(account_id, call_id, seq, speaker, content, language, started_ms, ended_ms, interrupted)
    SELECT ${accountId}::uuid, ${callId}::uuid, t.seq, t.speaker, t.content, t.language, t.started_ms, t.ended_ms, t.interrupted
    FROM jsonb_to_recordset(${rows}::jsonb)
      AS t(seq int, speaker text, content text, language text, started_ms int, ended_ms int, interrupted boolean)
    ON CONFLICT DO NOTHING RETURNING seq`;
  const fresh = new Set(inserted.map((row) => row.seq));
  if (inserted.length === turns.length) return { stored: inserted.length, conflicts: 0, fresh };
  // The first text stored wins. Another text under the same number means a faulty service, so it is logged, without the text.
  const [{ n }] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n
    FROM jsonb_to_recordset(${rows}::jsonb) AS t(seq int, content text)
    JOIN voice_call_turns s ON s.account_id = ${accountId}::uuid AND s.call_id = ${callId}::uuid AND s.seq = t.seq
    WHERE s.content <> t.content`;
  return { stored: inserted.length, conflicts: n, fresh };
}

/** Under the call lock, so what is read here cannot change before the insert. New events beyond the limit are dropped. */
async function insertEvents(tx: TenantTransaction, call: LockedCall, issueNo: number, events: TurnsBody['events'],
): Promise<{ stored: number; known: number; dropped: number; optOut: { code: 'voice' | 'key'; stored: boolean } | null }> {
  if (!events.length) return { stored: 0, known: 0, dropped: 0, optOut: null };
  // The prefix keeps the service away from keys meant for Plivo or the sweep, and one agent away from another's.
  const byKey = new Map<string, TurnsBody['events'][number]>();
  for (const event of events) if (!byKey.has(`svc:${issueNo}:${event.key}`)) byKey.set(`svc:${issueNo}:${event.key}`, event);
  const known = await tx.$queryRaw<{ event_key: string }[]>`SELECT event_key FROM voice_call_events
    WHERE account_id = ${call.account_id}::uuid AND call_id = ${call.id}::uuid AND event_key = ANY(${[...byKey.keys()]}::text[])`;
  for (const { event_key } of known) byKey.delete(event_key);
  const [have] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM voice_call_events
    WHERE account_id = ${call.account_id}::uuid AND call_id = ${call.id}::uuid`;
  const fresh = [...byKey].slice(0, Math.max(0, MAX_CALL_EVENTS - have.n));

  const now = new Date();
  let current = call;
  const records: object[] = [];
  for (const [key, event] of fresh) {
    const at = withinCall(event.at_ms, call.created_at, now);
    if (event.kind === 'answered')
      current = (await applyVoiceEvent(tx, current, { type: 'answered', at }, { key, source: 'service', code: event.code, valueMs: event.value_ms, now })).call;
    // The other kinds are a record and nothing more: applied = false, they change no status.
    else records.push({ event_key: key, kind: event.kind, code: event.code, value_ms: event.value_ms, occurred_at: at.toISOString() });
  }
  if (records.length) await tx.$executeRaw`INSERT INTO voice_call_events(account_id, call_id, event_key, kind, source, code, value_ms, applied, occurred_at)
    SELECT ${call.account_id}::uuid, ${call.id}::uuid, e.event_key, e.kind, 'service', e.code, e.value_ms, false, e.occurred_at
    FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb)
      AS e(event_key text, kind text, code text, value_ms int, occurred_at timestamptz)`;
  // Only a new one, and only while the phone of a call we make is not dialled yet: also not when the same post says that it was answered.
  if (current.direction === 'outbound' && current.status === 'dialing' && fresh.some(([, event]) => event.kind === 'ready')) await queueDialPlaceTx(tx, call);
  // Not known before this post. The stored ones come first; a dropped one leaves no trace, so it can be a repeat.
  const at = [...byKey.values()].findIndex((event) => event.kind === 'opt_out');
  const optOut = at < 0 ? null : { code: [...byKey.values()][at].code as 'voice' | 'key', stored: at < fresh.length };
  return { stored: fresh.length, known: known.length, dropped: byKey.size - fresh.length, optOut };
}

/**
 * ca3-c, in the transaction that stores 'ready'. Once per call, whatever the service repeats. The job checks everything again before it dials. One
 * lane key for all: the phone company takes one new call a second.
 */
async function queueDialPlaceTx(tx: TenantTransaction, call: LockedCall): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, lane_key, max_attempts)
    VALUES(${VOICE_DIAL_PLACE_JOB}, ${call.account_id}::uuid, ${JSON.stringify({ callId: call.id })}::jsonb, ${`voice-dial-place:${call.id}`}, 'voice-dial-place', 5)
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

/** Whole totals so far, never an amount to add. Never bill from them: they are the service's own word. */
export async function storeMetrics(ref: TokenRef, m: MetricsBody): Promise<{ stored: true }> {
  await inCall(ref, async (tx) => {
    const { call } = await lockOrRefuse(tx, ref, 'metrics');
    await tx.$executeRaw`INSERT INTO voice_call_metrics(account_id, call_id, caller_turns, agent_turns, interruptions, first_reply_ms, reply_p50_ms,
        reply_p95_ms, stop_p90_ms, stt_seconds, tts_characters, llm_input_tokens, llm_output_tokens)
      VALUES(${ref.accountId}::uuid, ${call.id}::uuid, ${m.caller_turns}::int, ${m.agent_turns}::int, ${m.interruptions}::int, ${m.first_reply_ms}::int,
        ${m.reply_p50_ms}::int, ${m.reply_p95_ms}::int, ${m.stop_p90_ms}::int, ${m.stt_seconds}::int, ${m.tts_characters}::int,
        ${m.llm_input_tokens}::int, ${m.llm_output_tokens}::int)
      ON CONFLICT (account_id, call_id) DO UPDATE SET caller_turns = EXCLUDED.caller_turns, agent_turns = EXCLUDED.agent_turns,
        interruptions = EXCLUDED.interruptions, first_reply_ms = EXCLUDED.first_reply_ms, reply_p50_ms = EXCLUDED.reply_p50_ms,
        reply_p95_ms = EXCLUDED.reply_p95_ms, stop_p90_ms = EXCLUDED.stop_p90_ms, stt_seconds = EXCLUDED.stt_seconds,
        tts_characters = EXCLUDED.tts_characters, llm_input_tokens = EXCLUDED.llm_input_tokens, llm_output_tokens = EXCLUDED.llm_output_tokens
      -- An older post that arrives late must not undo a newer one.
      WHERE voice_call_metrics.caller_turns + voice_call_metrics.agent_turns <= EXCLUDED.caller_turns + EXCLUDED.agent_turns`;
    await renewSlot(tx, ref.tokenId);
  });
  return { stored: true };
}

const FINISH_KEY = 'svc:finish';

/** The first finish fixes status and times and frees the live slot; a later one only moves the recording forwards. */
export async function finishCall(ref: TokenRef, body: FinishBody): Promise<{
  status: string; missing_turns: [number, number][]; recording: RecordingStatus;
}> {
  // Storage is asked before the transaction, so no lock waits for it. Also after a reported failure: an upload whose reply
  // was lost is there, and the service cannot know it.
  const check = body.recording === 'uploaded' || body.recording === 'failed' ? await checkUpload(ref) : null;
  const result = await inCall(ref, async (tx) => {
    const { call } = await lockOrRefuse(tx, ref, 'finish');
    const now = new Date();
    let adjusted = false;
    const time = (ms: number) => {
      const at = withinCall(ms, call.created_at, now);
      if (at.getTime() !== ms) adjusted = true;
      return at;
    };
    if (contradicts(call, body)) {
      // The service sends nothing after a 422, so the proof of an answer in this body is kept, also when its 'answered' event was lost. The sweep ends the call.
      const answered = body.answered_at_ms ?? (body.duration_seconds ? body.ended_at_ms - body.duration_seconds * 1_000 : null);
      if (answered !== null) await applyVoiceEvent(tx, call, { type: 'answered', at: time(answered) }, { key: 'svc:finish_answered', source: 'service', now });
      return null;
    }
    const at = time(body.ended_at_ms);
    const answeredAt = body.answered_at_ms === null ? null : time(body.answered_at_ms);
    const event: VoiceEvent = body.outcome === 'ended'
      ? { type: 'ended', at, by: body.ended_by, reason: body.reason, answeredAt, durationSeconds: body.duration_seconds }
      : { type: body.outcome, at, code: body.reason };
    const first = await applyVoiceEvent(tx, call, event, { key: FINISH_KEY, source: 'service', now });
    // 'not_answered' for a call that was answered. Stored, it would use up the only finish, and nothing could settle the call.
    if (first.stored && !first.transition && ['in_progress', 'unknown'].includes(call.status)) throw new VoiceRefusal(422, 'invalid');
    if (first.stored) {
      // Plivo's end came first and stays, but it has no length of ours: this finish brings it, capped as in the state machine.
      if (call.status === 'completed' && call.ended_by === 'provider' && call.duration_seconds === null && body.outcome === 'ended' && body.duration_seconds !== null)
        await tx.$executeRaw`UPDATE voice_calls SET duration_seconds = ${Math.min(body.duration_seconds, call.max_call_seconds + VOICE_END_GRACE_SECONDS)}::int
          WHERE account_id = ${ref.accountId}::uuid AND id = ${call.id}::uuid`;
      if (body.engine !== undefined) await tx.$executeRaw`UPDATE voice_calls SET engine = ${body.engine}
        WHERE account_id = ${ref.accountId}::uuid AND id = ${call.id}::uuid`;
      await endCallTokens(tx, call.id);
    }
    const recording = await settleRecording(tx, ref.accountId, call.id, check);
    const stored = await tx.$queryRaw<{ seq: number }[]>`SELECT seq FROM voice_call_turns
      WHERE account_id = ${ref.accountId}::uuid AND call_id = ${call.id}::uuid ORDER BY seq`;
    return { status: first.call.status, missing_turns: missingRanges(stored.map((row) => row.seq), body.last_seq), recording, adjusted: adjusted && first.stored };
  });
  // After the commit, because of the answer.
  if (!result) throw new VoiceRefusal(422, 'invalid');
  if (result.adjusted) logVoice({ route: 'finish', code: 'time_adjusted', accountId: ref.accountId });
  return { status: result.status, missing_turns: result.missing_turns, recording: result.recording };
}
