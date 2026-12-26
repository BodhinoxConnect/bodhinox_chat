/**
 * Tells owners and admins, in the app and by email, that the calling balance is low or used up or that a spending limit stopped a call
 * (ca3-a). Called at the end of settleWallet, which also runs after every call refused for money. Server only, worker only.
 *
 * Low and used up: once per top-up or credit. A limit: once per India-time day, or month when the month's limit is the one that is reached.
 * A transaction of its own that never throws: the money is settled by then, and the next run tries again.
 */
import { errorName } from '@/lib/ai/log';
import { recordBillingNotice } from '@/lib/billing/billing-notify';
import type { BillingNotice } from '@/lib/billing/lifecycle';
import { istDay } from '@/lib/billing/reconciliation';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { walletLevel, walletMoney } from './hold';
import { walletMinutePrice } from './price';

/** The bell keeps a notice for good, but the job and email behind recordBillingNotice are forgotten after 30 days: so the bell decides. */
async function once(tx: TenantTransaction, accountId: string, notice: BillingNotice, key: string): Promise<void> {
  const told = await tx.$queryRaw<unknown[]>`SELECT 1 FROM notifications
    WHERE account_id = ${accountId}::uuid AND type = 'billing' AND dedupe_key = ${`billing:${key}`} LIMIT 1`;
  if (!told.length) await recordBillingNotice(tx, accountId, notice, key);
}

export async function notifyWallet(accountId: string): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const paisePerMinute = await walletMinutePrice(tx);
      if (paisePerMinute === null) return;
      // Also held against a purge, which would leave the email job behind.
      const [account] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE`;
      if (!account) return;
      // A refusal counts until money comes in: only then can the next call be answered.
      const [last] = await tx.$queryRaw<{ credit: string | null; refused: boolean; capped: Date | null }[]>`
        SELECT l.seq::text AS credit,
          EXISTS (SELECT 1 FROM voice_calls c WHERE c.account_id = ${accountId}::uuid AND c.end_reason = 'no_balance'
            AND c.created_at > COALESCE(l.created_at, '-infinity')) AS refused,
          (SELECT max(c.created_at) FROM voice_calls c WHERE c.account_id = ${accountId}::uuid AND c.end_reason = 'spend_cap'
            AND c.created_at > now() - interval '1 day') AS capped
        FROM (SELECT 1) one LEFT JOIN LATERAL (SELECT seq, created_at FROM voice_wallet_ledger
          WHERE account_id = ${accountId}::uuid AND kind IN ('topup', 'credit') ORDER BY seq DESC LIMIT 1) l ON true`;
      const money = await walletMoney(tx, accountId);
      const level = last.refused ? 'empty' : walletLevel(money, paisePerMinute);
      if (level !== 'ok') await once(tx, accountId, `voice_balance_${level}`, `voice-balance-${level}:${last.credit ?? '0'}`);
      if (last.capped) {
        const day = istDay(last.capped);
        await once(tx, accountId, 'voice_cap_reached', `voice-cap:${money.monthLeft <= money.dayLeft && money.monthCap !== null ? day.slice(0, 7) : day}`);
      }
    }, getWorkerPrisma());
  } catch (error) {
    console.error('[voice] balance notice failed', { error: errorName(error) });
  }
}
