/**
 * The two email jobs of the status page (v1.4-n). Both first check that the mail server answers, so an outage of it costs no
 * address anything. Then they claim in the database before they send, so nothing is ever sent twice: only an error that proves
 * the mail server did not take the message puts a row back; any other error is "unclear" and stays so.
 * Payloads hold ids only. Logs hold error class names and counts, never an address, token or text.
 */
import { Prisma } from '@prisma/client';
import { authEmailTransport } from '@/lib/auth/email';
import { emailConnected, fromAddress } from '@/lib/commerce/email-send';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { enqueueJob } from '@/lib/jobs/queue';
import { StagingSendRefusedError } from '@/lib/runtime/staging-guard';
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

/**
 * nodemailer codes raised only before the message text leaves: surely not delivered. Not here on purpose: ECONNECTION, ESOCKET and
 * ETIMEDOUT, which also come when the line drops after the whole message was handed over.
 */
const REFUSED = new Set(['EENVELOPE', 'EAUTH', 'EDNS', 'ETLS', 'ECONFIG', 'EOAUTH2']);

/**
 * What one failed send means. address: the server refused this address for good. server: it took nothing, and the reason is not the
 * address (sender refused, throttled, sign-in). unclear: the message may have arrived.
 */
export function sendFailure(error: unknown): 'address' | 'server' | 'unclear' {
  if (error instanceof StagingSendRefusedError) return 'address';
  const { code, command, responseCode, message } = (error ?? {}) as { code?: unknown; command?: unknown; responseCode?: unknown; message?: unknown };
  if (typeof code !== 'string' || !REFUSED.has(code)) return 'unclear';
  if (code !== 'EENVELOPE') return 'server';
  if (command === 'RCPT TO' && Number(responseCode) >= 500) return 'address';
  // 'API': refused by nodemailer itself, for the recipient or for our own sender address.
  return command === 'API' && !String(message).startsWith('Invalid sender') ? 'address' : 'server';
}

export interface StatusMailer { send: StatusSender; /** Throws when the mail server does not answer or refuses the sign-in. */ check?: () => Promise<void> }

/** One mail transport for the whole run. Without an answer from the server nothing is claimed and the job is retried. */
async function withMailer<T>(given: StatusMailer | undefined, work: (send: StatusSender) => Promise<T>): Promise<T> {
  const transport = given ? null : authEmailTransport();
  const mailer: StatusMailer = given ?? {
    check: async () => { await transport!.verify(); },
    send: async (mail) => { await transport!.sendMail({ from: { name: 'Bodhinox Connect', address: fromAddress() }, ...mail }); },
  };
  try {
    try {
      await mailer.check?.();
    } catch (error) {
      console.error('[status-page] mail server check failed', { error: error instanceof Error ? error.name : 'unknown' });
      throw new StatusEmailDeferredError();
    }
    return await work(mailer.send);
  } finally {
    transport?.close();
  }
}

export async function sendStatusConfirmEmail(payload: Record<string, unknown>, options: { mailer?: StatusMailer } = {}): Promise<void> {
  const id = idOf(payload, 'subscriberId');
  if (!ready()) return;
  const db = getWorkerPrisma();
  await withMailer(options.mailer, async (send) => {
    const [to] = await db.$queryRaw<StatusRecipient[]>`UPDATE status_subscribers SET confirm_claimed_at=now()
      WHERE id=${id}::uuid AND confirmed_at IS NULL AND (confirm_claimed_at IS NULL OR confirm_claimed_at < confirm_requested_at)
      RETURNING id::text AS id, email, locale`;
    if (!to) return;
    try {
      await send(confirmEmail(to));
    } catch (error) {
      const retry = sendFailure(error) !== 'unclear';
      console.error('[status-page] confirmation email failed', { error: error instanceof Error ? error.name : 'unknown', retry });
      // Unclear: never sent again on its own; the person can ask for a new one after ten minutes.
      if (!retry) return;
      await db.$executeRaw`UPDATE status_subscribers SET confirm_claimed_at=NULL WHERE id=${id}::uuid`;
      throw new StatusEmailDeferredError();
    }
  });
}

export interface StatusNotifyResult { sent: number; unclear: number; failed: number; skipped: number; more: boolean }

/**
 * Emails one incident update to its subscribers, one message each, for about 30 s; what is left goes to a follow-up job.
 * A crash leaves at most one row 'sending', which nothing claims again, so running this job again at any time is safe.
 * Once a newer update of the same incident is emailed, the rest of this one is skipped: nobody reads "investigating" after "resolved".
 */
export async function runStatusNotify(payload: Record<string, unknown>, assertLease: () => void = () => {},
  options: { jobId: string; mailer?: StatusMailer; budgetMs?: number }): Promise<StatusNotifyResult> {
  const updateId = idOf(payload, 'updateId');
  const db = getWorkerPrisma();
  const result: StatusNotifyResult = { sent: 0, unclear: 0, failed: 0, skipped: 0, more: false };
  const [update] = await db.$queryRaw<(StatusEmailUpdate & { old: boolean })[]>`
    SELECT i.title, u.components, u.impact, u.phase, u.body, u.created_at < now() - interval '24 hours' AS old
    FROM status_incident_updates u JOIN status_incidents i ON i.id=u.incident_id WHERE u.id=${updateId}::uuid`;
  if (!update) return result;
  if (!ready() || update.old) {
    result.skipped = await db.$executeRaw`UPDATE status_deliveries SET status='skipped', updated_at=now()
      WHERE update_id=${updateId}::uuid AND status='queued'`;
    return result;
  }
  const replaced = Prisma.sql`EXISTS (SELECT 1 FROM status_incident_updates mine JOIN status_incident_updates newer
    ON newer.incident_id=mine.incident_id AND newer.notify AND newer.created_at > mine.created_at WHERE mine.id=${updateId}::uuid)`;
  const skipReplaced = async () => {
    result.skipped += await db.$executeRaw`UPDATE status_deliveries SET status='skipped', updated_at=now()
      WHERE update_id=${updateId}::uuid AND status='queued' AND ${replaced}`;
  };
  /** Addresses the server refused in this run: left for the next attempt, so one bad address does not hold up the others. */
  const refused: string[] = [];
  const waiting = async () => (await db.$queryRaw<{ total: number; untried: number }[]>`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE NOT (subscriber_id = ANY(${refused}::uuid[])))::int AS untried
    FROM status_deliveries WHERE update_id=${updateId}::uuid AND status='queued'`)[0];
  const settle = (subscriberId: string, status: 'sent' | 'unclear' | 'failed' | 'queued', attempts: number) => db.$executeRaw`
    UPDATE status_deliveries SET status=${status}, attempts=${attempts}, updated_at=now()
    WHERE update_id=${updateId}::uuid AND subscriber_id=${subscriberId}::uuid AND status='sending'`;

  await skipReplaced();
  if (!(await waiting()).total) return result;
  let serverStopped = false;
  await withMailer(options.mailer, async (send) => {
    const stopAt = Date.now() + (options.budgetMs ?? NOTIFY_BUDGET_MS);
    for (;;) {
      assertLease();
      // Oldest touched first: a row put back goes to the end, so it cannot hold up the others in the next run either.
      const [to] = await db.$queryRaw<(StatusRecipient & { attempts: number })[]>`
        WITH next AS MATERIALIZED (
          SELECT update_id, subscriber_id FROM status_deliveries WHERE update_id=${updateId}::uuid AND status='queued'
            AND NOT (subscriber_id = ANY(${refused}::uuid[])) AND NOT ${replaced}
            ORDER BY updated_at, subscriber_id LIMIT 1 FOR UPDATE SKIP LOCKED
        ) UPDATE status_deliveries d SET status='sending', attempts=d.attempts+1, updated_at=now()
          FROM next, status_subscribers s
          WHERE d.update_id=next.update_id AND d.subscriber_id=next.subscriber_id AND s.id=next.subscriber_id
          RETURNING s.id::text AS id, s.email, s.locale, d.attempts`;
      if (!to) return;
      let failure: ReturnType<typeof sendFailure> | null = null;
      try {
        await send(incidentEmail(to, update));
      } catch (error) {
        failure = sendFailure(error);
        console.error('[status-page] incident email failed', { error: error instanceof Error ? error.name : 'unknown', failure });
      }
      if (!failure) {
        await settle(to.id, 'sent', to.attempts);
        result.sent += 1;
      } else if (failure === 'address') {
        const last = to.attempts >= NOTIFY_MAX_ATTEMPTS;
        await settle(to.id, last ? 'failed' : 'queued', to.attempts);
        if (last) result.failed += 1;
        else refused.push(to.id);
      } else {
        // The server, not the address: stop here and leave the others for the retry. Only a sure refusal puts this row back,
        // and that does not count as one of its tries.
        if (failure === 'unclear') {
          await settle(to.id, 'unclear', to.attempts);
          result.unclear += 1;
        } else await settle(to.id, 'queued', to.attempts - 1);
        serverStopped = true;
        return;
      }
      if (Date.now() >= stopAt) return;
    }
  });
  await skipReplaced();
  const left = await waiting();
  // Out of time with addresses not tried yet: go on at once in a follow-up job. Anything else that is left waits for this job's retry.
  result.more = !serverStopped && left.untried > 0;
  if (result.more) await enqueueJob('status.notify', { updateId }, { dedupeKey: `status-notify:${updateId}:next:${options.jobId}`, requeueCompleted: true, maxAttempts: 8 });
  console.info('[status-page] incident emails', JSON.stringify({ ...result, refused: refused.length }));
  if (left.total > 0 && !result.more) throw new StatusEmailDeferredError();
  return result;
}
