// Incoming webhook links: what the public route does with one post. The receipt and its job are committed together
// before the route answers 202; the posted body is mapped in memory and never stored or logged.
import { randomUUID } from 'node:crypto';

import { digest } from '@/lib/api/v1/start-flow';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { assertLiveEffects } from '@/lib/runtime/dry-run-guard';
import { HOOK_JOB } from './config';
import { extractFields, type HookMapping } from './mapping';
import { hashHookToken } from './token';

export interface ResolvedHook { hookId: string; accountId: string; hourlyCap: number }

/** The enabled link a token names, or null. */
export async function resolveHookByToken(token: string): Promise<ResolvedHook | null> {
  const rows = await getWorkerPrisma().$queryRaw<{ hook_id: string; account_id: string; hourly_cap: number }[]>`
    SELECT hook_id::text AS hook_id, account_id::text AS account_id, hourly_cap FROM resolve_incoming_hook(${hashHookToken(token)})`;
  return rows[0] ? { hookId: rows[0].hook_id, accountId: rows[0].account_id, hourlyCap: rows[0].hourly_cap } : null;
}

export type HookPostResult = { kind: 'accepted'; id: string } | { kind: 'duplicate' } | { kind: 'no_phone' } | { kind: 'gone' };

/**
 * Records one post. The dedupe key is the Idempotency-Key header, else the mapped duplicate-check value, else random.
 * A post without a usable phone gets a 'skipped' receipt under a random key: it never claims the caller's key, so
 * the same submission can be posted again once the mapping or the number is fixed. A repeat of a post that settled as
 * failed or skipped is taken again on the same receipt, but only while no send was ever claimed for it.
 */
export async function receiveHookPost(input: {
  hookId: string; accountId: string; body: Record<string, unknown>; idempotencyKey: string | null;
}): Promise<HookPostResult> {
  assertLiveEffects('job');
  const { accountId, hookId } = input;
  return withTenant({ accountId, role: 'owner' }, async (tx): Promise<HookPostResult> => {
    const [hook] = await tx.$queryRaw<{ mapping: HookMapping; default_country_code: string | null }[]>`
      SELECT mapping, default_country_code FROM incoming_hooks
      WHERE account_id=${accountId}::uuid AND id=${hookId}::uuid AND enabled`;
    if (!hook) return { kind: 'gone' };
    const { consent, dedupe, ...fields } = extractFields(hook.mapping, input.body, hook.default_country_code);
    const random = `r:${randomUUID().replaceAll('-', '')}`;
    let id = randomUUID();
    if (!fields.phone) {
      await tx.$executeRaw`INSERT INTO incoming_hook_receipts(id,account_id,hook_id,dedupe_key,status,reason,consent,settled_at)
        VALUES(${id}::uuid,${accountId}::uuid,${hookId}::uuid,${random},'skipped','no_phone',${consent},now())`;
    } else {
      const key = input.idempotencyKey ? `h:${digest(input.idempotencyKey)}` : dedupe ? `f:${digest(dedupe)}` : random;
      const inserted = await tx.$executeRaw`INSERT INTO incoming_hook_receipts(id,account_id,hook_id,dedupe_key,fields,consent)
        VALUES(${id}::uuid,${accountId}::uuid,${hookId}::uuid,${key},${JSON.stringify(fields)}::jsonb,${consent})
        ON CONFLICT (account_id, hook_id, dedupe_key) DO NOTHING`;
      let jobKey = `hook-in:${id}`;
      if (!inserted) {
        // The row lock lets one of two repeats through: the second then reads 'received'.
        const [again] = await tx.$queryRaw<{ id: string }[]>`
          UPDATE incoming_hook_receipts r SET status='received', reason=NULL, settled_at=NULL, contact_id=NULL, received_at=now(),
            fields=${JSON.stringify(fields)}::jsonb, consent=${consent}
          WHERE r.account_id=${accountId}::uuid AND r.hook_id=${hookId}::uuid AND r.dedupe_key=${key}
            AND r.status IN ('failed','skipped')
            AND NOT EXISTS (SELECT 1 FROM outbound_intents i WHERE i.account_id=r.account_id
              AND i.idempotency_key = r.account_id::text || ':hook:' || r.id::text)
          RETURNING r.id::text AS id`;
        if (!again) return { kind: 'duplicate' };
        id = again.id as typeof id;
        jobKey = `hook-in:${id}:${randomUUID()}`;
      }
      // Inserted directly, like the other durable job writers; the payload is the receipt id only.
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
        VALUES(${HOOK_JOB},${accountId}::uuid,${JSON.stringify({ receiptId: id })}::jsonb,${jobKey},5)
        ON CONFLICT(dedupe_key) DO NOTHING`;
    }
    // To the minute is enough for "last received", and a burst does not rewrite one row hundreds of times.
    await tx.$executeRaw`UPDATE incoming_hooks SET last_received_at=now()
      WHERE account_id=${accountId}::uuid AND id=${hookId}::uuid
        AND (last_received_at IS NULL OR last_received_at < now() - interval '1 minute')`;
    return fields.phone ? { kind: 'accepted', id } : { kind: 'no_phone' };
  }, getWorkerPrisma());
}
