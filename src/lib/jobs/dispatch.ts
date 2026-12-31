import { withTenant } from '@/lib/db/tenant';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { NoNumberError } from '@/lib/whatsapp/numbers';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { currentJobId } from './lease';
import { intentVariantFor } from './intent-variant';
import { NotDispatchedError } from './not-dispatched';
export class UncertainDispatchError extends Error { constructor() { super('Provider outcome needs reconciliation before another send'); this.name = 'UncertainDispatchError'; } }
export { NotDispatchedError };

/**
 * Errors that are always raised before any provider call: a number or
 * conversation the send cannot use (NoNumberError, including an Instagram
 * conversation on a WhatsApp path) and an Instagram request refused by its
 * local input checks, and a staging send to a recipient not on STAGING_ALLOWED_RECIPIENTS
 * (StagingSendRefusedError, APP_ENV=staging only), an opted-out contact (ConsentSuppressedError, v1.1-i), a template this sender may not use (TemplateSendRefusedError), and a send that says so itself (NotDispatchedError). Nothing reached the provider, so the intent is 'failed'
 * (never retried automatically; a later attempt without retryRejected still
 * reports it as uncertain) rather than 'unknown'.
 */
export function refusedBeforeProvider(error: unknown): boolean {
  // By name: importing lib/instagram/graph here would pull the Graph clients into every sender's module graph.
  return error instanceof NoNumberError || error instanceof NotDispatchedError
    || (error instanceof Error && (error.name === 'InstagramGraphInputError' || error.name === 'StagingSendRefusedError' || error.name === 'ConsentSuppressedError'
      || error.name === 'TemplateSendRefusedError'));
}

/** `last_error` of a failed intent whose send never reached the provider (refusedBeforeProvider). */
export const REFUSED_BEFORE_SENDING = 'Refused before sending';
/** `last_error` of a failed intent the caller's `retryLimited` named: only a limit held it back, so the same send may go later. */
export const REFUSED_FOR_LIMIT = 'Refused for a limit';

/** A persisted send intent prevents automatic retry after a crash or ambiguous provider timeout. */
export async function dispatchOnce<T>(accountId: string, key: string, send: () => Promise<T>,
  options: { retryRejected?: boolean; /** Which refusals are only a limit: such an intent may be used again, any other refusal not. */ retryLimited?: (error: unknown) => boolean } = {}): Promise<T> {
  // Before the intent is claimed: a dry run neither records nor sends anything.
  assertLiveEffects('dispatch');
  const context = { accountId, role: 'owner' as const };
  const idempotencyKey = `${accountId}:${key}`;
  // The claiming job, so the "needs review" list can queue it again after an admin's "send again".
  const jobId = currentJobId() ?? null;
  // v2.4-i: the DM wording a flow step chose for exactly this key (null for every other send); a reclaim keeps the first.
  const variant = intentVariantFor(key);
  const claim = await withTenant(context, tx => tx.$queryRaw<{ id: string }[]>`
    INSERT INTO outbound_intents(account_id,idempotency_key,status,job_id,variant_index) VALUES(${accountId}::uuid,${idempotencyKey},'dispatching',${jobId}::uuid,${variant}::smallint)
    ON CONFLICT(idempotency_key) DO UPDATE SET status='dispatching',last_error=NULL,updated_at=NOW(),job_id=EXCLUDED.job_id,variant_index=COALESCE(outbound_intents.variant_index,EXCLUDED.variant_index)
      WHERE outbound_intents.status='failed' AND ((${options.retryLimited !== undefined} AND outbound_intents.last_error=${REFUSED_FOR_LIMIT}) OR ${options.retryRejected === true})
    RETURNING id`, getWorkerPrisma());
  if (!claim.length) {
    const existing = await withTenant(context, tx => tx.$queryRaw<{ status: string; result: T }[]>`SELECT status,result FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${idempotencyKey}`, getWorkerPrisma());
    if (existing[0]?.status === 'accepted') return existing[0].result;
    throw new UncertainDispatchError();
  }
  try {
    const result = await send();
    // An open intent already has a result only when its contact was erased during the send (contact-erasure.ts): that stays empty.
    await withTenant(context, tx => tx.$executeRaw`UPDATE outbound_intents SET status='accepted',result=COALESCE(result,${JSON.stringify(result)}::jsonb),updated_at=NOW() WHERE id=${claim[0].id}::uuid`, getWorkerPrisma());
    return result;
  } catch (error) {
    const rejected = (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) || refusedBeforeProvider(error);
    await withTenant(context, tx => tx.$executeRaw`UPDATE outbound_intents SET status=${rejected ? 'failed' : 'unknown'},last_error=${rejected ? (options.retryLimited?.(error) ? REFUSED_FOR_LIMIT : refusedBeforeProvider(error) ? REFUSED_BEFORE_SENDING : 'Provider rejected the request') : 'Provider outcome uncertain'},updated_at=NOW() WHERE id=${claim[0].id}::uuid`, getWorkerPrisma());
    if (!rejected) throw new UncertainDispatchError();
    throw error;
  }
}

/**
 * dispatchOnce for a caller that shows the error to a person (an inbox, public API or campaign test send). Recording the
 * intent can fail after the message was sent, and that database error would read as "not sent, try again": anything but
 * the provider's own refusal or a refusal before the provider is an unclear send. The database text is dropped, never logged.
 */
export async function dispatchOnceOrUncertain<T>(accountId: string, key: string, send: () => Promise<T>): Promise<T> {
  try {
    return await dispatchOnce(accountId, key, send);
  } catch (error) {
    if (error instanceof UncertainDispatchError || error instanceof MetaApiError || refusedBeforeProvider(error)) throw error;
    throw new UncertainDispatchError();
  }
}
