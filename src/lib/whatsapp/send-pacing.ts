/**
 * Per-number pacing of bulk WhatsApp sends (campaign passes and automation/flow template sends).
 *
 * Every bulk sender for one number shares one rate, across jobs and worker processes and across a
 * restart: each send reserves the next free slot on the number's whatsapp_send_pacing row with one
 * statement, then waits for that slot with no database connection held.
 *
 *   slot    = GREATEST(stored next_at, database now)
 *   next_at = slot + interval
 *
 * INSERT ... ON CONFLICT DO UPDATE locks the row, so two concurrent reservations are serialized and
 * get slots one interval apart; under READ COMMITTED the second one re-reads the first one's
 * committed next_at. Every time comes from the database clock, so workers with skewed clocks still
 * agree. A reservation whose send is then abandoned (pause, deadline, crash) only leaves a gap.
 *
 * Human one-off replies (inbox, API single sends) never reserve a slot, so they are not delayed.
 *
 * WHATSAPP_BULK_SENDS_PER_SECOND: sends per second per number, 1 to 80 (Meta's default Cloud API
 * throughput); default 10. A number also used in the WhatsApp Business app (coexistence_onboarded_at set)
 * is never paced faster than 20 per second (COEXISTENCE_MIN_INTERVAL_MS), Meta's fixed throughput for
 * phone-app numbers; the interval is chosen in the same statement, so it binds every worker.
 * Ids and a time only: nothing about the message or recipient is stored.
 */
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';

export const DEFAULT_BULK_SENDS_PER_SECOND = 10;
/** Phone-app (coexistence) numbers: Meta fixes their throughput at 20 messages per second. */
export const COEXISTENCE_MIN_INTERVAL_MS = 50;
const MAX_BULK_SENDS_PER_SECOND = 80;

/** Sends per second per number from WHATSAPP_BULK_SENDS_PER_SECOND; the default for anything invalid. */
export function bulkSendsPerSecond(raw: string | undefined = process.env.WHATSAPP_BULK_SENDS_PER_SECOND): number {
  const value = raw?.trim() && /^\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return value >= 1 && value <= MAX_BULK_SENDS_PER_SECOND ? value : DEFAULT_BULK_SENDS_PER_SECOND;
}

/** Milliseconds between two bulk sends from one number. */
export function bulkSendIntervalMs(raw?: string): number {
  return Math.ceil(1000 / bulkSendsPerSecond(raw));
}

/**
 * Reserve the next send slot for one number; returns how many milliseconds to wait before sending
 * (0 when the slot is now). The transaction ends before the caller waits.
 */
export async function reserveBulkSendSlot(accountId: string, phoneNumberId: string, intervalMs = bulkSendIntervalMs()): Promise<number> {
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ wait_ms: number }[]>`
    WITH cfg AS (
      SELECT GREATEST(${intervalMs}::int, CASE WHEN EXISTS (SELECT 1 FROM whatsapp_config c WHERE c.account_id = ${accountId}::uuid
        AND c.phone_number_id = ${phoneNumberId} AND c.coexistence_onboarded_at IS NOT NULL) THEN ${COEXISTENCE_MIN_INTERVAL_MS}::int ELSE 0 END) AS ms)
    INSERT INTO whatsapp_send_pacing AS p (account_id, phone_number_id, next_at)
    SELECT ${accountId}::uuid, ${phoneNumberId}, clock_timestamp() + cfg.ms * interval '1 millisecond' FROM cfg
    ON CONFLICT (account_id, phone_number_id) DO UPDATE
      SET next_at = GREATEST(p.next_at, clock_timestamp()) + (SELECT ms FROM cfg) * interval '1 millisecond'
    RETURNING GREATEST(0, ceil(EXTRACT(EPOCH FROM (p.next_at - (SELECT ms FROM cfg) * interval '1 millisecond' - clock_timestamp())) * 1000))::int AS wait_ms`,
  getWorkerPrisma());
  return Math.max(0, Number(rows[0]?.wait_ms ?? 0));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Reserve a slot for one number and wait for it. Never throws: it can run inside a send's outbound
 * intent, where a failure would leave an "uncertain" record for a message that was never sent. When
 * the reservation cannot be made, this sender waits one interval on its own and goes on.
 */
export async function paceBulkSend(accountId: string, phoneNumberId: string): Promise<void> {
  const interval = bulkSendIntervalMs();
  let wait: number;
  try {
    wait = await reserveBulkSendSlot(accountId, phoneNumberId, interval);
  } catch {
    console.warn('[send-pacing] slot reservation failed; pacing locally');
    wait = interval;
  }
  if (wait > 0) await sleep(wait);
}
