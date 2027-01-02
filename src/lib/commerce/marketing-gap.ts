/**
 * One buyer never gets the win-back message and the reorder reminder on the same day (v1.4-j, WINBACK_REMINDERS_ENABLED only), nor one
 * of them or a browse reminder on the day of a message with a recommended product (backlog 357).
 * Whichever is claimed first goes out; the other is recorded as skipped (cooldown). Both are checked when planned and again just
 * before the send, under the contact's nudge lock, and both leave a row there that the other one sees: win-back, browse reminder and
 * recommended product their contact_nudges row ('pending'), the reorder reminder its order_messages row ('outcome_unknown' until the
 * result is known).
 */
import type { TenantTransaction } from '@/lib/db/tenant';

export const MARKETING_GAP_HOURS = 24;

/** One contact's marketing nudges are decided one after the other. Held until the transaction ends. */
export async function lockContactNudgesTx(tx: TenantTransaction, accountId: string, contactId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`contact_nudge:${accountId}:${contactId}`},0))`;
}

/** A message of one of these kinds (contact_nudges) went out, may have gone out or is being sent to this contact. The caller holds the lock. */
export async function recentNudgeTx(tx: TenantTransaction, accountId: string, contactId: string, kinds: readonly ('winback' | 'product_pick')[]): Promise<boolean> {
  // A row that "Send again" reopened keeps its first date: while it waits, its last change counts.
  const [row] = await tx.$queryRaw<{ recent: boolean }[]>`SELECT EXISTS (SELECT 1 FROM contact_nudges WHERE account_id=${accountId}::uuid
    AND contact_id=${contactId}::uuid AND kind = ANY(${kinds}::text[]) AND status IN ('pending','sent','outcome_unknown')
    AND CASE status WHEN 'pending' THEN updated_at ELSE GREATEST(created_at, COALESCE(settled_at, created_at)) END
      > now() - ${MARKETING_GAP_HOURS}*interval '1 hour') AS recent`;
  return row.recent;
}

/** The same for the reorder reminder, of any of the contact's orders. The caller holds the lock. */
export async function recentReorderTx(tx: TenantTransaction, accountId: string, contactId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ recent: boolean }[]>`SELECT EXISTS (SELECT 1 FROM orders o
    JOIN order_messages m ON m.account_id=o.account_id AND m.order_id=o.id AND m.kind='repeat_purchase'
    WHERE o.account_id=${accountId}::uuid AND o.contact_id=${contactId}::uuid AND m.status IN ('sent','outcome_unknown')
      AND m.updated_at > now() - ${MARKETING_GAP_HOURS}*interval '1 hour') AS recent`;
  return row.recent;
}
