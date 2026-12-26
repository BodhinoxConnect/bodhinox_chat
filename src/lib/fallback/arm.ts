// v2.3-d: for a flow step, a store rule and an order message, just after their WhatsApp send. A campaign arms nothing ahead (./trigger).
//
// Neither function throws: the WhatsApp send is done, and an error here must not make its caller think otherwise. Without the row no backup goes.
import type { TenantTransaction } from '@/lib/db/tenant';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { mayFallBack } from './codes';
import { sendFallbackEnabled } from './flag';
import type { FallbackRule, FallbackValues } from './rule';
import { fallbackTx } from './settle';
import { insertFallback, type FallbackSource } from './trigger';

/** Nobody could tell whether an earlier try of this message went out, and an admin then chose "Send again" (its send record was retired): the person may
 * have it, so there is no backup for the new try either. A flow's "Replay" gives the step a new number, so there every try of the step counts. Asked
 * once, here: the try that is armed is the last one under its key. */
const earlierUnclear = async (tx: TenantTransaction, plan: FallbackPlan): Promise<boolean> => {
  const key = `${plan.accountId}:${plan.kind === 'flow' ? plan.sourceKey.replace(/\d+:\d+$/, '') : `${plan.sourceKey}#reviewed:`}`;
  return (await tx.$queryRaw<unknown[]>`SELECT 1 FROM outbound_intents WHERE account_id=${plan.accountId}::uuid AND starts_with(idempotency_key, ${key})
    AND strpos(idempotency_key, '#reviewed:') > 0 LIMIT 1`).length > 0;
};

export interface FallbackPlan extends FallbackSource {
  /** Checked when it was saved (checkFallbackRule), with `marketing` as the message is now. */
  rule: FallbackRule;
  /** From resolveFallbackValues. */
  values: FallbackValues;
}

async function quietly(plan: FallbackPlan, work: () => Promise<boolean>): Promise<boolean> {
  if (!sendFallbackEnabled()) return false;
  try { return await work(); } catch (error) {
    console.error('[fallback] not armed', { accountId: plan.accountId, kind: plan.kind, sourceId: plan.sourceId, error: error instanceof Error ? error.name : 'unknown' });
    return false;
  }
}

/** Meta accepted the message: a later "failed" report may start the backup. When that report was faster than this call, it starts now. */
export function armFallback(plan: FallbackPlan, providerMessageId: string): Promise<boolean> {
  return quietly(plan, () => fallbackTx(plan.accountId, async (tx) => {
    if (await earlierUnclear(tx, plan)) return false;
    // Under the lock that a delivery report takes: it is recorded either before this, and is read here, or after it, and finds the armed row.
    const [message] = await tx.$queryRaw<{ status: string | null; code: number | null; reached: boolean }[]>`SELECT status, error_code AS code, delivered_at IS NOT NULL OR read_at IS NOT NULL AS reached
      FROM messages WHERE account_id=${plan.accountId}::uuid AND message_id=${providerMessageId} ORDER BY id LIMIT 1 FOR UPDATE`;
    // Not stored: nobody could tell later whether it was delivered.
    if (!message || message.reached || message.status === 'delivered' || message.status === 'read') return false;
    if (message.status !== 'failed') return insertFallback(tx, plan, { providerMessageId, rule: plan.rule, values: plan.values, failure: null });
    return mayFallBack(message.code, plan.rule) && insertFallback(tx, plan, { providerMessageId, rule: plan.rule, values: plan.values, failure: { code: message.code, at: new Date() } });
  }));
}

/** Meta refused the message at once. Only its own clear answer counts: an unclear outcome, a refusal of ours or any other error starts nothing. True
 * when a backup waits: the caller then goes on as after a normal send. */
export function fallBackOnRefusal(plan: FallbackPlan, error: unknown): Promise<boolean> {
  return quietly(plan, async () => {
    if (!(error instanceof MetaApiError) || error.httpStatus < 400 || error.httpStatus >= 500 || !mayFallBack(error.code, plan.rule)) return false;
    const failure = { code: error.code, at: new Date() };
    return fallbackTx(plan.accountId, async (tx) => !(await earlierUnclear(tx, plan)) && insertFallback(tx, plan, { providerMessageId: null, rule: plan.rule, values: plan.values, failure }));
  });
}
