/**
 * The voice.line_check job (ca3-b, design 9.1 step 3, 9.5 and 9.6): what the phone company says about one workspace's application and
 * numbers. Every hour while a request is open, else once a day. Server only, worker only.
 *
 * - The application's state is kept. Accepted: a request in 'checking' becomes 'approved'. Rejected: it becomes 'needs_customer', and staff
 *   choose the reason.
 * - A removed number the phone company no longer has gets provider_released_at. Only its clear "not there" counts, never an error.
 * - Staff items: line_left (`<line>:removed` 3 days after the removal, `<line>:closing` while the workspace is being deleted) and
 *   line_provider_mismatch, once per change. Calls go on in every case.
 *
 * The phone company is asked outside any transaction, so staff can link other ids meanwhile: an answer is kept only while the ids are
 * still the ones that were asked. With VOICE_LINES_ENABLED off, or without credentials, nothing is asked and nothing changes. An error
 * of the phone company is stored as one word, not thrown: the next slot is the retry. Logged: that word.
 */
import { openReconciliationItem } from '@/lib/billing/reconciliation';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { voiceLinesEnabled } from './flag';
import type { ProviderCheckError } from './provider-check';
import { plivoNumbers } from './telephony/plivo';
import type { NumberProvider } from './telephony/provider';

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
interface CheckedLine { id: string; phone_number: string; sip_trunk_id: string | null; deleted_at: Date | null; number_in_use: boolean }

const linkedIds = async (tx: TenantTransaction, accountId: string): Promise<Linked | undefined> => (await tx.$queryRaw<Linked[]>`
  SELECT subaccount_id, compliance_id, kyc_status FROM voice_provider_accounts WHERE account_id = ${accountId}::uuid`)[0];

/** The lines the phone company may still have. In any order, so that a run without enough time does not always leave out the same ones. */
const linesToCheck = (tx: TenantTransaction, accountId: string) => tx.$queryRaw<CheckedLine[]>`
  SELECT l.id::text, l.phone_number, l.sip_trunk_id, l.deleted_at, EXISTS (SELECT 1 FROM voice_lines n
      WHERE n.account_id = l.account_id AND n.phone_number = l.phone_number AND n.deleted_at IS NULL) AS number_in_use
  FROM voice_lines l WHERE l.account_id = ${accountId}::uuid AND (l.deleted_at IS NULL OR l.provider_released_at IS NULL)
  ORDER BY random()`;

/** The staff item for a number that must be given back at the phone company. The reason is in its key: an early one must not swallow the last. */
export function openLineLeft(tx: TenantTransaction, accountId: string, line: Pick<CheckedLine, 'id' | 'phone_number' | 'sip_trunk_id'>,
  subaccountId: string | null, reason: 'closing' | 'removed' | 'purged'): Promise<boolean> {
  // The workspace id is in the detail too: account_id of the item is cleared with the workspace.
  return openReconciliationItem(tx, { accountId, kind: 'line_left', sourceRef: `${line.id}:${reason}`, detail: {
    reason, workspace_id: accountId, line_id: line.id, subaccount_id: subaccountId, trunk_id: line.sip_trunk_id, last4: line.phone_number.slice(-4) } });
}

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

/** The job of one workspace. The provider is a parameter for the tests only. */
export async function runVoiceLineCheck(accountId: string, assertLease: () => void = () => {}, provider: NumberProvider | null = plivoNumbers(),
  now: Date = new Date()): Promise<void> {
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
  const places = new Map<string, { subaccountId: string | null } | 'not_ours'>();
  for (const line of toAsk) {
    // One odd reply says nothing about the next number; any other error would only repeat itself.
    if ((error && error !== 'bad_reply') || Date.now() - startedMs >= RUN_BUDGET_MS) break;
    assertLease();
    const place = await provider.number(line.phone_number);
    if (typeof place === 'object' && 'error' in place) error = place.error;
    else places.set(line.id, place);
  }
  if (error) console.warn(`[voice lines] ${error}`);
  assertLease();

  await withTenant(scope, async (tx) => {
    // The workspace first, as a purge and the staff functions do.
    const [account] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE`;
    if (!account) return;
    // Also makes two runs of one workspace wait for each other.
    await tx.$queryRaw`SELECT 1 FROM voice_provider_accounts WHERE account_id = ${accountId}::uuid FOR UPDATE`;
    const linked = await linkedIds(tx, accountId);

    if (asked?.subaccount_id && linked?.subaccount_id === asked.subaccount_id && linked.compliance_id === asked.compliance_id) {
      // An application the phone company does not know is not accepted, whatever it was before.
      const status = kyc === 'not_found' ? 'unknown' : kyc && 'status' in kyc ? kyc.status : null;
      await tx.$executeRaw`UPDATE voice_provider_accounts SET kyc_status = COALESCE(${status}::text, kyc_status),
          checked_at = CASE WHEN ${status}::text IS NULL THEN checked_at ELSE ${now}::timestamptz END, last_error = ${kyc === 'not_found' ? kyc : error}::text
        WHERE account_id = ${accountId}::uuid AND subaccount_id = ${asked.subaccount_id} AND compliance_id IS NOT DISTINCT FROM ${asked.compliance_id}::text`;
      // Only from 'checking': the table's trigger refuses every other step, and staff put a request back there themselves.
      const next = status === 'accepted' ? 'approved' : status === 'rejected' ? 'needs_customer' : null;
      if (next) await tx.$executeRaw`UPDATE voice_line_requests SET status = ${next} WHERE account_id = ${accountId}::uuid AND status = 'checking'`;
      // The state is stored with the item, so the next run does not see this change again.
      if (status && status !== 'accepted' && linked.kyc_status === 'accepted')
        await openReconciliationItem(tx, { accountId, kind: 'line_provider_mismatch', sourceRef: `${accountId}:kyc:${now.toISOString()}`,
          detail: { reason: 'kyc', workspace_id: accountId, kyc_status: status } });
    }

    const [lifecycle] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM account_lifecycle WHERE account_id = ${accountId}::uuid`;
    for (const line of await linesToCheck(tx, accountId)) {
      const place = places.get(line.id);
      if (line.deleted_at && place === 'not_ours') {
        await tx.$executeRaw`UPDATE voice_lines SET provider_released_at = ${now}::timestamptz
          WHERE account_id = ${accountId}::uuid AND id = ${line.id}::uuid AND deleted_at IS NOT NULL AND provider_released_at IS NULL`;
        await tx.$executeRaw`INSERT INTO audit_logs(account_id, action, resource_id, metadata)
          VALUES(${accountId}::uuid, 'voice.line.provider_released', ${line.id}, '{"via":"line_check"}'::jsonb)`;
        continue;
      }
      // The workspace is being deleted: every number not given back yet, whatever the phone company answered.
      if (lifecycle?.status === 'closing') await openLineLeft(tx, accountId, line, linked?.subaccount_id ?? null, 'closing');
      if (!place) continue;
      if (line.deleted_at) {
        // Added again as a new line: rented on purpose.
        if (!line.number_in_use && now.getTime() - line.deleted_at.getTime() >= LEFT_AFTER_MS)
          await openLineLeft(tx, accountId, line, linked?.subaccount_id ?? null, 'removed');
      } else if (linked?.subaccount_id) {
        const found = place === 'not_ours' ? place : place.subaccountId ?? 'main_account';
        await noteNumberPlace(tx, accountId, line.id, found === linked.subaccount_id ? null : found, now);
      }
    }
  }, db);
}
