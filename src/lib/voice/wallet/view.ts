/**
 * The calling balance as owners and admins see it in Settings (ca3-a), through the app's own role. Server only; the routes under
 * /api/voice/wallet check the member. No order, payment or top-up id ever leaves here.
 *
 * Null means "not here": calls are not charged (switched off, or no price) and no money is left. Money that is left stays visible.
 */
import { GST_RATE_BPS, sellerStateCode } from '@/lib/billing/gst';
import { billingConfig } from '@/lib/billing/razorpay-billing';
import { TOPUP_RUPEES } from '@/lib/billing/voice-topups';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { walletLevel, walletLimit, walletMoney } from './hold';
import { affordableSeconds, numberMonthPrice, walletMinutePrice } from './price';

type Member = TenantContext & { userId: string };

export interface WalletView {
  /** Calls are paid from the balance now. False: only the money that is left is shown. */
  on: boolean;
  balance_paise: number;
  /** In use by calls that are not settled yet. */
  held_paise: number;
  free_paise: number;
  /** Without GST. Null while calls are not charged, as the two below. */
  paise_per_minute: number | null;
  /** What the free money pays for, in whole minutes. */
  minutes: number | null;
  level: 'ok' | 'low' | 'empty' | null;
  /** The spending limit that is reached now. */
  limit: 'day' | 'month' | null;
  daily_cap_rupees: number | null;
  monthly_cap_rupees: number | null;
  /** Phone numbers are paid from this balance too now (ca3-b). The limits count calls only. */
  number_rent: boolean;
  /** The newest top-up that arrived. After a payment the screen waits until it changes. */
  last_topup: string | null;
  /** Null: money cannot be added now. */
  topup: { min_rupees: number; max_rupees: number; gst_bps: number } | null;
}

export interface WalletEntry {
  id: string;
  kind: 'topup' | 'call' | 'credit' | 'refund' | 'correction' | 'rent';
  /** Below 0 when money was taken. */
  amount_paise: number;
  /** Of a call: the seconds that were charged. */
  seconds: number | null;
  /** When the call began, else when the entry was made. */
  at: string;
  /** Null for a call that was deleted. */
  call_id: string | null;
  /** Of a phone number's monthly price (ca3-b): the number's last 4 digits, null when it was deleted, and the first day of the month. */
  last4: string | null;
  month: string | null;
}

export interface WalletEntriesPage {
  entries: WalletEntry[];
  /** Give it as `before` for the next page; null at the end. */
  next: string | null;
}

/** Null: no limit. A limit that is not named stays as it is. */
export interface WalletCaps { daily_cap_rupees?: number | null; monthly_cap_rupees?: number | null }

const ENTRIES_PAGE = 50;

async function readWallet(tx: TenantTransaction, accountId: string): Promise<WalletView | null> {
  const price = await walletMinutePrice(tx);
  const money = await walletMoney(tx, accountId);
  if (price === null && money.balance <= 0) return null;
  const [topup] = await tx.$queryRaw<{ seq: string }[]>`SELECT seq::text AS seq FROM voice_wallet_ledger
    WHERE account_id = ${accountId}::uuid AND kind = 'topup' ORDER BY seq DESC LIMIT 1`;
  const rupees = (paise: number | null) => (paise === null ? null : paise / 100);
  return {
    on: price !== null,
    balance_paise: money.balance, held_paise: money.held, free_paise: money.free,
    paise_per_minute: price,
    minutes: price === null ? null : Math.max(0, Math.floor(affordableSeconds(money.free, price) / 60)),
    level: price === null ? null : walletLevel(money, price),
    limit: price === null ? null : walletLimit(money, price),
    daily_cap_rupees: rupees(money.dayCap), monthly_cap_rupees: rupees(money.monthCap),
    number_rent: (await numberMonthPrice(tx)) !== null,
    last_topup: topup?.seq ?? null,
    topup: price !== null && billingConfig() && sellerStateCode()
      ? { min_rupees: TOPUP_RUPEES.min, max_rupees: TOPUP_RUPEES.max, gst_bps: GST_RATE_BPS } : null,
  };
}

export const getWallet = (ctx: Member): Promise<WalletView | null> => withTenant(ctx, (tx) => readWallet(tx, ctx.accountId));

/** The newest entries, or those older than `before`. */
export const walletEntries = (ctx: Member, before: string | null): Promise<WalletEntriesPage | null> => withTenant(ctx, async (tx) => {
  if (!(await readWallet(tx, ctx.accountId))) return null;
  const rows = await tx.$queryRaw<(Omit<WalletEntry, 'amount_paise' | 'at'> & { amount_paise: bigint; at: Date })[]>`
    SELECT l.seq::text AS id, l.kind, l.amount_paise, l.seconds, COALESCE(c.started_at, l.created_at) AS at, c.id::text AS call_id,
      right(v.phone_number, 4) AS last4, l.period_start::text AS month
    FROM voice_wallet_ledger l LEFT JOIN voice_calls c ON c.account_id = l.account_id AND c.id = l.call_id
      LEFT JOIN voice_lines v ON v.account_id = l.account_id AND v.id = l.line_id
    WHERE l.account_id = ${ctx.accountId}::uuid AND (${before}::bigint IS NULL OR l.seq < ${before}::bigint)
    ORDER BY l.seq DESC LIMIT ${ENTRIES_PAGE + 1}`;
  const entries = rows.slice(0, ENTRIES_PAGE).map((row) => ({ ...row, amount_paise: Number(row.amount_paise), at: row.at.toISOString() }));
  return { entries, next: rows.length > ENTRIES_PAGE ? entries[ENTRIES_PAGE - 1].id : null };
});

/** Sets the limits that are named. Null while calls are not charged: there is nothing to limit. */
export const saveWalletCaps = (ctx: Member, caps: WalletCaps): Promise<WalletView | null> => withTenant(ctx, async (tx) => {
  const { accountId, userId } = ctx;
  if ((await walletMinutePrice(tx)) === null) return null;
  // Before the wallet: the audit row locks the workspace, and a purge takes the two in that order.
  await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, metadata)
    VALUES(${accountId}::uuid, ${userId}::uuid, 'voice.wallet.limits_updated', ${JSON.stringify(caps)}::jsonb)`;
  const paise = (rupees: number | null | undefined) => (rupees == null ? null : rupees * 100);
  await tx.$executeRaw`INSERT INTO voice_wallets(account_id, daily_cap_paise, monthly_cap_paise, updated_by)
    VALUES(${accountId}::uuid, ${paise(caps.daily_cap_rupees)}::bigint, ${paise(caps.monthly_cap_rupees)}::bigint, ${userId}::uuid)
    ON CONFLICT (account_id) DO UPDATE SET
      daily_cap_paise = CASE WHEN ${caps.daily_cap_rupees !== undefined}::boolean THEN EXCLUDED.daily_cap_paise ELSE voice_wallets.daily_cap_paise END,
      monthly_cap_paise = CASE WHEN ${caps.monthly_cap_rupees !== undefined}::boolean THEN EXCLUDED.monthly_cap_paise ELSE voice_wallets.monthly_cap_paise END,
      updated_by = EXCLUDED.updated_by`;
  return readWallet(tx, accountId);
});
