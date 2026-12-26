/**
 * The monthly price of a phone number, taken from the calling balance (ca3-b): the voice.rent job, the first month when a line is activated
 * (lines.ts), and whether a line is stopped because it was not paid. Server only, worker only.
 *
 * voice_lines.rent_paid_to is the first day that is not paid, India time; null: the line pays no rent. On that day a month is taken, once per line
 * and first day, and only from free money: never from what is held for running calls. The database refuses anything else too (voice_rent_entry_check).
 * With too little money nothing changes: the line works on for RENT_GRACE_DAYS, then its calls are refused with rent_due until it is paid. We never
 * give a number back by ourselves. While no rent is asked, rent_paid_to only moves along, so that time is never charged later. The exception: a month that
 * was due when the deletion of the workspace was asked for stays due, and is asked for again when the deletion is cancelled.
 *
 * Paid after the days of grace, the month begins RENT_GRACE_DAYS before today: as many days as the line worked unpaid. The rest is no debt.
 *
 * A month costs what was the price when it began, however late the run is. So a first price set during a day counts from the next day on.
 *
 * LOCKS: accounts, the line, then the wallet. One transaction per line: after the wallet no other line may be locked.
 */
import { istDay, openReconciliationItem } from '@/lib/billing/reconciliation';
import { suspensionReason } from '@/lib/billing/suspension';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { voiceLinesEnabled, voiceWalletEnabled } from '@/lib/voice/flag';
import { walletMoney } from './hold';
import { notifyRent, notifyWallet } from './notices';
import { numberMonthPrice } from './price';

export const VOICE_RENT_JOB = 'voice.rent';
/** The next hour's turn takes over from a run that failed. */
const RENT_JOB_ATTEMPTS = 2;
const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
/** The due day and the six after it. From the next day on calls are refused. */
export const RENT_GRACE_DAYS = 7;
/** crm_accounts_for_voice_rent() looks as far ahead. */
const NOTICE_DAYS = 3;
const STAFF_AFTER_DAYS = 30;

/** 0 on the day the rent is due, below 0 before it. */
const daysUnpaid = (paidTo: string, now: Date): number => (Date.parse(istDay(now)) - Date.parse(paidTo)) / DAY_MS;
export const rentGraceOver = (paidTo: string, now: Date = new Date()): boolean => daysUnpaid(paidTo, now) >= RENT_GRACE_DAYS;
/** The first day of the month that is charged when it is paid now. Never before the first day not paid, so it never overlaps a paid month. */
const monthStart = (paidTo: string, now: Date): string => {
  const earliest = istDay(new Date(now.getTime() - RENT_GRACE_DAYS * DAY_MS));
  return paidTo > earliest ? paidTo : earliest;
};

const midnight = (day: string) => new Date(`${day}T00:00:00+05:30`);

/** Paise for a month of one number of this workspace that begins at `at` (a day: at its midnight in India), or null when none is asked. */
async function rentPrice(tx: TenantTransaction, accountId: string, at: Date | string): Promise<number | null> {
  const price = await numberMonthPrice(tx, typeof at === 'string' ? midnight(at) : at);
  if (price === null) return null;
  const stopped = await suspensionReason(tx, accountId);
  return stopped === 'closing' || stopped === 'demo' ? null : price;
}

/**
 * No rent was asked for this month, which begins at `start`, only because the workspace is being deleted, and it was due already on the day that was
 * asked for. The state is read again here: a deletion that was cancelled meanwhile leaves the month to the next run.
 */
async function dueBeforeDeletion(tx: TenantTransaction, accountId: string, paidTo: string, start: string): Promise<boolean> {
  if ((await numberMonthPrice(tx, midnight(start))) === null || (await suspensionReason(tx, accountId)) === 'demo') return false;
  const [closing] = await tx.$queryRaw<{ since: Date }[]>`SELECT deletion_requested_at AS since FROM account_lifecycle
    WHERE account_id = ${accountId}::uuid AND status = 'closing'`;
  return !closing || paidTo <= istDay(closing.since);
}

/** For a call that arrives, and before one is forwarded. Only reads, and locks nothing. */
export async function rentRefusal(tx: TenantTransaction, accountId: string, lineId: string): Promise<'rent_due' | null> {
  const [line] = await tx.$queryRaw<{ paid_to: string | null }[]>`SELECT rent_paid_to::text AS paid_to FROM voice_lines
    WHERE account_id = ${accountId}::uuid AND id = ${lineId}::uuid`;
  const now = new Date();
  return line?.paid_to && rentGraceOver(line.paid_to, now) && (await rentPrice(tx, accountId, monthStart(line.paid_to, now))) !== null ? 'rent_due' : null;
}

/**
 * Takes the month that is due, or the first one (`paidTo` null). The caller holds the workspace's row and the line's. 'none': no rent is asked, or
 * it is not due yet. 'unpaid': too little free money, and nothing was written.
 */
export async function takeRent(tx: TenantTransaction, accountId: string, lineId: string, paidTo: string | null, now: Date = new Date()): Promise<'none' | 'paid' | 'unpaid'> {
  const today = istDay(now);
  if (paidTo !== null && paidTo > today) return 'none';
  const moveTo = (day: string) => tx.$executeRaw`UPDATE voice_lines SET rent_paid_to = ${day}::date
    WHERE account_id = ${accountId}::uuid AND id = ${lineId}::uuid AND rent_paid_to IS DISTINCT FROM ${day}::date`;
  const start = paidTo === null ? today : monthStart(paidTo, now);
  // A month ends on the same day of the next one, or on its last day; after such a short one the day of the month before it counts again
  // (31 January, 28 February, 31 March).
  const [{ next }] = await tx.$queryRaw<{ next: string }[]>`SELECT COALESCE(
      (SELECT l.period_start + interval '2 months' FROM voice_wallet_ledger l WHERE l.account_id = ${accountId}::uuid AND l.kind = 'rent'
        AND l.line_id = ${lineId}::uuid AND l.period_start + interval '1 month' = ${start}::date LIMIT 1), ${start}::date + interval '1 month')::date::text AS next`;
  // The first month begins now, every other one at midnight.
  const price = await rentPrice(tx, accountId, paidTo === null ? now : start);
  if (price === null) {
    if (paidTo === null || !(await dueBeforeDeletion(tx, accountId, paidTo, start))) await moveTo(today);
    return 'none';
  }
  if ((await walletMoney(tx, accountId, true)).free < price) return 'unpaid';
  await tx.$executeRaw`INSERT INTO voice_wallet_ledger(account_id, kind, amount_paise, entry_key, line_id, period_start)
    VALUES(${accountId}::uuid, 'rent', ${-price}::bigint, 'rent:' || ${lineId}::uuid::text || ':' || ${start}::text, ${lineId}::uuid, ${start}::date)
    ON CONFLICT (account_id, entry_key) DO NOTHING`;
  await moveTo(next);
  return 'paid';
}

// ------------------------------------------------------------------------------------------------------------------ the job

// The last slot queued by this process. Several workers meet at the dedupe key.
let lastSlot = -1;

/** Once an hour, one job per workspace with a line that is due now or soon, whether the switches are on or off. Returns how many there are. */
export async function scheduleVoiceRent(now: number = Date.now()): Promise<number> {
  const slot = Math.floor(now / HOUR_MS);
  if (slot === lastSlot) return 0;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text FROM crm_accounts_for_voice_rent()`;
  await enqueueTenantJobs(VOICE_RENT_JOB, {},
    accounts.map(({ account_id }) => ({ tenantId: account_id, dedupeKey: `voice-rent:${account_id}:${slot}` })), RENT_JOB_ATTEMPTS);
  lastSlot = slot;
  return accounts.length;
}

/** Test hook: forget what was queued last. */
export function resetVoiceRentScheduleForTests(): void {
  lastSlot = -1;
}

/** Money came in: a line that waits for its rent is paid at once, not at the next turn. `key` names that money. */
export async function queueRentTx(tx: TenantTransaction, accountId: string, key: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
    SELECT ${VOICE_RENT_JOB}, ${accountId}::uuid, '{}'::jsonb, ${`voice-rent:${key}`}, ${RENT_JOB_ATTEMPTS}::int
    WHERE EXISTS (SELECT 1 FROM voice_lines l WHERE l.account_id = ${accountId}::uuid AND l.deleted_at IS NULL AND l.rent_paid_to <= ${istDay(new Date())}::date)
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/**
 * Whether a notice before the last one asks for money. Not while only running calls hold it: most of that comes back. And not while the workspace is
 * stopped, because it cannot add any; the notice then comes afterwards.
 */
async function moneyMissing(tx: TenantTransaction, accountId: string, paidTo: string): Promise<boolean> {
  const price = await rentPrice(tx, accountId, paidTo);
  return price !== null && (await suspensionReason(tx, accountId)) === null && (await walletMoney(tx, accountId)).balance < price;
}

/** The same, in a transaction of its own. Nothing while a switch is off: no rent is asked then. */
export async function queueRent(accountId: string, key: string): Promise<void> {
  if (voiceLinesEnabled() && voiceWalletEnabled()) await worker(accountId, (tx) => queueRentTx(tx, accountId, key));
}

/** One line: takes what is due, and tells owners, admins and later our staff when it cannot. True when a month was paid. */
const rentOfLine = (accountId: string, lineId: string, now: Date): Promise<boolean> => worker(accountId, async (tx) => {
  // As a purge does: the workspace first.
  const [account] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE`;
  const [line] = account ? await tx.$queryRaw<{ paid_to: string; last4: string }[]>`SELECT rent_paid_to::text AS paid_to, right(phone_number, 4) AS last4
    FROM voice_lines WHERE account_id = ${accountId}::uuid AND id = ${lineId}::uuid AND deleted_at IS NULL AND rent_paid_to IS NOT NULL FOR NO KEY UPDATE` : [];
  if (!line) return false;
  const days = daysUnpaid(line.paid_to, now), of = { lineId, last4: line.last4, paidTo: line.paid_to };
  if (days < 0) {
    if (days >= -NOTICE_DAYS && (await moneyMissing(tx, accountId, line.paid_to))) await notifyRent(tx, accountId, 'soon', of, line.paid_to);
    return false;
  }
  const result = await takeRent(tx, accountId, lineId, line.paid_to, now);
  if (result !== 'unpaid') return result === 'paid';
  const stopsOn = new Date(Date.parse(line.paid_to) + RENT_GRACE_DAYS * DAY_MS).toISOString().slice(0, 10);
  if (days >= RENT_GRACE_DAYS - 1) await notifyRent(tx, accountId, 'last', of, stopsOn);
  else if (await moneyMissing(tx, accountId, line.paid_to)) await notifyRent(tx, accountId, 'due', of, stopsOn);
  if (days >= STAFF_AFTER_DAYS) await openReconciliationItem(tx, { accountId, kind: 'line_rent_unpaid', sourceRef: `${lineId}:${line.paid_to}`, detail: {
    line_id: lineId, last4: line.last4, unpaid_since: line.paid_to,
    to_do: 'Its calls are refused. Look whether it was paid since, ask the customer, and decide whether to give the number back.' } });
  return false;
});

/** The voice.rent job of one workspace. A line that fails does not keep the others from being paid. */
export async function runVoiceRent(accountId: string, assertLease: () => void = () => {}, now: Date = new Date()): Promise<void> {
  const lines = await worker(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM voice_lines
    WHERE account_id = ${accountId}::uuid AND deleted_at IS NULL AND rent_paid_to <= ${istDay(now)}::date + ${NOTICE_DAYS}::int ORDER BY rent_paid_to, id`);
  let paid = false;
  const failed: unknown[] = [];
  for (const { id } of lines) {
    assertLease();
    try {
      paid = (await rentOfLine(accountId, id, now)) || paid;
    } catch (error) {
      failed.push(error);
    }
  }
  // Less money is left: the balance may be low now.
  if (paid) await notifyWallet(accountId);
  if (failed.length) throw failed[0];
}
