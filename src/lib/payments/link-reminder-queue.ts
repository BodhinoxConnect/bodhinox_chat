// Queueing of payment link reminders (ie-f). Apart from link-reminders.ts so the needs-review list does not load the sending code.
import type { TenantTransaction } from '@/lib/db/tenant';

export const LINK_REMINDER_JOB = 'payments.link_reminder';

export const linkReminderIntentKey = (linkId: string, slot: number) => `payment_reminder:${linkId}:${slot}`;

export async function enqueueLinkReminderTx(tx: TenantTransaction, accountId: string, reminderId: string, dedupeKey: string, runAt: Date): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${LINK_REMINDER_JOB},${accountId}::uuid,${JSON.stringify({ reminderId })}::jsonb,${dedupeKey},${runAt}) ON CONFLICT(dedupe_key) DO NOTHING`;
}

const INTENT_KEY = /^payment_reminder:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([12])$/i;

/**
 * An admin confirmed that an unclear reminder did go out (Settings > Needs review): run its job once more, so the worker records it as
 * sent and the second reminder can follow. It sends nothing itself: the intent is accepted in the same transaction. A no-op for any
 * other key.
 */
export async function queueConfirmedLinkReminderTx(tx: TenantTransaction, accountId: string, intentKey: string, intentId: string): Promise<void> {
  const [, linkId, slot] = INTENT_KEY.exec(intentKey) ?? [];
  if (!linkId) return;
  // 'queued' too: a worker that died while sending never recorded the send as unclear.
  const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM payment_link_reminders
    WHERE account_id=${accountId}::uuid AND payment_link_id=${linkId}::uuid AND slot=${Number(slot)}::int AND status IN ('queued','outcome_unknown')`;
  if (row) await enqueueLinkReminderTx(tx, accountId, row.id, `needs-review:${intentId}`, new Date());
}
