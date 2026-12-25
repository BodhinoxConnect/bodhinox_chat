// Delivery of support_link_outbox rows to the SOP app (job 'support.link_deliver', one per event,
// queued by the outbox trigger in the transaction that wrote the event).
//
// One attempt: POST <SUPPORT_LINK_URL>/link/v1/events with the stored envelope, signed, 5 s timeout. Any
// 2xx (including { duplicate: true }) is delivered. Otherwise the job throws and the queue retries it
// after 10 s, 1 min, 5 min, 20 min, 1 h, 2 h, 4 h (8 attempts, retry.ts); after the last one the row is
// 'failed' and stays until an operator retries it in the platform console. An uncertain outcome (a
// timeout after the SOP app committed) is safe to send again: it dedupes on event_id.
//
// Order: events of one conversation go in seq order. A row whose earlier event is still pending ends
// its job without sending (no attempt used); the earlier row, once delivered or failed, queues the next
// one. While the link is off (no secret or URL, or SUPPORT_LINK_ENABLED=false) jobs end without sending
// and the rows wait; the scheduler's sweep (sweepSupportLink) queues them again once it is on.
// Logs carry the code and event id only.

import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { enqueueJob, type Job } from '@/lib/jobs/queue';
import { linkConfig, postSigned, type LinkConfig } from './sign';

export const LINK_DELIVER_JOB = 'support.link_deliver';
export const LINK_MAX_ATTEMPTS = 8;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface OutboxRow { id: string; conversation_id: string | null; seq: number; status: string; payload: unknown }

export class LinkDeliveryError extends Error {
  constructor(readonly code: string) {
    super(`Support link delivery failed: ${code}`);
    this.name = 'LinkDeliveryError';
  }
}

/** Queues (again) the job of one event; a done or failed job runs again with a fresh budget. */
export async function queueDelivery(outboxId: string, accountId: string): Promise<void> {
  await enqueueJob(LINK_DELIVER_JOB, { outboxId, accountId }, {
    dedupeKey: `support-link:${outboxId}`, maxAttempts: LINK_MAX_ATTEMPTS, requeueCompleted: true,
  });
}

async function nextPending(tx: TenantTransaction, accountId: string, row: OutboxRow): Promise<string | null> {
  if (!row.conversation_id) return null;
  const [next] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM support_link_outbox
    WHERE account_id = ${accountId}::uuid AND conversation_id = ${row.conversation_id}::uuid AND status = 'pending' AND seq > ${row.seq}
    ORDER BY seq LIMIT 1`;
  return next?.id ?? null;
}

async function send(cfg: LinkConfig, payload: unknown): Promise<string | null> {
  try {
    const res = await postSigned(cfg, '/link/v1/events', JSON.stringify(payload));
    await res.arrayBuffer().catch(() => undefined);
    return res.ok ? null : `http_${res.status}`;
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network';
  }
}

/** The job handler. Returns normally when delivered, waiting or off; throws LinkDeliveryError to retry. */
export async function deliverOutboxJob(job: Pick<Job, 'payload' | 'attempts' | 'max_attempts'>,
  env: Record<string, string | undefined> = process.env): Promise<'delivered' | 'waiting' | 'off' | 'gone'> {
  const outboxId = job.payload.outboxId;
  const accountId = job.payload.accountId;
  if (typeof outboxId !== 'string' || !UUID.test(outboxId) || typeof accountId !== 'string' || !UUID.test(accountId)) {
    throw new Error('Invalid job identifier');
  }
  const cfg = linkConfig(env);
  if (!cfg.outbound) return 'off';
  const db = getWorkerPrisma();
  const scope = { accountId };
  const state = await withTenant(scope, async (tx) => {
    const [row] = await tx.$queryRaw<OutboxRow[]>`SELECT id::text, conversation_id::text, seq, status, payload
      FROM support_link_outbox WHERE account_id = ${accountId}::uuid AND id = ${outboxId}::uuid`;
    if (!row || row.status !== 'pending') return { row: null, earlier: false };
    const [earlier] = row.conversation_id ? await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM support_link_outbox
      WHERE account_id = ${accountId}::uuid AND conversation_id = ${row.conversation_id}::uuid AND status = 'pending'
        AND seq < ${row.seq} LIMIT 1` : [];
    return { row, earlier: !!earlier };
  }, db);
  if (!state.row) return 'gone';
  if (state.earlier) return 'waiting';
  const row = state.row;
  const error = await send(cfg, row.payload);
  const finalAttempt = job.attempts >= job.max_attempts;
  const next = await withTenant(scope, async (tx) => {
    if (!error) {
      await tx.$executeRaw`UPDATE support_link_outbox SET status = 'delivered', delivered_at = now(), attempts = attempts + 1,
        last_error = NULL WHERE account_id = ${accountId}::uuid AND id = ${outboxId}::uuid AND status = 'pending'`;
    } else {
      await tx.$executeRaw`UPDATE support_link_outbox SET attempts = attempts + 1, last_error = ${error},
        status = CASE WHEN ${finalAttempt} THEN 'failed' ELSE status END
        WHERE account_id = ${accountId}::uuid AND id = ${outboxId}::uuid AND status = 'pending'`;
    }
    return !error || finalAttempt ? nextPending(tx, accountId, row) : null;
  }, db);
  // The conversation's next event was waiting behind this one.
  if (next) await queueDelivery(next, accountId).catch(() => console.error(`support-link: next queue failed ${next}`));
  if (error) {
    console.warn(`support-link: send failed ${error} ${outboxId}`);
    throw new LinkDeliveryError(error);
  }
  return 'delivered';
}

let lastSweep = 0;
/**
 * Queues again the oldest pending event of each conversation whose job is gone (it ran while the link
 * was off, or its lease ran out). At most once a minute per process; nothing while the link is off.
 */
export async function sweepSupportLink(env: Record<string, string | undefined> = process.env, now = Date.now()): Promise<number> {
  if (!linkConfig(env).outbound || now - lastSweep < 60_000) return 0;
  lastSweep = now;
  const rows = await getWorkerPrisma().$queryRaw<{ id: string; account_id: string }[]>`
    SELECT id::text, account_id::text FROM crm_support_link_stuck(100)`;
  for (const row of rows) await queueDelivery(row.id, row.account_id);
  return rows.length;
}

/** Tests: forget when the last sweep ran. */
export function resetSweepClock(): void {
  lastSweep = 0;
}
