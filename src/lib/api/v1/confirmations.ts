// Backlog 290: the two steps of a send by an API key with an access level. POST .../prepare shows what would be sent and answers a
// random confirmation; the send itself needs it. A key without a level may use both steps too, but does not have to.
//
// The value is stored as a digest only. The request (route, id and body) and what it was shown with (template, number, people) are
// stored as digests made with the value itself, so a row cannot be used to guess a number or a text. It is bound to the account, the
// key and the request, lasts CONFIRMATION_MINUTES and is used once:
// - a campaign takes it in the transaction that queues the campaign, and keeps the answer on the row;
// - a message is sent under an outbound intent named after it (dispatchOnce), whose unique key is the single use.
// A repeat of a used value gets the first answer or a refusal, never a second send.
import { createHash, randomBytes } from 'node:crypto';

import type { ApiKeyContext } from '@/lib/auth/api-context';
import { apiKeyLevelsEnabled } from '@/lib/api-keys/flag';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnceOrUncertain, UncertainDispatchError } from '@/lib/jobs/dispatch';
import { SendMessageError } from '@/lib/whatsapp/send-message';
import { refusedUnsent } from './conversation-send';
import { ApiError, badRequest } from './respond';

export const CONFIRMATION_MINUTES = 10;
export type ConfirmationKind = 'message' | 'conversation_message' | 'campaign';

export interface Confirmation {
  id: string;
  token: string;
  /** Digest of what the preview showed; compare with sameState. */
  state: string;
  /** The answer of the campaign it already started. */
  result: Record<string, unknown> | null;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** JSON with sorted keys: the same request serialised differently is the same request. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item) ?? 'null';
}

function bindingOf(token: string, kind: ConfirmationKind, target: string, body: Record<string, unknown>): string {
  const request = { ...body };
  delete request.confirmation;
  return sha256(`${token}:${kind}:${target}:${canonical(request)}`);
}
const stateOf = (token: string, state: unknown) => sha256(`${token}:state:${canonical(state)}`);

const invalid = (message: string) => new ApiError('confirmation_invalid', message, 409);
/** A used row is deleted after a while (data-retention.ts), so an unknown value may be one that did send. */
const unknownOrExpired = () => invalid('This confirmation is unknown or expired. If it was used before, its message or campaign may have been sent: check that first, then prepare it again.');
const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** 404 while the switch is off, except for a key that has a level: it could not send at all without this step. */
export function requirePrepareOn(ctx: ApiKeyContext): void {
  if (!ctx.accessLevel && !apiKeyLevelsEnabled()) throw new ApiError('not_found', 'Not found', 404);
}

/** Stores a confirmation for this request and returns what the caller needs for the second step. */
export async function issueConfirmation(ctx: ApiKeyContext, kind: ConfirmationKind, target: string, body: Record<string, unknown>, state: unknown) {
  const token = `confirm_${randomBytes(24).toString('base64url')}`;
  const [row] = await worker(ctx.accountId, (tx) => tx.$queryRaw<{ expires_at: Date }[]>`
    INSERT INTO api_send_confirmations(account_id,api_key_id,kind,token_hash,binding,state,expires_at)
    VALUES(${ctx.accountId}::uuid,${ctx.keyId}::uuid,${kind},${sha256(token)},${bindingOf(token, kind, target, body)},${stateOf(token, state)},
      now() + make_interval(mins => ${CONFIRMATION_MINUTES}::int)) RETURNING expires_at`);
  return { confirmation: token, expires_at: row.expires_at.toISOString() };
}

/**
 * The confirmation a send request carries. Null without one for a key that needs none; a key with a level is refused. Another
 * account's or key's value reads as unknown.
 */
export async function takeConfirmation(ctx: ApiKeyContext, kind: ConfirmationKind, target: string, body: Record<string, unknown>): Promise<Confirmation | null> {
  // Switch off and no level: the field is unknown and ignored, as before.
  const token = ctx.accessLevel || apiKeyLevelsEnabled() ? body.confirmation : null;
  if (token === undefined || token === null) {
    if (!ctx.accessLevel) return null;
    throw new ApiError('confirmation_required',
      "Nothing was sent. This API key needs two steps: POST the same body to this path with /prepare at the end, show the preview to a person, then send it again with the 'confirmation' it returned.", 409);
  }
  if (typeof token !== 'string') throw badRequest("'confirmation' must be a string");
  const [row] = await worker(ctx.accountId, (tx) => tx.$queryRaw<(Omit<Confirmation, 'token'> & { binding: string; live: boolean; used: boolean })[]>`
    SELECT id::text AS id, binding, state, result, expires_at > now() AS live, used_at IS NOT NULL AS used FROM api_send_confirmations
    WHERE account_id=${ctx.accountId}::uuid AND api_key_id=${ctx.keyId}::uuid AND kind=${kind} AND token_hash=${sha256(token)}`);
  if (!row) throw unknownOrExpired();
  if (row.binding !== bindingOf(token, kind, target, body))
    throw invalid('Nothing was sent by this request: it differs from the one that was prepared. Prepare the new one.');
  if (!row.live && !row.result) {
    throw row.used ? alreadyUsed() : unknownOrExpired();
  }
  return { id: row.id, token, state: row.state, result: row.result };
}

export const alreadyUsed = () =>
  new ApiError('confirmation_used', 'This confirmation was already used. Check whether the message arrived before preparing it again.', 409);

/** 409 when the template, number or people are no longer those of the preview. */
export function assertSameState(confirmation: Confirmation, state: unknown): void {
  if (stateOf(confirmation.token, state) !== confirmation.state)
    throw new ApiError('preview_changed', 'Nothing was sent: the template, the sending number or the people changed since the preview. Prepare it again.', 409);
}

/** Uses the confirmation inside the caller's transaction; of two at once the second waits here and is refused. */
export async function claimConfirmation(tx: TenantTransaction, accountId: string, id: string): Promise<void> {
  const claimed = await tx.$executeRaw`UPDATE api_send_confirmations SET used_at=now()
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND used_at IS NULL AND expires_at > now()`;
  if (!claimed) throw alreadyUsed();
}

export async function keepConfirmationResult(tx: TenantTransaction, accountId: string, id: string, result: Record<string, unknown>): Promise<void> {
  await tx.$executeRaw`UPDATE api_send_confirmations SET result=${JSON.stringify(result)}::jsonb WHERE account_id=${accountId}::uuid AND id=${id}::uuid`;
}

/** For a message: notes the use. The intent of the send, not this, is what stops a second one. */
export async function markConfirmationUsed(accountId: string, id: string): Promise<void> {
  await worker(accountId, (tx) => tx.$executeRaw`UPDATE api_send_confirmations SET used_at=COALESCE(used_at,now())
    WHERE account_id=${accountId}::uuid AND id=${id}::uuid`);
}

type Outcome<T> = { sent: T } | { refused: { code: string; status: number; message: string } };

/**
 * Runs `send` (its own checks included) once per confirmation. A repeat gets the stored answer; an unclear one is never sent again.
 * `send` calls `asking` right before Meta is asked: an error without it is a refusal, whatever its status.
 */
export async function sendConfirmed<T>(accountId: string, confirmation: Confirmation, send: (asking: () => void) => Promise<T>): Promise<T> {
  await markConfirmationUsed(accountId, confirmation.id);
  let outcome: Outcome<T>;
  let mine = false, asked = false;
  try {
    outcome = await dispatchOnceOrUncertain<Outcome<T>>(accountId, `api_confirm:${confirmation.id}`, async () => {
      mine = true;
      try {
        return { sent: await send(() => { asked = true; }) };
      } catch (error) {
        // Refused before Meta, or by Meta for certain: the answer a repeat gets too. Anything else may have been delivered.
        if (error instanceof ApiError) return { refused: { code: error.code, status: error.status, message: error.message } };
        if (!asked || (error instanceof SendMessageError && error.metaCode !== null)) return { refused: refusedUnsent(error) };
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof UncertainDispatchError)
      throw new SendMessageError('delivery_uncertain', 'This message may have been delivered; check the conversation before sending again', mine ? 502 : 409);
    throw error;
  }
  if (!outcome) throw alreadyUsed();
  if ('refused' in outcome) throw new SendMessageError(outcome.refused.code, outcome.refused.message, outcome.refused.status);
  // Its answer was erased with the contact, or a person settled it under Needs review.
  if (!('sent' in outcome)) throw alreadyUsed();
  return outcome.sent;
}
