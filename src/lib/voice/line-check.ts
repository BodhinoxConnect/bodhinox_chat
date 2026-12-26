/**
 * The voice.line_check job (ca3-b, design 9.1 step 3, 9.5 and 9.6): what the phone company says about one workspace's application and
 * numbers. Every hour while a request is open, else once a day. Server only, worker only.
 *
 * - The application's state is kept. Accepted: a request in 'checking' becomes 'approved'. Rejected: it becomes 'needs_customer', and staff
 *   choose the reason.
 * - A removed number the phone company does not show opens a staff item (`<line>:not_found`). Only when staff have resolved it, so looked
 *   there themselves, and the phone company still does not show the number, does the line get provider_released_at. Until then it is ours.
 * - While the workspace is being deleted no request becomes 'approved', so nobody rents a number for it. After a cancelled deletion the next run does it.
 * - Staff items: line_left (also `<line>:removed:at_once` with the removal itself (lines.ts), `<line>:removed` 3 days after it when staff have closed that one, and `<line>:closing:<time of the deletion request>` while the
 *   workspace is being deleted) and line_provider_mismatch, once per change. Calls go on in every case.
 * - What a customer wants of us, also with the switch off and without credentials (noteWishes): `<line>:release_asked:<time of the wish>` and
 *   `<request>:request_cancelled`. The customer's own action queues a run for that (settings.ts, tellStaff).
 *
 * The phone company is asked outside any transaction, so staff can link other ids meanwhile: an answer is kept only while the ids are
 * still the ones that were asked. With VOICE_LINES_ENABLED off, or without credentials, nothing is asked and nothing else changes. An error
 * of the phone company is stored as one word, not thrown: the next slot is the retry. Logged: that word.
 */
import { Prisma } from '@prisma/client';
import { openReconciliationItem } from '@/lib/billing/reconciliation';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { voiceLinesEnabled } from './flag';
import type { ProviderCheckError } from './provider-check';
import { plivoNumbers } from './telephony/plivo';
import type { NumberProvider } from './telephony/provider';

/** What a run learned about one number. 'unreadable': an answer in a form we do not know. */
type Answer = { subaccountId: string | null } | 'not_ours' | 'unreadable';

export const VOICE_LINE_CHECK_JOB = 'voice.line_check';
const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
/** A removed number still at the phone company after this long was forgotten there, and costs money. */
const LEFT_AFTER_MS = 3 * DAY_MS;
/** No new question after this long: the timers lane has one slot. */
const RUN_BUDGET_MS = 20_000;
/** The next slot takes over from a run that failed. */
const MAX_ATTEMPTS = 2;

// The last slot queued by this process. Several workers meet at the dedupe key.
let lastSlot = -1;

/** One job per workspace to look up: an hourly key while a request is open, else a daily one. Returns how many workspaces there are. */
export async function scheduleVoiceLineChecks(now: number = Date.now()): Promise<number> {
  const slot = Math.floor(now / HOUR_MS);
  if (!voiceLinesEnabled() || slot === lastSlot || !plivoNumbers()) return 0;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string; open_request: boolean }[]>`
    SELECT account_id::text, open_request FROM crm_accounts_for_voice_line_check()`;
  await enqueueTenantJobs(VOICE_LINE_CHECK_JOB, {}, accounts.map(({ account_id, open_request }) => ({ tenantId: account_id,
    dedupeKey: `voice-line-check:${account_id}:${open_request ? `h${slot}` : `d${Math.floor(now / DAY_MS)}`}` })), MAX_ATTEMPTS);
  lastSlot = slot;
  return accounts.length;
}

/** Test hook: forget what was queued last. */
export function resetVoiceLineCheckScheduleForTests(): void {
  lastSlot = -1;
}

interface Linked { subaccount_id: string | null; compliance_id: string | null; kyc_status: string }
interface CheckedLine { id: string; phone_number: string; sip_trunk_id: string | null; deleted_at: Date | null; number_in_use: boolean; used_elsewhere: boolean }

const linkedIds = async (tx: TenantTransaction, accountId: string): Promise<Linked | undefined> => (await tx.$queryRaw<Linked[]>`
  SELECT subaccount_id, compliance_id, kyc_status FROM voice_provider_accounts WHERE account_id = ${accountId}::uuid`)[0];

/**
 * The lines the phone company may still have. In any order, so that a run without enough time does not always leave out the same ones.
 * used_elsewhere: a live line of another workspace has the number now. It never says which one.
 */
const linesToCheck = (tx: TenantTransaction, accountId: string) => tx.$queryRaw<CheckedLine[]>`
  SELECT l.id::text, l.phone_number, l.sip_trunk_id, l.deleted_at, EXISTS (SELECT 1 FROM voice_lines n
      WHERE n.account_id = l.account_id AND n.phone_number = l.phone_number AND n.deleted_at IS NULL) AS number_in_use,
    EXISTS (SELECT 1 FROM crm_voice_line_for_provider(l.phone_number, now()) o WHERE o.account_id <> l.account_id) AS used_elsewhere
  FROM voice_lines l WHERE l.account_id = ${accountId}::uuid AND (l.deleted_at IS NULL OR l.provider_released_at IS NULL)
  ORDER BY random()`;

/** What staff read in an item: where the number is, and what to do. Fixed English words, as the rest of an item's detail. */
const TO_DO = {
  expected: 'Still rented. Give the number back in the Plivo console.',
  elsewhere: 'Do NOT give this number back before you know who uses it: it is not in the sub-account linked to this workspace, or another workspace uses it.',
  not_found: 'Plivo does not show this number. Check in the Plivo console that it is really not rented any more, then resolve the item with the reason not_found. Until then it counts as ours.',
  unreadable: 'We could not read the answer of Plivo. Check in the Plivo console whether the number is still rented, and by whom.',
  subaccount: 'The workspace was erased. First check on the Lines page that no other workspace is linked to this Plivo sub-account. Then look in it for a number that is still rented, also one that was never added here, and give it back. Then delete the application and the sub-account: they hold data of the customer.',
  not_read: 'Plivo was not read. Check in the Plivo console whether the number is still rented, and by whom.',
  in_use_here: 'Do NOT give this number back: it is in use again as a new line of this workspace. Resolve this item.',
  given_back: 'Already given back. Nothing to do: resolve this item.',
  closing: 'The workspace is being deleted, but this can still be cancelled. Ask the customer first. Then give the number back; a line that is still in use needs pause and remove before that.',
  release_asked: 'The owner of the workspace wants to give this number back. Confirm it with the owner first. Then pause and remove the line, and give the number back in the Plivo console. The monthly price goes on until the line is removed.',
  request_cancelled: 'The customer took this request for a number back after it was approved. Look in the Plivo console, in the sub-account of this workspace, whether a number was rented for it that no line uses, and give that one back. Then resolve this item.',
  deletion_cancelled: 'The deletion of the workspace this item was opened for was cancelled. Do NOT give the number back because of this item: resolve it.',
};

/**
 * The staff item for a number that may have to be given back at the phone company. `key` begins with the reason and makes the item unique: an
 * early one must not swallow the last. While the item is open, a later answer replaces the place in it, but an unreadable one never replaces a
 * place that is known. An ended item stays as it is. `seenBefore`: other places staff should look in too, sub-account ids or 'main_account'.
 */
export async function openLineLeft(tx: TenantTransaction, accountId: string, line: Pick<CheckedLine, 'id' | 'phone_number' | 'sip_trunk_id' | 'used_elsewhere'>,
  subaccountId: string | null, key: 'removed' | 'removed:at_once' | 'removed:unreadable' | 'purged' | `closing:${string}` | `not_found${string}` | `release_asked:${string}`, answer?: Answer,
  seenBefore: string[] = []): Promise<boolean> {
  const held = typeof answer === 'object' ? answer.subaccountId : null;
  const place = !answer ? 'not_read' : answer === 'unreadable' ? answer : answer === 'not_ours' ? 'not_found'
    : held === subaccountId ? 'expected' : held === null ? 'main_account' : 'other_subaccount';
  const toDo = place === 'other_subaccount' || place === 'main_account' || (line.used_elsewhere && place !== 'not_found') ? 'elsewhere' : place;
  // While the deletion can still be cancelled, nobody gives a number back without asking. A warning stays the only thing an item says.
  const askFirst = key.startsWith('closing:') && toDo !== 'elsewhere' && toDo !== 'not_found';
  const text = key.startsWith('release_asked:') ? TO_DO.release_asked : !askFirst ? TO_DO[toDo] : toDo === 'expected' ? TO_DO.closing : `${TO_DO[toDo]} ${TO_DO.closing}`;
  // The workspace id is in the detail too: account_id of the item is cleared with the workspace.
  const sourceRef = `${line.id}:${key}`, detail = { reason: key.split(':')[0], to_do: text, place, found_subaccount_id: held,
    used_by_another_workspace: line.used_elsewhere, workspace_id: accountId, line_id: line.id, subaccount_id: subaccountId, trunk_id: line.sip_trunk_id,
    last4: line.phone_number.slice(-4), ...(seenBefore.length ? { seen_before: seenBefore } : {}) };
  if (await openReconciliationItem(tx, { accountId, kind: 'line_left', sourceRef, detail })) return true;
  if (answer) await tx.$executeRaw`UPDATE billing_reconciliation_items SET detail = detail || ${JSON.stringify(detail)}::jsonb
    WHERE account_id = ${accountId}::uuid AND kind = 'line_left' AND source_ref = ${sourceRef} AND status = 'open'
      AND detail->>'ended_at' IS NULL AND (${answer !== 'unreadable'}::boolean OR detail->>'place' IN ('not_read', 'unreadable'))
      AND NOT detail @> ${JSON.stringify(detail)}::jsonb`;
  return false;
}

/**
 * A workspace is being erased (privacy/workspace-purge.ts, which holds its row): one item for each number that may still be rented, whatever the
 * switch says, and one for the linked sub-account, because its ids go with the workspace. In the transaction of the erasure, so they are there
 * exactly when it is gone. Plivo is not asked: an erasure never waits for it. The open items about its lines from before are over: these say it all,
 * and two about one number could contradict each other. Only a request taken back whose sub-account is not linked any more keeps its item: nothing
 * else would name the place.
 */
export async function recordLinesLeft(tx: TenantTransaction, accountId: string): Promise<void> {
  // Where the older items say each number was, newest first, also those that staff have closed: they are hidden from now on, and the link may have been
  // undone since. An ended one says nothing any more.
  const places = await tx.$queryRaw<{ phone_number: string; place: string }[]>`SELECT l.phone_number, seen.place FROM billing_reconciliation_items i
    CROSS JOIN LATERAL (SELECT CASE WHEN i.kind = 'line_provider_mismatch' THEN NULLIF(i.detail->>'found', 'not_ours')
      WHEN i.detail->>'place' = 'main_account' THEN 'main_account' ELSE COALESCE(i.detail->>'found_subaccount_id', i.detail->>'subaccount_id') END AS place) seen
    JOIN voice_lines l ON l.account_id = i.account_id AND l.id::text = i.detail->>'line_id' AND l.provider_released_at IS NULL
    WHERE i.account_id = ${accountId}::uuid AND i.kind IN ('line_left', 'line_provider_mismatch') AND i.detail->>'ended_at' IS NULL AND seen.place IS NOT NULL
    GROUP BY 1, 2 ORDER BY max(i.opened_at) DESC, 2`;
  const linked = await linkedIds(tx, accountId), subaccountId = linked?.subaccount_id ?? null;
  await tx.$executeRaw`UPDATE billing_reconciliation_items SET status = 'resolved', resolved_at = now(), resolved_by_email = 'system',
      resolution_note = 'The workspace was erased. An item with the reason purged replaces this one for each number that may still be rented.'
    WHERE account_id = ${accountId}::uuid AND status = 'open' AND kind IN ('line_left', 'line_rent_unpaid', 'line_provider_mismatch')
      AND NOT (detail @> '{"reason":"request_cancelled"}' AND (${subaccountId}::text IS NULL OR detail->>'subaccount_id' IS DISTINCT FROM ${subaccountId}::text))`;
  // One number can have several rows, removed and added again. The live one speaks for it, else the one removed last.
  const removedAt = (line: CheckedLine) => line.deleted_at?.getTime() ?? Infinity;
  const newestFirst = (await linesToCheck(tx, accountId)).sort((x, y) => removedAt(y) - removedAt(x) || 0);
  const numbers = new Set<string>();
  for (const line of newestFirst) {
    if (numbers.has(line.phone_number)) continue;
    numbers.add(line.phone_number);
    await openLineLeft(tx, accountId, line, subaccountId, 'purged', undefined,
      places.filter((seen) => seen.phone_number === line.phone_number && seen.place !== subaccountId).map((seen) => seen.place));
  }
  if (subaccountId) await openReconciliationItem(tx, { accountId, kind: 'line_left', sourceRef: `${accountId}:purged`, detail: { reason: 'purged',
    to_do: TO_DO.subaccount, workspace_id: accountId, subaccount_id: subaccountId, compliance_id: linked?.compliance_id ?? null } });
}

/** Changes what the open items of a line tell staff, where no new answer does it: `which` picks them. */
const tellOpen = (tx: TenantTransaction, accountId: string, lineId: string, which: Prisma.Sql, detail: Record<string, unknown>) => tx.$executeRaw`
  UPDATE billing_reconciliation_items SET detail = detail || ${JSON.stringify(detail)}::jsonb
  WHERE account_id = ${accountId}::uuid AND kind = 'line_left' AND detail->>'line_id' = ${lineId} AND status = 'open' AND ${which}
    AND NOT detail @> ${JSON.stringify(detail)}::jsonb`;
const at = (place: keyof typeof TO_DO) => ({ place, to_do: TO_DO[place] });

/** Two runs of one workspace, and a number being added, wait for each other, also without a row in voice_provider_accounts. After the accounts row. */
export const lockLineCheck = (tx: TenantTransaction, accountId: string) => tx.$executeRaw`
  SELECT pg_advisory_xact_lock(hashtextextended(${`voice-line-check:${accountId}`}, 0))`;

/** A number was added (lines.ts): what is open about its earlier removal must not make staff give it back. At once, not at the next check. */
export async function numberInUseAgain(tx: TenantTransaction, accountId: string, phone: string): Promise<void> {
  const removed = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM voice_lines
    WHERE account_id = ${accountId}::uuid AND phone_number = ${phone} AND deleted_at IS NOT NULL AND provider_released_at IS NULL`;
  for (const { id } of removed) await tellOpen(tx, accountId, id, Prisma.sql`detail->>'reason' = 'removed'`, at('in_use_here'));
}

/** The phone company does not show a removed number. True when staff have confirmed it; else they are asked to, once. */
async function confirmedGone(tx: TenantTransaction, accountId: string, line: CheckedLine, subaccountId: string | null, now: Date): Promise<boolean> {
  const [known] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM billing_reconciliation_items
    WHERE account_id = ${accountId}::uuid AND kind = 'line_left' AND detail->>'line_id' = ${line.id} AND detail->>'reason' = 'not_found'
      AND detail->>'ended_at' IS NULL`;
  if (known) return known.status === 'resolved';
  // The plain key is taken when the number was gone before and came back: that confirmation no longer counts.
  if (!(await openLineLeft(tx, accountId, line, subaccountId, 'not_found', 'not_ours')))
    await openLineLeft(tx, accountId, line, subaccountId, `not_found:${now.toISOString()}`, 'not_ours');
  return false;
}

/** The phone company shows a removed number (again): what staff confirmed about its absence is over. */
const notGone = (tx: TenantTransaction, accountId: string, lineId: string, now: Date) => tx.$executeRaw`UPDATE billing_reconciliation_items
  SET detail = detail || jsonb_build_object('ended_at', ${now.toISOString()}::text, 'to_do', 'Plivo shows this number again. Resolving this item changes nothing.')
  WHERE account_id = ${accountId}::uuid AND kind = 'line_left' AND detail->>'line_id' = ${lineId} AND detail->>'reason' = 'not_found'
    AND detail->>'ended_at' IS NULL`;

/**
 * One item per change. `found`: where the number is instead, null when it is where it should be. An item stays the current one until the
 * number is found elsewhere or is right again (ended_at in its detail), whether staff have resolved it or not.
 */
async function noteNumberPlace(tx: TenantTransaction, accountId: string, lineId: string, found: string | null, now: Date): Promise<void> {
  await tx.$executeRaw`UPDATE billing_reconciliation_items SET detail = detail || jsonb_build_object('ended_at', ${now.toISOString()}::text)
    WHERE account_id = ${accountId}::uuid AND kind = 'line_provider_mismatch' AND detail->>'line_id' = ${lineId}
      AND detail->>'ended_at' IS NULL AND detail->>'found' IS DISTINCT FROM ${found}::text`;
  if (found === null) return;
  const [known] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM billing_reconciliation_items
    WHERE account_id = ${accountId}::uuid AND kind = 'line_provider_mismatch' AND detail->>'line_id' = ${lineId} AND detail->>'ended_at' IS NULL`;
  if (!known) await openReconciliationItem(tx, { accountId, kind: 'line_provider_mismatch', sourceRef: `${lineId}:number:${now.toISOString()}`,
    detail: { reason: 'number', workspace_id: accountId, line_id: lineId, found } });
}

// The time of a wish names it, so a wish that was taken back and made again is a new one.
const askedAt = Prisma.sql`to_char(l.release_requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** The owner keeps a number after all, or its line is removed and has an item of its own: what the wish asked of staff is over. */
export const endReleaseItems = (tx: TenantTransaction, accountId: string) => tx.$executeRaw`UPDATE billing_reconciliation_items i
  SET status = 'resolved', resolved_at = now(), resolved_by_email = 'system',
    resolution_note = 'Over: the owner keeps the number, or its line was removed and another item says what to do.'
  WHERE i.account_id = ${accountId}::uuid AND i.kind = 'line_left' AND i.status = 'open' AND i.detail->>'reason' = 'release_asked'
    AND NOT EXISTS (SELECT 1 FROM voice_lines l WHERE l.account_id = i.account_id AND l.deleted_at IS NULL
      AND i.source_ref = l.id::text || ':release_asked:' || ${askedAt})`;

/** Staff learn what a customer wants: a number given back, or a request taken back when a number may be rented already. One item each. */
const noteWishes = (accountId: string) => withTenant({ accountId, role: 'owner' }, async (tx) => {
  const [account] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE`;
  if (!account) return;
  await lockLineCheck(tx, accountId);
  const subaccountId = (await linkedIds(tx, accountId))?.subaccount_id ?? null;
  // Locked, so a line that is removed at this moment does not get an item after its removal ended them.
  const wishes = await tx.$queryRaw<{ id: string; phone_number: string; sip_trunk_id: string | null; asked_at: string }[]>`
    SELECT l.id::text, l.phone_number, l.sip_trunk_id, ${askedAt} AS asked_at FROM voice_lines l
    WHERE l.account_id = ${accountId}::uuid AND l.deleted_at IS NULL AND l.release_requested_at IS NOT NULL FOR SHARE`;
  await endReleaseItems(tx, accountId);
  for (const { asked_at, ...line } of wishes) await openLineLeft(tx, accountId, { ...line, used_elsewhere: false }, subaccountId, `release_asked:${asked_at}`);
  const taken = await tx.$queryRaw<{ id: string }[]>`SELECT r.id::text FROM voice_line_requests r WHERE r.account_id = ${accountId}::uuid AND r.status = 'cancelled'
    AND EXISTS (SELECT 1 FROM audit_logs g WHERE g.account_id = r.account_id AND g.action = 'voice.line.request_cancelled' AND g.resource_id = r.id::text
      AND g.metadata->>'status_before' = 'approved')`;
  for (const { id } of taken) await openReconciliationItem(tx, { accountId, kind: 'line_left', sourceRef: `${id}:request_cancelled`,
    detail: { reason: 'request_cancelled', to_do: TO_DO.request_cancelled, workspace_id: accountId, request_id: id, subaccount_id: subaccountId } });
}, getWorkerPrisma());

/** The job of one workspace. The provider is a parameter for the tests only. */
export async function runVoiceLineCheck(accountId: string, assertLease: () => void = () => {}, provider: NumberProvider | null = plivoNumbers(),
  now: Date = new Date()): Promise<void> {
  await noteWishes(accountId);
  if (!voiceLinesEnabled() || !provider) return;
  const scope = { accountId, role: 'owner' as const }, db = getWorkerPrisma();
  const { asked, toAsk } = await withTenant(scope, async (tx) => {
    const linked = await linkedIds(tx, accountId);
    // Our own line has no sub-account it should be in: nothing to compare while it is in use.
    return { asked: linked, toAsk: (await linesToCheck(tx, accountId)).filter((line) => line.deleted_at || linked?.subaccount_id) };
  }, db);

  const startedMs = Date.now();
  let error: ProviderCheckError | null = null;
  const kyc = asked?.subaccount_id && asked.compliance_id ? await provider.kyc(asked.subaccount_id, asked.compliance_id) : null;
  if (kyc && typeof kyc === 'object' && 'error' in kyc) error = kyc.error;
  const answers = new Map<string, Answer>();
  for (const line of toAsk) {
    // One odd reply says nothing about the next number; any other error would only repeat itself.
    if ((error && error !== 'bad_reply') || Date.now() - startedMs >= RUN_BUDGET_MS) break;
    assertLease();
    const place = await provider.number(line.phone_number);
    if (typeof place === 'object' && 'error' in place) error = place.error;
    if (place === 'not_ours' || 'subaccountId' in place) answers.set(line.id, place);
    else if (place.error === 'bad_reply') answers.set(line.id, 'unreadable');
  }
  if (error) console.warn(`[voice lines] ${error}`);
  assertLease();

  await withTenant(scope, async (tx) => {
    // The workspace first, as a purge and the staff functions do.
    const [account] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE`;
    if (!account) return;
    await lockLineCheck(tx, accountId);
    await tx.$queryRaw`SELECT 1 FROM voice_provider_accounts WHERE account_id = ${accountId}::uuid FOR UPDATE`;
    const linked = await linkedIds(tx, accountId);
    const [closing] = await tx.$queryRaw<{ since: Date }[]>`SELECT deletion_requested_at AS since FROM account_lifecycle
      WHERE account_id = ${accountId}::uuid AND status = 'closing'`;

    if (asked?.subaccount_id && linked?.subaccount_id === asked.subaccount_id && linked.compliance_id === asked.compliance_id) {
      // An application the phone company does not know is not accepted, whatever it was before.
      const status = kyc === 'not_found' ? 'unknown' : kyc && 'status' in kyc ? kyc.status : null;
      await tx.$executeRaw`UPDATE voice_provider_accounts SET kyc_status = COALESCE(${status}::text, kyc_status),
          checked_at = CASE WHEN ${status}::text IS NULL THEN checked_at ELSE ${now}::timestamptz END, last_error = ${kyc === 'not_found' ? kyc : error}::text
        WHERE account_id = ${accountId}::uuid AND subaccount_id = ${asked.subaccount_id} AND compliance_id IS NOT DISTINCT FROM ${asked.compliance_id}::text`;
      // Only from 'checking': the table's trigger refuses every other step, and staff put a request back there themselves.
      const next = status === 'accepted' ? (closing ? null : 'approved') : status === 'rejected' ? 'needs_customer' : null;
      if (next) await tx.$executeRaw`UPDATE voice_line_requests SET status = ${next} WHERE account_id = ${accountId}::uuid AND status = 'checking'`;
      // The state is stored with the item, so the next run does not see this change again.
      if (status && status !== 'accepted' && linked.kyc_status === 'accepted')
        await openReconciliationItem(tx, { accountId, kind: 'line_provider_mismatch', sourceRef: `${accountId}:kyc:${now.toISOString()}`,
          detail: { reason: 'kyc', workspace_id: accountId, kyc_status: status } });
    }

    // Staff linked another sub-account meanwhile: nothing that was asked for the old one counts. The next run asks again.
    if ((linked?.subaccount_id ?? null) !== (asked?.subaccount_id ?? null)) answers.clear();
    const subaccountId = linked?.subaccount_id ?? null;
    for (const line of await linesToCheck(tx, accountId)) {
      const answer = answers.get(line.id);
      if (line.deleted_at && answer === 'not_ours' && await confirmedGone(tx, accountId, line, subaccountId, now)) {
        const changed = await tx.$executeRaw`UPDATE voice_lines SET provider_released_at = ${now}::timestamptz
          WHERE account_id = ${accountId}::uuid AND id = ${line.id}::uuid AND deleted_at IS NOT NULL AND provider_released_at IS NULL`;
        if (changed === 1) await tx.$executeRaw`INSERT INTO audit_logs(account_id, action, resource_id, metadata)
          VALUES(${accountId}::uuid, 'voice.line.provider_released', ${line.id}, '{"via":"line_check"}'::jsonb)`;
        // The line is not looked at any more, so this is the last word on its items.
        await tellOpen(tx, accountId, line.id, Prisma.sql`true`, at('given_back'));
        continue;
      }
      // The workspace is being deleted: every number not given back yet, whatever the phone company answered. A deletion that was cancelled
      // and asked for again is a new one.
      const closingKey = closing ? `closing:${closing.since.toISOString()}` as const : null;
      if (closingKey) await openLineLeft(tx, accountId, line, subaccountId, closingKey, answer);
      await tellOpen(tx, accountId, line.id, Prisma.sql`detail->>'reason' = 'closing' AND source_ref <> ${`${line.id}:${closingKey}`}`, at('deletion_cancelled'));
      const removed = Prisma.sql`detail->>'reason' = 'removed'`;
      if (line.number_in_use) await tellOpen(tx, accountId, line.id, removed, at('in_use_here'));
      else if (answer === 'not_ours') await tellOpen(tx, accountId, line.id, removed, at('not_found'));
      else if (typeof answer !== 'object') {
        // No clear answer, but our own rows say enough to correct an old text: not in use here any more, or in use by someone else.
        await tellOpen(tx, accountId, line.id, Prisma.sql`${removed} AND detail->>'place' = 'in_use_here'`, at('not_read'));
        if (line.used_elsewhere) await tellOpen(tx, accountId, line.id, Prisma.sql`detail->>'reason' IN ('removed', 'closing') AND detail->>'place' <> 'deletion_cancelled'`,
          { to_do: TO_DO.elsewhere, used_by_another_workspace: true });
      }
      if (!answer || (answer === 'not_ours' && line.deleted_at)) continue;
      if (line.deleted_at) {
        if (answer !== 'unreadable') await notGone(tx, accountId, line.id, now);
        // In use here again as a new line: rented on purpose. An unreadable answer has a key of its own, so that a clear one later still counts.
        // The item of the removal itself is told the answer while it is open, and no second one is needed.
        if (line.number_in_use) continue;
        const [atOnce] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM billing_reconciliation_items WHERE account_id = ${accountId}::uuid AND kind = 'line_left'
          AND source_ref = ${`${line.id}:removed:at_once`} AND status = 'open'`;
        if (atOnce) await openLineLeft(tx, accountId, line, subaccountId, 'removed:at_once', answer);
        else if (now.getTime() - line.deleted_at.getTime() >= LEFT_AFTER_MS)
          await openLineLeft(tx, accountId, line, subaccountId, answer === 'unreadable' ? 'removed:unreadable' : 'removed', answer);
      } else if (subaccountId && answer !== 'unreadable') {
        const found = answer === 'not_ours' ? answer : answer.subaccountId ?? 'main_account';
        await noteNumberPlace(tx, accountId, line.id, found === subaccountId ? null : found, now);
      }
    }
  }, db);
}
