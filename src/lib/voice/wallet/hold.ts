/**
 * The money of a phone call before it is answered (ca3-a). Server only, in worker transactions of withTenant.
 *
 * The whole longest call is held before the agent gets its token, so a balance never ends during a call. When there is less,
 * the call gets shorter; below MIN_SHORT_CALL_SECONDS it is refused. The hold keeps the price of that moment.
 *
 * LOCKS: accounts, the wallet, then its holds and ledger, and only then the platform-wide live-call lock. reserveCheck() takes
 * the wallet and keeps it until the transaction ends, so two calls never hold the same money; whoever writes the hold must have
 * called it in the same transaction. Every new kind of phone call must call it before it dials or answers.
 */
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { errorName } from '@/lib/ai/log';
import { affordableSeconds, callPaise, walletMinutePrice } from './price';

export const VOICE_WALLET_JOB = 'voice.wallet';
/** The next 5-minute turn (settle.ts) takes over from a run that failed. */
export const WALLET_JOB_ATTEMPTS = 2;

/** A shorter call than this is not worth answering, unless the agent's own limit is lower. */
export const MIN_SHORT_CALL_SECONDS = 120;

export type MoneyRefusal = 'no_balance' | 'spend_cap';
export interface CallHold { seconds: number; paise: number; paisePerMinute: number }

/** All in paise. */
export interface WalletMoney {
  balance: number;
  /** Kept for calls that are not settled yet. */
  held: number;
  free: number;
  /** The limits; null when not set. */
  dayCap: number | null;
  monthCap: number | null;
  /** What each limit still allows; Infinity without one. */
  dayLeft: number;
  monthLeft: number;
}

/**
 * The balance, what is held and what the limits still allow. `lock` keeps the wallet until the transaction ends. With `at` the limits are
 * those of its India-time day and month, up to the end of that day; the balance is always today's.
 */
export async function walletMoney(tx: TenantTransaction, accountId: string, lock = false, at: Date | null = null): Promise<WalletMoney> {
  const moment = at ? Prisma.sql`${at}::timestamptz` : Prisma.sql`now()`;
  const [wallet] = await tx.$queryRaw<{ balance_paise: bigint; daily_cap_paise: bigint | null; monthly_cap_paise: bigint | null }[]>`
    SELECT balance_paise, daily_cap_paise, monthly_cap_paise FROM voice_wallets WHERE account_id = ${accountId}::uuid ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  // A statement of its own: it must see what the last holder of the lock committed. Day and month are India's, by the start of a call.
  const [used] = await tx.$queryRaw<{ held: bigint; day: bigint; month: bigint }[]>`
    SELECT COALESCE(sum(amount_paise) FILTER (WHERE state = 'open'), 0)::bigint AS held,
      COALESCE(sum(CASE state WHEN 'open' THEN amount_paise ELSE charged_paise END)
        FILTER (WHERE created_at >= date_trunc('day', ${moment}, 'Asia/Kolkata')), 0)::bigint AS day,
      COALESCE(sum(CASE state WHEN 'open' THEN amount_paise ELSE charged_paise END)
        FILTER (WHERE created_at >= date_trunc('month', ${moment}, 'Asia/Kolkata')), 0)::bigint AS month
    FROM voice_wallet_holds
    WHERE account_id = ${accountId}::uuid AND (state = 'open' OR created_at >= date_trunc('month', ${moment}, 'Asia/Kolkata'))
      ${at ? Prisma.sql`AND created_at < date_trunc('day', ${moment}, 'Asia/Kolkata') + interval '1 day'` : Prisma.empty}`;
  const paise = (value: bigint | null | undefined) => (value == null ? null : Number(value));
  const balance = Number(wallet?.balance_paise ?? 0), held = Number(used.held);
  const dayCap = paise(wallet?.daily_cap_paise), monthCap = paise(wallet?.monthly_cap_paise);
  return {
    balance, held, free: balance - held, dayCap, monthCap,
    dayLeft: dayCap === null ? Infinity : dayCap - Number(used.day),
    monthLeft: monthCap === null ? Infinity : monthCap - Number(used.month),
  };
}

/** Below this much call time the balance is low. */
const LOW_SECONDS = 1_800;

/**
 * 'low': less than 30 minutes are left. 'empty': less than MIN_SHORT_CALL_SECONDS; an agent whose own limit is lower may still be let in by
 * reserveCheck, so no text says that every call is refused. Both count the whole balance: money held by running calls may come back.
 */
export function walletLevel({ balance }: Pick<WalletMoney, 'balance'>, paisePerMinute: number): 'ok' | 'low' | 'empty' {
  const seconds = affordableSeconds(balance, paisePerMinute);
  return seconds < MIN_SHORT_CALL_SECONDS ? 'empty' : seconds < LOW_SECONDS ? 'low' : 'ok';
}

/** The spending limit that is reached, by the same measure as 'empty'. The month's first: when both are, midnight does not help. */
export function walletLimit({ dayLeft, monthLeft }: Pick<WalletMoney, 'dayLeft' | 'monthLeft'>, paisePerMinute: number): 'day' | 'month' | null {
  const reached = (left: number) => affordableSeconds(left, paisePerMinute) < MIN_SHORT_CALL_SECONDS;
  return reached(monthLeft) ? 'month' : reached(dayLeft) ? 'day' : null;
}

/** How long the call may be and what is held for it, or why it may not start. Null: calls are not charged now. Writes nothing. */
export async function reserveCheck(tx: TenantTransaction, accountId: string, maxSeconds: number): Promise<CallHold | MoneyRefusal | null> {
  const paisePerMinute = await walletMinutePrice(tx);
  if (paisePerMinute === null) return null;
  const { free, dayLeft, monthLeft } = await walletMoney(tx, accountId, true);
  const cap = Math.min(dayLeft, monthLeft);
  const room = Math.min(free, cap);
  const seconds = callPaise(maxSeconds, paisePerMinute) <= room ? maxSeconds : affordableSeconds(room, paisePerMinute);
  if (seconds < Math.min(MIN_SHORT_CALL_SECONDS, maxSeconds)) return free <= cap ? 'no_balance' : 'spend_cap';
  return { seconds, paise: callPaise(seconds, paisePerMinute), paisePerMinute };
}

/** Stores the hold of a call that passed every gate, and the call's shorter limit. Waits for nothing: both rows are ours already. */
export async function holdForCall(tx: TenantTransaction, accountId: string, callId: string, hold: CallHold): Promise<void> {
  await tx.$executeRaw`INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds)
    VALUES(${accountId}::uuid, ${callId}::uuid, ${hold.paise}::bigint, ${hold.paisePerMinute}::bigint, ${hold.seconds}::int)`;
  await tx.$executeRaw`UPDATE voice_calls SET max_call_seconds = ${hold.seconds}::int
    WHERE account_id = ${accountId}::uuid AND id = ${callId}::uuid AND max_call_seconds <> ${hold.seconds}::int`;
}

/**
 * Queues the settling of a call that has ended or was confirmed, with the switch on or off. The statement decides itself: only a call with an
 * open hold, or one refused for money. In a savepoint: no fault here may stop a call from ending, and the 5-minute turn finds
 * every open hold anyway.
 */
export async function queueWalletTx(tx: TenantTransaction, accountId: string, callId: string): Promise<void> {
  await tx.$executeRaw`SAVEPOINT voice_wallet`;
  try {
    await tx.$executeRaw`INSERT INTO jobs(type, tenant_id, payload, dedupe_key, max_attempts)
      SELECT ${VOICE_WALLET_JOB}, c.account_id, '{}'::jsonb,
        'voice-wallet:' || c.id::text || ':' || c.status || CASE WHEN c.provider_confirmed_at IS NULL THEN '' ELSE ':confirmed' END, ${WALLET_JOB_ATTEMPTS}::int
      FROM voice_calls c WHERE c.account_id = ${accountId}::uuid AND c.id = ${callId}::uuid AND (c.end_reason IN ('no_balance', 'spend_cap')
        OR EXISTS (SELECT 1 FROM voice_wallet_holds h WHERE h.account_id = c.account_id AND h.call_id = c.id AND h.state = 'open'))
      ON CONFLICT (dedupe_key) DO NOTHING`;
    await tx.$executeRaw`RELEASE SAVEPOINT voice_wallet`;
  } catch (error) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT voice_wallet`;
    console.error('[voice] settling was not queued', { error: errorName(error) });
  }
}
