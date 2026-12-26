/**
 * Tells owners and admins, in the app and by email, that the calling balance is low or used up or that a spending limit stopped a call
 * (ca3-a). Called at the end of settleWallet, which also runs after every call refused for money. Server only, worker only.
 *
 * Low and used up: once per top-up or credit, by the whole balance, so money held by running calls raises neither. A limit: once per
 * India-time day, or month when the month's limit is the one that is reached, and once more for each other amount of the limit. A refused call
 * is judged by the money of its own day. It raises no notice after a newer notice about a limit, nor once a member has saved other limits.
 * A transaction of its own that never throws: the money is settled by then, and the next run tries again.
 *
 * notifyRent (ca3-b) is for the rent of a phone number that is not covered (rent.ts): each stage once per line and first day not paid.
 */
import { errorName } from '@/lib/ai/log';
import { recordBillingNotice, type NoticeValues } from '@/lib/billing/billing-notify';
import type { BillingNotice } from '@/lib/billing/lifecycle';
import { istDay } from '@/lib/billing/reconciliation';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { walletLevel, walletLimit, walletMoney } from './hold';
import { walletMinutePrice } from './price';

/** The bell keeps a notice for good, but the job and email behind recordBillingNotice are forgotten after 30 days: so the bell decides. */
async function once(tx: TenantTransaction, accountId: string, notice: BillingNotice, key: string, values?: NoticeValues): Promise<void> {
  const told = await tx.$queryRaw<unknown[]>`SELECT 1 FROM notifications
    WHERE account_id = ${accountId}::uuid AND type = 'billing' AND dedupe_key = ${`billing:${key}`} LIMIT 1`;
  if (!told.length) await recordBillingNotice(tx, accountId, notice, key, values);
}

/**
 * 'soon': the balance does not cover the rent of a day to come (`date`). 'due': it could not be taken, and the line stops on `date`. 'last': the
 * day before that, or later. In the caller's transaction, which holds the workspace.
 */
export const notifyRent = (tx: TenantTransaction, accountId: string, stage: 'soon' | 'due' | 'last', line: { lineId: string; last4: string; paidTo: string }, date: string): Promise<void> =>
  once(tx, accountId, `voice_rent_${stage}`, `voice-rent-${stage}:${line.lineId}:${line.paidTo}`, { number: line.last4, date });

export async function notifyWallet(accountId: string, now: Date = new Date()): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const paisePerMinute = await walletMinutePrice(tx);
      if (paisePerMinute === null) return;
      // Also held against a purge, which would leave the email job behind.
      const [account] = await tx.$queryRaw<unknown[]>`SELECT 1 FROM accounts WHERE id = ${accountId}::uuid FOR KEY SHARE`;
      if (!account) return;
      // started_at is there for its index, with a day to spare: it is the web server's clock, created_at the database's.
      const [last] = await tx.$queryRaw<{ credit: string | null; capped: Date | null }[]>`
        SELECT (SELECT l.seq::text FROM voice_wallet_ledger l WHERE l.account_id = ${accountId}::uuid AND l.kind IN ('topup', 'credit')
            ORDER BY l.seq DESC LIMIT 1) AS credit,
          (SELECT max(c.created_at) FROM voice_calls c WHERE c.account_id = ${accountId}::uuid AND c.end_reason = 'spend_cap'
            AND c.started_at > ${now}::timestamptz - interval '2 days' AND c.created_at > ${now}::timestamptz - interval '1 day'
            AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.account_id = c.account_id AND n.type = 'billing'
              AND n.dedupe_key LIKE 'billing:voice-cap:%' AND n.created_at >= c.created_at)
            AND NOT EXISTS (SELECT 1 FROM audit_logs s WHERE s.account_id = c.account_id AND s.action = 'voice.wallet.limits_updated'
              AND s.created_at >= c.created_at)) AS capped`;
      const level = walletLevel(await walletMoney(tx, accountId), paisePerMinute);
      if (level !== 'ok') await once(tx, accountId, `voice_balance_${level}`, `voice-balance-${level}:${last.credit ?? '0'}`);
      if (!last.capped) return;
      const money = await walletMoney(tx, accountId, false, last.capped), limit = walletLimit(money, paisePerMinute), day = istDay(last.capped);
      if (limit) await once(tx, accountId, 'voice_cap_reached', `voice-cap:${limit === 'month' ? `${day.slice(0, 7)}:${money.monthCap}` : `${day}:${money.dayCap}`}`);
    }, getWorkerPrisma());
  } catch (error) {
    console.error('[voice] balance notice failed', { error: errorName(error) });
  }
}
