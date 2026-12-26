/**
 * Takes the money of ended AI phone calls (ca3-a): the voice.wallet job. Server only, worker only.
 *
 * It works through all open holds of a workspace, so a lost job costs nothing, and it runs whether the switches are on or off.
 * crm_voice_call_charge() alone decides what a call costs or why nothing. A call that is not confirmed yet gives back at once what
 * it cannot need any more, and its length is kept in the hold: a call that is deleted or erased after that is still charged.
 *
 * It never locks a call. What it reads there cannot go back: a final status, the confirmation, the lengths.
 * LOCKS: accounts, the wallet, holds and ledger. Safe to repeat and to run twice at once: the wallet row makes the second run wait,
 * a closed hold never changes, and the ledger takes one row per call.
 */
import { istDay, openReconciliationItem } from '@/lib/billing/reconciliation';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { enqueueTenantJobs } from '@/lib/jobs/queue';
import { voiceCheckedTo } from '@/lib/voice/provider-check';
import { VOICE_WALLET_JOB, WALLET_JOB_ATTEMPTS } from './hold';
import { notifyWallet } from './notices';

const SETTLE_INTERVAL_MS = 300_000;
// The last slot queued by this process. Several workers meet at the dedupe key.
let lastSlot = -1;

/** One job per workspace with an open hold, at most once in five minutes. Returns how many workspaces had one. */
export async function scheduleVoiceWallets(now: number = Date.now()): Promise<number> {
  const slot = Math.floor(now / SETTLE_INTERVAL_MS);
  if (slot === lastSlot) return 0;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT account_id::text FROM crm_accounts_with_open_voice_holds()`;
  await enqueueTenantJobs(VOICE_WALLET_JOB, {},
    accounts.map(({ account_id }) => ({ tenantId: account_id, dedupeKey: `voice-wallet-sweep:${account_id}:${slot}` })), WALLET_JOB_ATTEMPTS);
  lastSlot = slot;
  return accounts.length;
}

/** Test hook: forget what was queued last. */
export function resetVoiceWalletScheduleForTests(): void {
  lastSlot = -1;
}

/** The voice.wallet job of one workspace. */
export async function settleWallet(accountId: string): Promise<void> {
  const checkedTo = await voiceCheckedTo();
  const sums = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    // As a purge does: the workspace first, then its wallet.
    const [account] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE`;
    const [wallet] = account ? await tx.$queryRaw<unknown[]>`SELECT 1 FROM voice_wallets WHERE account_id = ${accountId}::uuid FOR UPDATE` : [];
    if (!wallet) return null;
    // A statement of its own, after the lock. 'call_gone': removed before its length was known here. 'no_cost': 0 paise.
    await tx.$executeRaw`WITH judged AS (
        SELECT h.id, h.call_id, h.paise_per_minute,
          CASE WHEN c.id IS NOT NULL THEN r.outcome WHEN h.seconds IS NOT NULL THEN 'charge' ELSE 'call_gone' END AS outcome,
          CASE WHEN c.id IS NULL THEN h.seconds WHEN r.outcome = 'charge' THEN LEAST(r.seconds, h.max_seconds)
            WHEN r.outcome = 'wait' AND c.status = 'completed' AND c.duration_seconds IS NOT NULL THEN LEAST(c.duration_seconds, h.max_seconds) END AS seconds
        FROM voice_wallet_holds h LEFT JOIN voice_calls c ON c.account_id = h.account_id AND c.id = h.call_id
        CROSS JOIN LATERAL crm_voice_call_charge(c.status, c.end_reason, c.ended_at, c.provider_confirmed_at, c.duration_seconds,
          c.provider_duration_seconds, c.max_call_seconds, ${checkedTo}::timestamptz) r
        WHERE h.account_id = ${accountId}::uuid AND h.state = 'open'
      ), priced AS (
        SELECT j.*, j.seconds * j.paise_per_minute / 60 AS paise FROM judged j
      ), taken AS (
        INSERT INTO voice_wallet_ledger(account_id, kind, amount_paise, entry_key, call_id, seconds, paise_per_minute)
        SELECT ${accountId}::uuid, 'call', -p.paise, 'call:' || p.call_id::text, p.call_id, p.seconds, p.paise_per_minute
        FROM priced p WHERE p.outcome = 'charge' AND p.paise > 0 ORDER BY p.call_id
        ON CONFLICT (account_id, entry_key) DO NOTHING
      )
      UPDATE voice_wallet_holds h SET seconds = p.seconds,
        state = CASE WHEN p.outcome = 'wait' THEN 'open' WHEN p.outcome = 'charge' AND p.paise > 0 THEN 'charged' ELSE 'released' END,
        amount_paise = CASE WHEN p.outcome = 'wait' THEN GREATEST(p.paise, 1) ELSE h.amount_paise END,
        charged_paise = CASE WHEN p.outcome = 'charge' THEN p.paise ELSE 0 END,
        reason = CASE WHEN p.outcome = 'wait' OR (p.outcome = 'charge' AND p.paise > 0) THEN NULL WHEN p.outcome = 'charge' THEN 'no_cost' ELSE p.outcome END,
        settled_at = CASE WHEN p.outcome = 'wait' THEN NULL ELSE now() END
      FROM priced p WHERE h.account_id = ${accountId}::uuid AND h.id = p.id AND (p.outcome <> 'wait' OR (p.seconds IS NOT NULL AND h.seconds IS NULL))`;
    const [row] = await tx.$queryRaw<{ balance: bigint; ledger: bigint }[]>`SELECT w.balance_paise AS balance,
        (SELECT COALESCE(sum(l.amount_paise), 0) FROM voice_wallet_ledger l WHERE l.account_id = w.account_id)::bigint AS ledger
      FROM voice_wallets w WHERE w.account_id = ${accountId}::uuid`;
    return row;
  }, getWorkerPrisma());

  // For staff to look at, once a day. Nothing is changed.
  if (sums && sums.balance !== sums.ledger)
    await openReconciliationItem(getWorkerPrisma(), { accountId, kind: 'wallet_mismatch', sourceRef: `wallet:${accountId}:${istDay(new Date())}`,
      detail: { balance_paise: Number(sums.balance), ledger_paise: Number(sums.ledger) } });

  await notifyWallet(accountId);
}
