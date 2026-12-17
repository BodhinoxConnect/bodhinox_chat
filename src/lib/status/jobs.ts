/**
 * The two email jobs of the status page (v1.4-n). Both claim in the database before they send, so nothing is ever sent twice:
 * only an error that proves the mail server did not take the message puts a row back; any other error is "unclear" and stays so.
 * Payloads hold ids only. Logs hold error class names and counts, never an address, token or text.
 */
import { authEmailTransport } from '@/lib/auth/email';
import { emailConnected, fromAddress } from '@/lib/commerce/email-send';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { enqueueJob } from '@/lib/jobs/queue';
import { isUndelivered } from '@/lib/notifications/digest';
import { statusPageMode } from './config';
import { confirmEmail, incidentEmail, type StatusEmailUpdate, type StatusMail, type StatusRecipient } from './emails';

export type StatusSender = (mail: StatusMail) => Promise<void>;
export const NOTIFY_BUDGET_MS = 30_000;
export const NOTIFY_MAX_ATTEMPTS = 3;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Nothing was delivered and the rows are free again: the job is retried later. */
export class StatusEmailDeferredError extends Error {
  constructor() { super('Status emails deferred: the mail server did not accept them'); this.name = 'StatusEmailDeferredError'; }
}

const idOf = (payload: Record<string, unknown>, key: string): string => {
  const value = payload[key];
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Invalid status email job');
  return value;
};
const ready = () => statusPageMode() === 'in_app' && emailConnected();

/** One mail transport for the whole run, made at the first message. */
async function withSender<T>(given: StatusSender | undefined, work: (send: StatusSender) => Promise<T>): Promise<T> {
  if (given) return work(given);
  let transport: ReturnType<typeof authEmailTransport> | null = null;
  try {
    return await work(async (mail) => {
      transport ??= authEmailTransport();
      await transport.sendMail({ from: { name: 'Bodhinox Connect', address: fromAddress() }, ...mail });
    });
  } finally {
    (transport as ReturnType<typeof authEmailTransport> | null)?.close();
  }
}

export async function sendStatusConfirmEmail(payload: Record<string, unknown>, options: { send?: StatusSender } = {}): Promise<void> {
  const id = idOf(payload, 'subscriberId');
  if (!ready()) return;
  const db = getWorkerPrisma();
  const [to] = await db.$queryRaw<StatusRecipient[]>`UPDATE status_subscribers SET confirm_claimed_at=now()
    WHERE id=${id}::uuid AND confirmed_at IS NULL AND (confirm_claimed_at IS NULL OR confirm_claimed_at < confirm_requested_at)
    RETURNING id::text AS id, email, locale`;
  if (!to) return;
  try {
    await withSender(options.send, (send) => send(confirmEmail(to)));
  } catch (error) {
    const undelivered = isUndelivered(error);
    console.error('[status-page] confirmation email failed', { error: error instanceof Error ? error.name : 'unknown', retry: undelivered });
    // Unclear: never sent again on its own; the person can ask for a new one after ten minutes.
    if (!undelivered) return;
    await db.$executeRaw`UPDATE status_subscribers SET confirm_claimed_at=NULL WHERE id=${id}::uuid`;
    throw new StatusEmailDeferredError();
  }
}

export interface StatusNotifyResult { sent: number; unclear: number; failed: number; skipped: number; more: boolean }

/**
 * Emails one incident update to its subscribers, one message each, for about 30 s; what is left goes to a follow-up job.
 * A crash leaves at most one row 'sending', which nothing claims again, so running this job again at any time is safe.
 */
export async function runStatusNotify(payload: Record<string, unknown>, assertLease: () => void = () => {},
  options: { jobId: string; send?: StatusSender; budgetMs?: number }): Promise<StatusNotifyResult> {
  const updateId = idOf(payload, 'updateId');
  const db = getWorkerPrisma();
  const result: StatusNotifyResult = { sent: 0, unclear: 0, failed: 0, skipped: 0, more: false };
  const [update] = await db.$queryRaw<(StatusEmailUpdate & { old: boolean })[]>`
    SELECT i.title, i.components, u.impact, u.phase, u.body, u.created_at < now() - interval '24 hours' AS old
    FROM status_incident_updates u JOIN status_incidents i ON i.id=u.incident_id WHERE u.id=${updateId}::uuid`;
  if (!update) return result;
  if (!ready() || update.old) {
    result.skipped = await db.$executeRaw`UPDATE status_deliveries SET status='skipped', updated_at=now()
      WHERE update_id=${updateId}::uuid AND status='queued'`;
    return result;
  }
  const settle = (subscriberId: string, status: 'sent' | 'unclear' | 'failed' | 'queued') => db.$executeRaw`
    UPDATE status_deliveries SET status=${status}, updated_at=now()
    WHERE update_id=${updateId}::uuid AND subscriber_id=${subscriberId}::uuid AND status='sending'`;
  const stopAt = Date.now() + (options.budgetMs ?? NOTIFY_BUDGET_MS);
  /** Addresses the server refused in this run: left for the next attempt, so one bad address does not hold up the others. */
  const refused: string[] = [];
  let deferred = false;
  await withSender(options.send, async (send) => {
    for (;;) {
      assertLease();
      const [to] = await db.$queryRaw<(StatusRecipient & { attempts: number })[]>`
        WITH next AS MATERIALIZED (
          SELECT update_id, subscriber_id FROM status_deliveries WHERE update_id=${updateId}::uuid AND status='queued'
            AND NOT (subscriber_id = ANY(${refused}::uuid[])) ORDER BY attempts, subscriber_id LIMIT 1 FOR UPDATE SKIP LOCKED
        ) UPDATE status_deliveries d SET status='sending', attempts=d.attempts+1, updated_at=now()
          FROM next, status_subscribers s
          WHERE d.update_id=next.update_id AND d.subscriber_id=next.subscriber_id AND s.id=next.subscriber_id
          RETURNING s.id::text AS id, s.email, s.locale, d.attempts`;
      if (!to) return;
      let failure: unknown = null;
      try {
        await send(incidentEmail(to, update));
      } catch (error) {
        failure = error ?? new Error('unknown');
      }
      if (!failure) {
        await settle(to.id, 'sent');
        result.sent += 1;
      } else if (!isUndelivered(failure)) {
        await settle(to.id, 'unclear');
        result.unclear += 1;
        console.error('[status-page] incident email unclear', { error: failure instanceof Error ? failure.name : 'unknown' });
      } else {
        const last = to.attempts >= NOTIFY_MAX_ATTEMPTS;
        await settle(to.id, last ? 'failed' : 'queued');
        if (last) result.failed += 1;
        else deferred = true;
        // A refused address is only that address; anything else is the server itself: stop and wait for the retry.
        if ((failure as { code?: unknown }).code !== 'EENVELOPE') { deferred = true; return; }
        refused.push(to.id);
      }
      if (Date.now() >= stopAt) { result.more = true; return; }
    }
  });
  if (result.more) {
    const [left] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM status_deliveries
      WHERE update_id=${updateId}::uuid AND status='queued'`;
    result.more = left.n > 0;
    if (result.more) await enqueueJob('status.notify', { updateId }, { dedupeKey: `status-notify:${updateId}:next:${options.jobId}`, requeueCompleted: true, maxAttempts: 8 });
  }
  console.info('[status-page] incident emails', JSON.stringify({ ...result, refused: refused.length }));
  if (deferred && !result.more) throw new StatusEmailDeferredError();
  return result;
}
