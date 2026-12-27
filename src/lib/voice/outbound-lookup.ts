/**
 * The voice.dial_lookup job (ca3-c): the phone company's record of a call the AI made. Server only, worker only.
 *
 * It only reads there. Its own answer decides nothing about the request: it links a record that is proven to be this call's, and voice.status
 * (provider-status.ts) applies it like the report of a call that came in: proof, length, money, and the request (outbound-settle.ts).
 * "NO RECORD" IS NEVER "NOT DIALLED": a call without a record stays as it is, and an unclear dial stays with a person.
 *
 * THE LINK: Plivo's record has no field for a key of ours, so it is found by the number we dialled, its direction and the time of 'app:dial_sent', and by the
 * line it shows. Two records that fit decide nothing. After a carrier failover the record shows a number that is no line of ours: taken only when none shows ours,
 * and only from the third look on. It can be the failover of another workspace that phoned the same person, and by then that call's own record or ours is there too.
 *
 * Every look queues the next before it asks, so trouble at Plivo does not end the row: only the last look tries again. LOCKS: the call, then the receipts. No lock is held while
 * Plivo answers. The dialled number is never stored here and never logged.
 */
import { openReconciliationItem, istDay } from '@/lib/billing/reconciliation';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { lockCall } from './call-tokens';
import { callerSpellings } from './caller-number';
import { DIAL_LOOK_MINUTES, DIAL_SENT_KEY, queueDialLookup } from './outbound-settle';
import { queueStatusLook, storeProviderReceipts, type ProviderEndedCall } from './provider-receipts';
import { conversation, fitsCall, MATCH_START_AFTER_SECONDS, MATCH_START_BEFORE_SECONDS, matchCandidates, sameLength } from './provider-status';
import { fetchRecordPage, plivoCredentials } from './telephony/plivo-records';

/** A call of ours has ended by then: its longest talk (900 s), the ringing, and what the clocks may differ. */
const ENDS_WITHIN_MS = 30 * 60_000;
/** So many dials of one line that all ended as busy, one after another, are shown to staff. Not fewer: a call that somebody declines is busy too. */
export const BUSY_IN_A_ROW = 10;
/** The first look that takes the record of a carrier failover: 30 minutes after the end. */
const FAILOVER_LOOK = 3;

interface Dialled { sent_at: Date; number: string | null; line_id: string; line_number: string }

const sameNumber = (one: string, other: string) => callerSpellings(one)[0] === callerSpellings(other)[0];

/** The dial as it is stored, or null when there is nothing to look for: not dialled, confirmed, live again, too old, or the call or its line is gone. */
async function dialled(tx: TenantTransaction, accountId: string, callId: string): Promise<Dialled | null> {
  // The request has the number that was dialled while it waits for this call. After that the contact's, and of a deleted contact the one kept on the call.
  const [row] = await tx.$queryRaw<Dialled[]>`SELECT s.occurred_at AS sent_at, l.id::text AS line_id, l.phone_number AS line_number,
      COALESCE((SELECT r.phone_number FROM voice_call_requests r WHERE r.account_id = c.account_id AND r.call_id = c.id AND r.phone_number IS NOT NULL LIMIT 1),
        (SELECT NULLIF(k.phone_normalized, '') FROM contacts k WHERE k.account_id = c.account_id AND k.id = c.contact_id), c.remote_phone) AS number
    FROM voice_calls c
    JOIN voice_call_events s ON s.account_id = c.account_id AND s.call_id = c.id AND s.event_key = ${DIAL_SENT_KEY}
    JOIN voice_lines l ON l.account_id = c.account_id AND l.id = c.line_id
    WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND c.direction = 'outbound' AND c.channel = 'pstn'
      AND c.provider_confirmed_at IS NULL AND c.ended_at > now() - interval '150 minutes'`;
  return row ?? null;
}

/**
 * A refused trunk login and a carrier's block reach us as "busy", like a person who talks. So a line whose last dials were all busy is shown to staff, once
 * a day. Nothing is changed.
 */
async function noteBusyLine(tx: TenantTransaction, accountId: string, callId: string, lineId: string): Promise<void> {
  const [row] = await tx.$queryRaw<{ all_busy: boolean }[]>`SELECT count(*) = ${BUSY_IN_A_ROW}::int AND bool_and(d.busy) AS all_busy FROM (
      SELECT c.end_reason IS NOT DISTINCT FROM 'busy' AND COALESCE(c.provider_duration_seconds, 0) = 0 AS busy
      FROM voice_calls c JOIN voice_call_events s ON s.account_id = c.account_id AND s.call_id = c.id AND s.event_key = ${DIAL_SENT_KEY}
      WHERE c.account_id = ${accountId}::uuid AND c.line_id = ${lineId}::uuid AND c.direction = 'outbound'
        AND s.occurred_at <= (SELECT o.occurred_at FROM voice_call_events o WHERE o.account_id = ${accountId}::uuid AND o.call_id = ${callId}::uuid AND o.event_key = ${DIAL_SENT_KEY})
      ORDER BY s.occurred_at DESC, c.id LIMIT ${BUSY_IN_A_ROW}) d`;
  // `busy_line_id`, not `line_id`: by that name line-check.ts finds and ends its own items of this kind.
  if (row?.all_busy) await openReconciliationItem(tx, { accountId, kind: 'line_provider_mismatch', sourceRef: `${lineId}:busy:${istDay(new Date())}`,
    detail: { reason: 'busy', workspace_id: accountId, busy_line_id: lineId } });
}

/** Whether a record's caller id was a line of ours, of any workspace, at that time. */
async function anyLine(tx: TenantTransaction, record: ProviderEndedCall): Promise<boolean> {
  for (const spelling of callerSpellings(record.lineNumber!)) {
    const found = await tx.$queryRaw<unknown[]>`SELECT 1 FROM crm_voice_line_for_provider(${spelling}, ${record.initiatedAt}::timestamptz) LIMIT 1`;
    if (found.length) return true;
  }
  return false;
}

/** One transaction: decides under the call's lock which record is this call's, and hands it to voice.status. */
async function linkRecord(tx: TenantTransaction, accountId: string, callId: string, look: number, records: ProviderEndedCall[]): Promise<void> {
  const call = await lockCall(tx, callId);
  // Erased, deleted, confirmed or live again since: nothing is stored.
  const dial = call ? await dialled(tx, accountId, callId) : null;
  const [ours] = dial ? await matchCandidates(tx, accountId, { callId }) : [];
  if (!dial?.number || !ours) return;

  const fits: ProviderEndedCall[] = [];
  for (const record of records) {
    const late = record.initiatedAt.getTime() - dial.sent_at.getTime();
    if (late < -MATCH_START_BEFORE_SECONDS * 1000 || late > MATCH_START_AFTER_SECONDS * 1000) continue;
    // The start was compared with the dial, not with the row: the agent got ready in between. The number is the one we asked for. The ends as for a call in.
    if (fitsCall({ ...record, callerNumber: dial.number }, { ...ours, started_at: record.initiatedAt, has_contact: false, remote_phone: dial.number }) !== 'fits') continue;
    const taken = await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_webhook_receipts WHERE call_uuid = ${record.callUuid} AND call_id <> ${callId}::uuid LIMIT 1`;
    if (!taken.length) fits.push(record);
  }
  let chosen = fits.filter((record) => record.lineNumber !== null && sameNumber(record.lineNumber, dial.line_number));
  // A failover before that look only when it is the very talk our agent had: nobody has two with the same end and length. The alert for a talk without
  // proof starts earlier than the look.
  const sameTalk = (record: ProviderEndedCall) => conversation(ours) && call?.end_reason !== 'voicemail' && sameLength(record, ours);
  if (!chosen.length) for (const record of fits) {
    if ((look >= FAILOVER_LOOK || sameTalk(record)) && record.lineNumber !== null && !(await anyLine(tx, record))) chosen = [...chosen, record];
  }
  if (chosen.length !== 1) return;

  // The reader of all records may have stored it already, and Plivo may have sent it to us as well.
  const [{ callUuid }] = chosen;
  await storeProviderReceipts(tx, 'record', chosen);
  const receipts = await tx.$queryRaw<{ id: string; call_id: string | null }[]>`SELECT id::text, call_id::text FROM voice_webhook_receipts
    WHERE call_uuid = ${callUuid} ORDER BY id FOR UPDATE`;
  // Linked by an earlier look, or to another call a moment ago.
  if (receipts.some((receipt) => receipt.call_id !== null)) return;
  for (const { id } of receipts) {
    await tx.$executeRaw`UPDATE voice_webhook_receipts SET call_id = ${callId}::uuid, line_number = ${dial.line_number}, outcome = 'waiting', processed_at = NULL, looks = 1
      WHERE id = ${id}::uuid`;
    await queueStatusLook(tx, { id, callUuid }, 1);
  }
}

/**
 * The voice.dial_lookup job. Payload: { callId, look }. Trouble at Plivo ends a look that has a next one, so an outage does not fill the bulk lane with
 * tries. The last look throws it as one word, and the queue tries again.
 */
export async function runVoiceDialLookup(accountId: string, callId: string, look: unknown, assertLease: () => void = () => {}): Promise<void> {
  if (typeof look !== 'number' || !Number.isInteger(look) || look < 1 || look > DIAL_LOOK_MINUTES.length) throw new Error('Invalid voice.dial_lookup payload');
  const worker = <T>(work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());
  const dial = await worker(async (tx) => {
    const found = await dialled(tx, accountId, callId);
    if (!found) return null;
    if (look === 1) await noteBusyLine(tx, accountId, callId, found.line_id);
    await queueDialLookup(tx, accountId, callId, look + 1);
    return found;
  });
  const credentials = plivoCredentials();
  if (!dial?.number || !credentials) return;

  const from = new Date(dial.sent_at.getTime() - MATCH_START_BEFORE_SECONDS * 1000), to = new Date(Math.min(Date.now(), dial.sent_at.getTime() + ENDS_WITHIN_MS));
  const records = new Map<string, ProviderEndedCall>();
  for (const dialledNumber of callerSpellings(dial.number)) {
    assertLease();
    const page = await fetchRecordPage(credentials, { from, to, offset: 0, dialledNumber });
    if (!page.ok) {
      if (look === DIAL_LOOK_MINUTES.length) throw new Error(`voice dial lookup: ${page.error}`);
      console.warn('[voice] dial', { step: 'lookup', code: page.error });
      return;
    }
    // A record we cannot see or read could be the one, or a second one that fits.
    if (page.total > page.count || page.skipped) { console.warn('[voice] dial', { step: 'lookup', code: 'not_all_read' }); return; }
    for (const record of page.calls) records.set(record.callUuid, record);
  }
  assertLease();
  if (records.size) await worker((tx) => linkRecord(tx, accountId, callId, look, [...records.values()]));
}
