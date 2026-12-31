// Webhook resubscribe for accounts connected before Stage 3 (Instagram Phase 2).
//
// Stage 3 adds the live_comments field. An account connected earlier is
// subscribed to messages, messaging_postbacks and (with the comments scope)
// comments only, and Meta replaces the whole list on every subscribe, so each
// such account is subscribed again with webhookFieldsFor(scopes). New
// connections already subscribe to the full list (connection.ts).
//
// scheduleInstagramResubscribe runs on every worker tick (handlers.ts) and acts
// at most once an hour per process. It queues one instagram.resubscribe job per
// workspace listed by crm_instagram_accounts_for_sweep() (a live Instagram
// account only), deduped forever per field-set version (RESUBSCRIBE_VERSION:
// raise it when the list of fields changes again), so a workspace is resubscribed
// once and an unconnected workspace never gets an Instagram call.
// runResubscribe handles each active account that holds the comments scope (every
// one while a field that needs no comments scope is switched on); a
// token Meta rejects goes through the health path, a throttle, an error on Meta's
// side or no answer retries the job, and one account's other failure is logged by code only and does not stop the
// others. Nothing runs while Instagram is off. No token, id or Meta text is logged.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { instagramConfig, instagramMessageEditEnabled, instagramRefReturningEnabled } from './config';
import { asWorker, errorCodeOf, readToken, webhookFieldsFor } from './connection';
import { recordHealthTx } from './health';
import { INSTAGRAM_RESUBSCRIBE_JOB } from './jobs';
import { InstagramGraphInputError, isMetaThrottle, isMetaTokenInvalid, onConnection, subscribe } from './graph';
import { JobHeldError } from '@/lib/jobs/queue';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

/** Bump when the webhook field list changes again, to queue every workspace once more. */
export const RESUBSCRIBE_VERSION = 'v1';
/** Turning on INSTAGRAM_MESSAGE_EDIT_ENABLED (A04) or INSTAGRAM_REF_RETURNING_ENABLED (A06) adds a field, so every workspace is queued once more. */
const version = () => `${RESUBSCRIBE_VERSION}${instagramMessageEditEnabled() ? '-edit' : ''}${instagramRefReturningEnabled() ? '-ref' : ''}`;
const SCHEDULE_INTERVAL_MS = 60 * 60_000;
/** While a deploy changes the switches, workers with the old and the new ones run side by side: how soon, and for how long, a job waits for one of its own version. */
const OTHER_VERSION_RETRY_MS = 60_000;
const OTHER_VERSION_MAX_MS = 60 * 60_000;

let lastSchedule = Number.NEGATIVE_INFINITY;

/** Queues one resubscribe job per workspace with a live account; returns how many were offered (0 while off). */
export async function scheduleInstagramResubscribe(now: number = Date.now(), force = false): Promise<number> {
  if (!instagramConfig()) return 0;
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  let accounts: { account_id: string }[];
  try {
    accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
      SELECT account_id::text AS account_id FROM crm_instagram_accounts_for_sweep()`;
  } catch (error) {
    if (/crm_instagram_accounts_for_sweep|42883/.test(error instanceof Error ? error.message : '')) return 0;
    throw error;
  }
  for (const { account_id } of accounts) {
    await getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${INSTAGRAM_RESUBSCRIBE_JOB},${account_id}::uuid,${JSON.stringify({ version: version(), queuedAt: Date.now() })}::jsonb,${`igresub:${version()}:${account_id}`},4)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  }
  return accounts.length;
}

/** Test hook. */
export function resetInstagramResubscribeForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
}

interface Row { id: string; access_token_enc: string | null; scopes: string[] | null; connection_kind: string | null }

export interface ResubscribeSummary { subscribed: number; skipped: number; failures: number }

/**
 * The instagram.resubscribe job (jobs.ts): one workspace's active accounts. A worker whose switches differ from those the job was
 * queued for leaves it to one that has them: it would subscribe its own list, and the job runs only once. After an hour it ends
 * without a call, because then the switch was turned back. A job without a version is from before this rule.
 */
export async function runResubscribe(accountId: string, job: Record<string, unknown> = {}): Promise<ResubscribeSummary> {
  const summary: ResubscribeSummary = { subscribed: 0, skipped: 0, failures: 0 };
  if (!instagramConfig()) return summary;
  if (job.version !== undefined && job.version !== version()) {
    if (typeof job.queuedAt === 'number' && Date.now() - job.queuedAt < OTHER_VERSION_MAX_MS) throw new JobHeldError(new Date(Date.now() + OTHER_VERSION_RETRY_MS));
    console.info('[instagram] resubscribe ended, its switches are off');
    return summary;
  }
  const rows = await asWorker(accountId, (tx) => tx.$queryRaw<(Row & { ig_user_id: string })[]>`
    SELECT id::text AS id, ig_user_id, access_token_enc, scopes, connection_kind FROM instagram_accounts
    WHERE account_id=${accountId}::uuid AND status='active' AND connection_kind IN ('instagram_login','unified') ORDER BY id LIMIT 50`);
  let again = false;
  for (const row of rows) {
    const fields = webhookFieldsFor(row.scopes ?? []);
    const token = readToken(row);
    // Without the comments scope (and message_edit or messaging_referral) the field list has not changed; without a readable token nothing can be sent.
    if (!token || !(['live_comments', 'message_edit', 'messaging_referral'] as const).some((field) => fields.includes(field))) {
      summary.skipped++;
      continue;
    }
    const oldEnc = row.access_token_enc!;
    try {
      await onConnection(row.connection_kind, () => subscribe(row.ig_user_id, token, fields));
      summary.subscribed++;
    } catch (error) {
      if (isMetaTokenInvalid(error)) {
        await asWorker(accountId, (tx) => recordHealthTx(tx, accountId, row.id, oldEnc, 'token_invalid', errorCodeOf(error)));
        summary.failures++;
      } else if (isMetaThrottle(error)) {
        again = true;
        summary.failures++;
      } else {
        summary.failures++;
        again ||= error instanceof MetaApiError ? error.httpStatus >= 500 : !(error instanceof InstagramGraphInputError);
        console.error('[instagram] resubscribe failed for one account',
          error instanceof MetaApiError ? error.httpStatus : error instanceof Error ? error.name : 'unknown');
      }
    }
  }
  // A throttle, a 5xx or no answer is worth another attempt (4 in all): subscribing again sets the same list.
  if (again) throw new Error('Instagram resubscribe not finished');
  return summary;
}
