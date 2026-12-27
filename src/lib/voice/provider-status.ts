/**
 * The voice.status job: one report of Plivo on an ended call is matched to our call and applied (ca1-d, design 3.6 and
 * 3.7). Server only, worker only.
 *
 * TENANCY: no field of the report names a workspace. The workspace comes only from our own line row, by the dialled
 * number at the time of the call (crm_voice_line_for_provider), and every read or write of a call after that runs
 * inside withTenant for that workspace, so row security scopes it. A report for a number that is not ours opens no
 * workspace at all.
 *
 * LOCKS: the call's contact first, then the voice_calls row (lockCall), then its events, then its tokens, then the receipt, which is written last.
 * Erasure takes them in the same order. The contact, because the call's row is written twice here (the proof, then the end), and at the second write
 * PostgreSQL itself locks the contact: after the call, while an erasure that has the contact waits for the call.
 *
 * PROOF: provider_confirmed_at is written when Plivo's word covers what our row claims. Plivo's "nobody answered" never
 * confirms a call our row says was answered; the report ends as 'disagrees' and the call stays unconfirmed.
 *
 * SAFE AGAINST: a forged report (nothing reaches this job without Plivo's signature or Plivo's own API); a repeated
 * one (one receipt per source and call, one event key per call, looks counted on the receipt); a late one (a final call
 * state never changes; only the proof and Plivo's duration are added); reports out of order (a call that is still live
 * waits for its own `finish`, which carries the better reason).
 *
 * The job never throws to wait for a report or a call: it counts a look on the receipt and queues the next one in the same transaction (1, 3, 7
 * and 15 minutes after the first). After the last look a report without a call ends as 'unseen', or as 'erased' when the
 * call was removed before the report came. No voice_calls row is
 * ever created here, and no LiveKit room is touched. Numbers and call ids are never logged.
 */
import { Prisma, type PrismaClient } from '@prisma/client';
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { voiceAgentEnabled } from '@/lib/voice/flag';
import type { VoiceEvent } from '@/lib/voice/state';
import { applyVoiceEvent } from '@/lib/voice/apply-event';
import { callEndedTx } from '@/lib/voice/call-ended';
import { callerSpellings } from '@/lib/voice/caller-number';
import { endCallTokens, lockCall } from '@/lib/voice/call-tokens';
import { queuePostcallTx } from '@/lib/voice/postcall-queue';
import { LAST_STATUS_LOOK, queueStatusLook, STATUS_LOOK_GAPS_SECONDS } from '@/lib/voice/provider-receipts';

/** Plivo's hang-up code for a call it blocked because the media left India. */
export const INDIA_MEDIA_BLOCK_CODE = 4590;
/** A caller who waited at least this long should have a row of ours [assumed]: the agent needs up to 13 s to join and post. */
export const ROW_EXPECTED_WAIT_SECONDS = 15;
/** Both sides answered and their durations differ by more than this [assumed]: 'duration_gap'. */
export const DURATION_GAP_SECONDS = 5;
/** ca3-b: a fallback lasts 45 s at most without a transferred conversation, so a longer "message" was answered by somebody else. */
export const MESSAGE_MAX_SECONDS = 60;
/** While our call is live and Plivo's end is younger than this, our own `finish` is waited for. */
export const OWN_FINISH_WAIT_SECONDS = 120;
/** Rule c: our start may be this long before and after Plivo's. */
export const MATCH_START_BEFORE_SECONDS = 10;
export const MATCH_START_AFTER_SECONDS = 60;
/** Rule c: what two clocks may differ [assumed]. */
export const MATCH_CLOCK_SECONDS = 2;
/** Rule c: two proven ends of one call are at most this far apart. */
export const MATCH_END_SECONDS = 15;

const LIVE = ['ringing', 'dialing', 'in_progress'];
const FINAL = ['completed', 'missed', 'failed'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type MatchedOutcome = 'matched' | 'disagrees' | 'duration_gap';
type FinalOutcome = MatchedOutcome | 'erased' | 'unseen' | 'ambiguous' | 'no_line' | 'not_active' | 'outbound';

/** What a receipt says about the call. */
export interface ProviderFacts {
  callUuid: string;
  callerNumber: string | null;
  initiatedAt: Date;
  answeredAt: Date | null;
  endedAt: Date;
  durationSeconds: number | null;
  hangupCode: number | null;
}

// ------------------------------------------------------------------------------------------------------------ pure rules

/** Plivo says somebody answered: an answer time, or a duration above 0. */
export function providerAnswered(facts: Pick<ProviderFacts, 'answeredAt' | 'durationSeconds'>): boolean {
  return facts.answeredAt !== null || (facts.durationSeconds ?? 0) > 0;
}

/**
 * Plivo's facts as an event for the state machine, and the code its event row keeps. end_reason allows no digits, so
 * Plivo's number goes only on the event.
 */
export function providerEvent(facts: ProviderFacts, outbound = false): { event: VoiceEvent; code: string | undefined } {
  const code = facts.hangupCode === null ? undefined : `plivo_${facts.hangupCode}`;
  const at = facts.endedAt;
  // Of a call we made the answer counts more: whoever answered is not phoned again (outbound-settle.ts).
  if (facts.hangupCode === INDIA_MEDIA_BLOCK_CODE && !(outbound && providerAnswered(facts))) return { event: { type: 'failed', at, code: 'media_left_india', source: 'provider' }, code };
  if (!providerAnswered(facts)) return { event: { type: 'not_answered', at, code: 'provider_not_answered', source: 'provider' }, code };
  return {
    event: { type: 'ended', at, by: 'provider', reason: 'provider_ended', answeredAt: facts.answeredAt, durationSeconds: facts.durationSeconds, source: 'provider' },
    code,
  };
}

/**
 * Whether what we gave the caller of a refused call (ca3-b) explains that Plivo says answered: a message only for as long as one can last. A
 * forward has no limit, also when the staff phone did not answer and the message was spoken: we never learn which of the two it was.
 */
function fallbackAnswered(facts: ProviderFacts, fallback: string | null | undefined): boolean {
  if (!providerAnswered(facts)) return false;
  const seconds = facts.durationSeconds ?? (facts.endedAt.getTime() - facts.answeredAt!.getTime()) / 1000;
  return fallback === 'forward' || (fallback === 'message' && seconds <= MESSAGE_MAX_SECONDS);
}

/** How Plivo's facts and our call, as it is stored after the event, agree. A final state never changes; the difference is shown. */
export function receiptOutcome(facts: ProviderFacts,
  call: { status: string; answered_at: Date | null; duration_seconds: number | null; fallback?: string | null; direction?: string }): MatchedOutcome {
  if (call.status === 'missed' && fallbackAnswered(facts, call.fallback)) return 'matched';
  const answered = providerAnswered(facts);
  // A call we made that nobody answered, by our own word, is 'failed', never 'missed'.
  if (answered ? call.status === 'missed' || (call.direction === 'outbound' && call.answered_at === null) : call.answered_at !== null) return 'disagrees';
  if (answered && call.answered_at !== null && call.duration_seconds !== null && facts.durationSeconds !== null
    && Math.abs(call.duration_seconds - facts.durationSeconds) > DURATION_GAP_SECONDS) return 'duration_gap';
  return 'matched';
}

/**
 * Should we have a row for this call? Decided once, at the first look. Always when Plivo says it was answered; else only
 * when the line was active, voice was on and the caller waited long enough for the agent to join and post.
 */
export function rowExpected(facts: ProviderFacts, lineStatus: string, voiceOn: boolean): boolean {
  if (providerAnswered(facts)) return true;
  return lineStatus === 'active' && voiceOn && facts.endedAt.getTime() - facts.initiatedAt.getTime() >= ROW_EXPECTED_WAIT_SECONDS * 1000;
}

/** A call of ours that rule c may match. */
export interface MatchCandidate {
  channel: string;
  status: string;
  started_at: Date;
  answered_at: Date | null;
  ended_at: Date | null;
  ended_by: string | null;
  provider_confirmed_at: Date | null;
  remote_phone: string | null;
  /** A contact is linked; remote_phone is empty then. */
  has_contact: boolean;
  /** The linked contact's number as stored now, or null. */
  contact_phone: string | null;
  /** A token row of the call still holds a live-call slot: our service is posting. */
  posting: boolean;
  duration_seconds?: number | null;
  /** ca3-b: what the caller of a refused call got, 'message' or 'forward'. */
  fallback?: string | null;
}

/**
 * Rule c, conditions 1 to 6, for one call: 'fits', 'no', or 'wait' while our service still posts for it. The line is
 * the query's condition; condition 7 (no other report fits the same call) is the caller's.
 */
export function fitsCall(facts: ProviderFacts, call: MatchCandidate): 'fits' | 'wait' | 'no' {
  // 1. A phone call nobody has confirmed yet. A browser test or a WhatsApp call is never matched.
  if (call.channel !== 'pstn' || call.provider_confirmed_at !== null) return 'no';
  // 2. Our start is near Plivo's.
  const startGap = call.started_at.getTime() - facts.initiatedAt.getTime();
  if (startGap < -MATCH_START_BEFORE_SECONDS * 1000 || startGap > MATCH_START_AFTER_SECONDS * 1000) return 'no';
  // 4. Plivo's end is not before our start or answer: the record of a missed call must not end the caller's quick redial.
  const ourLatest = (call.answered_at ?? call.started_at).getTime();
  if (facts.endedAt.getTime() < ourLatest - MATCH_CLOCK_SECONDS * 1000) return 'no';
  // 3. The same caller. A number hidden on one side only is no match.
  const ours = call.has_contact ? call.contact_phone : call.remote_phone;
  const bothHidden = facts.callerNumber === null && !call.has_contact && call.remote_phone === null;
  if (!bothHidden && (facts.callerNumber === null || ours === null || callerSpellings(facts.callerNumber)[0] !== callerSpellings(ours)[0])) return 'no';
  // 5. Our service is no longer posting. A lost finish meets this about two minutes after the last post.
  if (LIVE.includes(call.status) && call.posting) return 'wait';
  // 6. Two proven ends are close. Ours is not proven when the sweep wrote it, or when the call was never answered: a
  // refused call ends for us at once, but for Plivo perhaps only after the ringing.
  const proven = FINAL.includes(call.status) && call.ended_by !== 'sweep' && call.answered_at !== null && call.ended_at !== null;
  if (proven && Math.abs(call.ended_at!.getTime() - facts.endedAt.getTime()) > MATCH_END_SECONDS * 1000) return 'no';
  // Two hidden numbers match only when the ends were really compared. A refused call with a fallback has no end to compare, but its fallback must
  // explain the answer: it proves no conversation and costs nothing, and without a match it would look like a call answered elsewhere.
  if (bothHidden && !proven && !fallbackAnswered(facts, call.fallback)) return 'no';
  return 'fits';
}

/** A call our agent answered, with an end of its own: the one that may be charged. */
export const conversation = (call: MatchCandidate) => !call.fallback && call.answered_at !== null && call.ended_by !== 'sweep';
export const sameLength = (facts: ProviderFacts, call: MatchCandidate) => facts.durationSeconds !== null && call.duration_seconds != null
  && Math.abs(call.duration_seconds - facts.durationSeconds) <= DURATION_GAP_SECONDS;

// ------------------------------------------------------------------------------------------------------------------ rows

interface ReceiptRow {
  id: string; call_uuid: string; direction: string; line_number: string | null; caller_number: string | null;
  initiated_at: Date; answered_at: Date | null; ended_at: Date; duration_seconds: number | null; hangup_code: number | null;
  outcome: string; row_expected: boolean | null; looks: number; call_id: string | null;
}

const factsOf = (r: Pick<ReceiptRow, 'call_uuid' | 'caller_number' | 'initiated_at' | 'answered_at' | 'ended_at' | 'duration_seconds' | 'hangup_code'>): ProviderFacts => ({
  callUuid: r.call_uuid, callerNumber: r.caller_number, initiatedAt: r.initiated_at, answeredAt: r.answered_at, endedAt: r.ended_at,
  durationSeconds: r.duration_seconds, hangupCode: r.hangup_code,
});

type Db = PrismaClient | TenantTransaction;

/**
 * Ends a waiting receipt. The caller's number goes with it (the table's CHECK demands that). False when it was no longer waiting, or when a report of a call
 * out was linked to its call a moment ago (outbound-lookup.ts): its next look applies it.
 */
async function finish(db: Db, receiptId: string, outcome: FinalOutcome, ids: { lineId?: string; callId?: string } = {}): Promise<boolean> {
  const changed = await db.$executeRaw`UPDATE voice_webhook_receipts SET outcome = ${outcome}, processed_at = now(), caller_number = NULL,
      line_id = COALESCE(${ids.lineId ?? null}::uuid, line_id), call_id = COALESCE(${ids.callId ?? null}::uuid, call_id)
    WHERE id = ${receiptId}::uuid AND outcome = 'waiting' AND (${outcome} <> 'outbound' OR call_id IS NULL)`;
  return changed === 1;
}

/**
 * The removed call (removed-calls.ts) that this report without a call was about, or null: same line, started when Plivo's did.
 * One removed call explains one Plivo call, so the next caller, whom we really missed, still counts.
 */
async function removedCall(tx: TenantTransaction, receipt: ReceiptRow): Promise<string | null> {
  const [found] = await tx.$queryRaw<{ call_id: string }[]>`SELECT t.call_id::text FROM voice_webhook_receipts t
    WHERE t.outcome = 'erased' AND t.call_uuid = t.call_id::text AND t.line_number = ${receipt.line_number}
      AND t.initiated_at BETWEEN ${new Date(receipt.initiated_at.getTime() - MATCH_START_BEFORE_SECONDS * 1000)}::timestamptz
        AND ${new Date(receipt.initiated_at.getTime() + MATCH_START_AFTER_SECONDS * 1000)}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM voice_webhook_receipts o WHERE o.call_id = t.call_id AND o.id <> t.id AND o.call_uuid <> ${receipt.call_uuid})
    ORDER BY t.initiated_at LIMIT 1`;
  return found?.call_id ?? null;
}

/**
 * Counts this look and queues the next, in the caller's transaction and only when `looks` still equals the job's look: the
 * same job run twice adds one next look. After the last look the receipt ends as `last`.
 */
async function lookAgain(tx: TenantTransaction, receipt: ReceiptRow, look: number, last: FinalOutcome, callId?: string): Promise<void> {
  if (look >= LAST_STATUS_LOOK) {
    const removed = last === 'unseen' ? await removedCall(tx, receipt) : null;
    await finish(tx, receipt.id, removed ? 'erased' : last, { callId: removed ?? callId });
    return;
  }
  const counted = await tx.$executeRaw`UPDATE voice_webhook_receipts SET looks = ${look + 1}::smallint, call_id = COALESCE(${callId ?? null}::uuid, call_id)
    WHERE id = ${receipt.id}::uuid AND outcome = 'waiting' AND looks = ${look}::smallint`;
  if (counted !== 1) return;
  await queueStatusLook(tx, { id: receipt.id, callUuid: receipt.call_uuid }, look + 1, new Date(Date.now() + STATUS_LOOK_GAPS_SECONDS[look] * 1000));
}

type CandidateRow = MatchCandidate & { id: string };

/**
 * Calls of this workspace as rule c sees them: one by id, or those of a line that came in, started near Plivo's start and belong to no other Plivo call. A
 * call we made to the same person at that moment is never one of these: its record is found by outbound-lookup.ts.
 */
export async function matchCandidates(tx: TenantTransaction, accountId: string, where: { callId: string } | { lineId: string; callUuid: string; initiatedAt: Date }): Promise<CandidateRow[]> {
  const filter = 'callId' in where ? Prisma.sql`c.id = ${where.callId}::uuid`
    : Prisma.sql`c.line_id = ${where.lineId}::uuid AND c.channel = 'pstn' AND c.direction = 'inbound' AND c.provider_confirmed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM voice_webhook_receipts r WHERE r.call_id = c.id AND r.call_uuid <> ${where.callUuid})
      AND c.started_at BETWEEN ${new Date(where.initiatedAt.getTime() - MATCH_START_BEFORE_SECONDS * 1000)}::timestamptz
        AND ${new Date(where.initiatedAt.getTime() + MATCH_START_AFTER_SECONDS * 1000)}::timestamptz`;
  return tx.$queryRaw<CandidateRow[]>`SELECT c.id::text, c.channel, c.status, c.started_at, c.answered_at, c.ended_at, c.ended_by, c.provider_confirmed_at,
      c.duration_seconds, c.fallback,
      c.remote_phone, c.contact_id IS NOT NULL AS has_contact,
      (SELECT NULLIF(k.phone_normalized, '') FROM contacts k WHERE k.account_id = c.account_id AND k.id = c.contact_id) AS contact_phone,
      EXISTS (SELECT 1 FROM voice_call_tokens t WHERE t.account_id = c.account_id AND t.call_id = c.id AND t.slot_until > now()) AS posting
    FROM voice_calls c
    WHERE c.account_id = ${accountId}::uuid AND ${filter}
    ORDER BY c.started_at, c.id LIMIT 20`;
}

type Found =
  /** `linked`: by a call id a receipt already holds (rules 0 and a). `id`: by Plivo's id (rule b). `fit`: by rule c. */
  | { kind: 'call'; callId: string; rule: 'linked' | 'id' | 'fit' }
  | { kind: 'ambiguous' }
  /** `contested`: one call fits, and another waiting report fits it too. */
  | { kind: 'none'; contested: boolean };

/** Step 2: which call is it? Reads only; everything is decided again under the lock. */
async function findCall(tx: TenantTransaction, accountId: string, lineId: string, receipt: ReceiptRow, look: number): Promise<Found> {
  // 0. This receipt was linked at an earlier look.
  if (receipt.call_id) return { kind: 'call', callId: receipt.call_id, rule: 'linked' };
  // a. The other receipt of the same Plivo call (webhook and record) is linked.
  const twins = await tx.$queryRaw<{ call_id: string }[]>`SELECT DISTINCT call_id::text FROM voice_webhook_receipts
    WHERE call_uuid = ${receipt.call_uuid} AND id <> ${receipt.id}::uuid AND call_id IS NOT NULL LIMIT 2`;
  // b. Our call carries Plivo's id.
  const [byId] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM voice_calls
    WHERE account_id = ${accountId}::uuid AND provider_call_id = ${receipt.call_uuid} AND channel = 'pstn'`;
  // One Plivo call confirms at most one of our calls.
  if (twins.length > 1 || (twins.length === 1 && byId && twins[0].call_id !== byId.id)) return { kind: 'ambiguous' };
  if (twins.length === 1) return { kind: 'call', callId: twins[0].call_id, rule: 'linked' };
  if (byId) return { kind: 'call', callId: byId.id, rule: 'id' };

  // c. Line, caller and time.
  const facts = factsOf(receipt);
  const near = await matchCandidates(tx, accountId, { lineId, callUuid: receipt.call_uuid, initiatedAt: receipt.initiated_at });
  const verdicts = near.map((call) => ({ call, verdict: fitsCall(facts, call) }));
  const fits = verdicts.filter((v) => v.verdict === 'fits');
  let [chosen] = fits;
  if (fits.length > 1 && fits.every((v) => v.call.fallback)) {
    // ca3-b: only refused calls. Nothing is charged for any of them, and an ambiguous report would stand in the way of every call near it (7). One
    // whose fallback explains the answer, and of those the first that did not start before Plivo's call: so each report leaves the next its own.
    // Of a forward and a message that began together or just after it the message: a forward explains every length, so it can take the report that is
    // left. A message call that began before the forward has a report of its own.
    const explained = fits.filter((v) => fallbackAnswered(facts, v.call.fallback)), open = explained.length ? explained : fits;
    const first = open.find((v) => v.call.started_at >= facts.initiatedAt) ?? open[open.length - 1];
    chosen = (first.call.fallback === 'forward' && open.find((v) => v.call.fallback === 'message'
      && v.call.started_at >= first.call.started_at
      && v.call.started_at.getTime() - first.call.started_at.getTime() <= MATCH_START_BEFORE_SECONDS * 1000)) || first;
  } else if (fits.length > 1) {
    // ca3-b: one answered call, and beside it only refused ones with a fallback. The report of the answered call has its length. One with another
    // length may be the refused call's: it waits until the answered call has its own report, and never takes it.
    const answered = fits.filter((v) => conversation(v.call));
    if (answered.length !== 1 || fits.some((v) => v !== answered[0] && !v.call.fallback)) return { kind: 'ambiguous' };
    [chosen] = answered;
    if (!sameLength(facts, chosen.call)) return { kind: 'none', contested: true };
  }
  // A call our service still posts for may fit later. At the last look the one that fits now is taken.
  if (fits.length === 0 || (look < LAST_STATUS_LOOK && verdicts.some((v) => v.verdict === 'wait'))) return { kind: 'none', contested: false };
  const { call } = chosen;
  if (call.fallback) return { kind: 'call', callId: call.id, rule: 'fit' };
  // 7. No other waiting report of another Plivo call fits this call too. A report that already ended as ambiguous near
  // this call counts as well (its number is gone, so it cannot be compared): else the second of two competing reports
  // would win only because the first gave up a moment earlier.
  const rivals = await tx.$queryRaw<ReceiptRow[]>`SELECT id::text, call_uuid, direction, line_number, caller_number, initiated_at, answered_at, ended_at,
      duration_seconds, hangup_code, outcome, row_expected, looks, call_id::text
    FROM voice_webhook_receipts
    WHERE outcome IN ('waiting', 'ambiguous') AND call_id IS NULL AND direction = 'inbound' AND line_number = ${receipt.line_number} AND call_uuid <> ${receipt.call_uuid}
      AND initiated_at BETWEEN ${new Date(call.started_at.getTime() - MATCH_START_AFTER_SECONDS * 1000)}::timestamptz
        AND ${new Date(call.started_at.getTime() + MATCH_START_BEFORE_SECONDS * 1000)}::timestamptz
    LIMIT 20`;
  // ca3-b: a report with another length that fits a refused call too is no rival of the one with the right length.
  const elsewhere = (rival: ProviderFacts) => sameLength(facts, call) && !sameLength(rival, call)
    && near.some((other) => other.fallback && fitsCall(rival, other) === 'fits');
  const contests = (rival: ProviderFacts) => fitsCall(rival, call) === 'fits' && !elsewhere(rival);
  if (rivals.some((rival) => rival.outcome === 'ambiguous' || contests(factsOf(rival)))) return { kind: 'none', contested: true };
  return { kind: 'call', callId: call.id, rule: 'fit' };
}

/** Steps 2 and 3, in one transaction of the line's workspace. */
async function settle(tx: TenantTransaction, accountId: string, lineId: string, receipt: ReceiptRow, look: number): Promise<void> {
  const facts = factsOf(receipt);
  const found = await findCall(tx, accountId, lineId, receipt, look);
  if (found.kind === 'ambiguous') { await finish(tx, receipt.id, 'ambiguous'); return; }
  if (found.kind === 'none') return lookAgain(tx, receipt, look, found.contested ? 'ambiguous' : 'unseen');

  // The contact, then the call row (LOCKS, above). Null: not of this workspace, or deleted since.
  const [seen] = await tx.$queryRaw<{ contact_id: string | null }[]>`SELECT contact_id::text FROM voice_calls WHERE account_id = ${accountId}::uuid AND id = ${found.callId}::uuid`;
  if (seen?.contact_id) await tx.$queryRaw`SELECT 1 FROM contacts WHERE account_id = ${accountId}::uuid AND id = ${seen.contact_id}::uuid FOR KEY SHARE`;
  const call = await lockCall(tx, found.callId);
  // Merged or linked meanwhile: the contact it has now is not locked. The job runs again. One that was deleted needs no lock.
  if (call?.contact_id && call.contact_id !== seen?.contact_id) throw new Error('voice status contact moved');
  const [now] = call ? await matchCandidates(tx, accountId, { callId: call.id }) : [];
  if (!call || !now) {
    // A linked call that a person deleted since: the report was matched, and never looks for another call.
    if (found.rule === 'linked') { await finish(tx, receipt.id, 'matched'); return; }
    return lookAgain(tx, receipt, look, 'unseen');
  }
  if (now.channel !== 'pstn') return lookAgain(tx, receipt, look, 'unseen');
  // Another Plivo call was linked to our call already.
  const [other] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM voice_webhook_receipts
    WHERE call_id = ${call.id}::uuid AND call_uuid <> ${receipt.call_uuid} LIMIT 1`;
  if (found.rule === 'fit') {
    // Decided again on the locked row: a `finish` or another report may have come in between.
    if (other || fitsCall(facts, now) !== 'fits') return lookAgain(tx, receipt, look, 'unseen');
  } else if (other) {
    // One of the two is wrong, and a person must look.
    await finish(tx, receipt.id, 'ambiguous');
    return;
  }

  // 1 and 2. The proof and Plivo's duration, each written once, also on a call that is final. Rule c never writes provider_call_id.
  // A call nobody answered at Plivo proves no conversation: with the voice service's secret, one could be invented on top of
  // any real ring. So it proves our call only once that has ended without an answer; else the call stays unconfirmed, and
  // 15 minutes later it reads "not confirmed" and raises voice_unconfirmed. A report that adds nothing writes nothing, so
  // the same report again leaves updated_at alone.
  const prove = (proven: boolean) => tx.$executeRaw`UPDATE voice_calls SET
      provider_confirmed_at = CASE WHEN ${proven}::boolean THEN COALESCE(provider_confirmed_at, now()) ELSE provider_confirmed_at END,
      provider_duration_seconds = COALESCE(provider_duration_seconds, ${facts.durationSeconds}::int)
    WHERE account_id = ${accountId}::uuid AND id = ${call.id}::uuid
      AND ((${proven}::boolean AND provider_confirmed_at IS NULL) OR (provider_duration_seconds IS NULL AND ${facts.durationSeconds}::int IS NOT NULL))`;
  await prove(providerAnswered(facts));

  // 3. Our own finish carries a better reason and should win. The link is kept, so the next look finds the call by rule 0.
  const applyAt = new Date();
  if (LIVE.includes(call.status) && look < LAST_STATUS_LOOK && applyAt.getTime() - facts.endedAt.getTime() < OWN_FINISH_WAIT_SECONDS * 1000)
    return lookAgain(tx, receipt, look, 'unseen', call.id);

  // 4 and 5. One event per Plivo call, whichever source reports it first.
  const { event, code } = providerEvent(facts, call.direction === 'outbound');
  const applied = await applyVoiceEvent(tx, call, event, { key: `plivo:${receipt.call_uuid}:ended`, source: 'provider', code, now: applyAt });
  // 6. A proven end frees the slot and closes the tokens; a call that stays live or unknown keeps them. Never revoked.
  if (FINAL.includes(applied.call.status)) await endCallTokens(tx, call.id);
  if (!providerAnswered(facts) && FINAL.includes(applied.call.status) && applied.call.answered_at === null) await prove(true);
  // A call that had ended before its proof came is read now (ca2-a), and told to webhooks and the CRM (ca2-e).
  await queuePostcallTx(tx, accountId, call.id);
  await callEndedTx(tx, accountId, call.id);
  // 7. The receipt last.
  await finish(tx, receipt.id, receiptOutcome(facts, { ...applied.call, fallback: now.fallback }), { callId: call.id });
}

/** The voice.status job. Payload: { receiptId, look }. */
export async function runVoiceStatus(payload: Record<string, unknown>, assertLease: () => void = () => {}): Promise<void> {
  const receiptId = payload.receiptId, look = payload.look;
  if (typeof receiptId !== 'string' || !UUID.test(receiptId) || typeof look !== 'number' || !Number.isInteger(look) || look < 0 || look > LAST_STATUS_LOOK)
    throw new Error('Invalid voice.status payload');
  assertLease();
  const db = getWorkerPrisma();
  const [receipt] = await db.$queryRaw<ReceiptRow[]>`SELECT id::text, call_uuid, direction, line_number, caller_number, initiated_at, answered_at, ended_at,
      duration_seconds, hangup_code, outcome, row_expected, looks, call_id::text
    FROM voice_webhook_receipts WHERE id = ${receiptId}::uuid`;
  // Finished, erased or removed by retention: nothing to do.
  if (!receipt || receipt.outcome !== 'waiting') return;

  // Step 1: the line, and with it the workspace.
  // A call we made: voice.dial_lookup links it to our call, or the other receipt of the same Plivo call is linked already. Else it changes nothing.
  if (receipt.direction !== 'inbound' && receipt.call_id === null) {
    const [twin] = await db.$queryRaw<Pick<ReceiptRow, 'call_id' | 'line_number'>[]>`UPDATE voice_webhook_receipts r SET call_id = t.call_id, line_number = t.line_number
      FROM voice_webhook_receipts t WHERE r.id = ${receipt.id}::uuid AND r.outcome = 'waiting' AND r.call_id IS NULL AND t.call_uuid = r.call_uuid AND t.id <> r.id
        AND t.direction = 'outbound' AND t.call_id IS NOT NULL RETURNING r.call_id::text, r.line_number`;
    if (!twin) { await finish(db, receipt.id, 'outbound'); return; }
    Object.assign(receipt, twin);
  }
  if (receipt.line_number === null) { await finish(db, receipt.id, 'no_line'); return; }
  const lines = await db.$queryRaw<{ account_id: string; line_id: string; line_status: string }[]>`
    SELECT account_id::text, line_id::text, line_status FROM crm_voice_line_for_provider(${receipt.line_number}, ${receipt.initiated_at}::timestamptz)`;
  if (lines.length === 0) { await finish(db, receipt.id, 'no_line'); return; }
  if (lines.length > 1) { await finish(db, receipt.id, 'ambiguous'); return; }
  const [line] = lines;
  // The app stores no row for a call to a line that was never connected. One that has calls is pending only because it got another trunk (lines.ts): the
  // report may be about a call from before that, which is confirmed and charged like any other.
  if (line.line_status === 'pending') {
    const calls = await withTenant({ accountId: line.account_id, role: 'owner' }, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_calls
      WHERE account_id = ${line.account_id}::uuid AND line_id = ${line.line_id}::uuid LIMIT 1`, db);
    if (!calls.length) { await finish(db, receipt.id, 'not_active', { lineId: line.line_id }); return; }
  }
  if (receipt.row_expected === null) {
    const expected = rowExpected(factsOf(receipt), line.line_status, voiceAgentEnabled() && aiDeploymentEnabled());
    await db.$executeRaw`UPDATE voice_webhook_receipts SET line_id = ${line.line_id}::uuid, row_expected = ${expected}::boolean
      WHERE id = ${receipt.id}::uuid AND outcome = 'waiting' AND row_expected IS NULL`;
  }

  assertLease();
  await withTenant({ accountId: line.account_id, role: 'owner' }, (tx) => settle(tx, line.account_id, line.line_id, receipt, look), db);
}
