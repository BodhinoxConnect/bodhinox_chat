import { createHmac } from 'node:crypto';

import { worker } from '@/lib/commerce/order-followup';
import { safeFetch, type SafeFetchResult } from '@/lib/webhooks/safe-fetch';
import { wooCodConfirmEnabled, type CodDeclinedStatus } from './cod';
import { resolveWooStore } from './stores';

/**
 * Writes the buyer's cash on delivery answer into WooCommerce (v1.4-d, job commerce.store_cod_answer): one signed POST to
 * our WordPress plugin, which adds an order note and, for a cancel, sets the status the admin chose. This can be hours after
 * the answer, so the message says when the buyer answered: the plugin leaves the status alone when the order was changed since
 * or is no longer waiting, and says so (status_kept), which the order's history shows to staff.
 *
 * The address comes only from the stored store row and goes through the SSRF-safe fetch. The message holds the store's own
 * order id and the answer: no name, phone or text. Repeating it is safe (the plugin applies an answer once, and nothing is
 * sent by us to a customer), so a failure is tried again until the job's last attempt. The result is an order event: the
 * order's history then tells staff to update the store by hand. Logs carry ids and codes only.
 */

/** Keeps this signature apart from order webhooks and cart snapshots, which use the same secret. */
export const WOO_COD_SIGNATURE_PREFIX = 'bodhinox-cod-v1\n';

export const signCodAnswer = (body: string, secret: string): string =>
  createHmac('sha256', secret).update(WOO_COD_SIGNATURE_PREFIX + body).digest('base64');

/** The plugin's route, in the form that works without pretty permalinks. */
export const codAnswerUrl = (storeUrl: string): string => `${storeUrl}/?rest_route=/bodhinox/v1/cod-answer`;

export function codAnswerBody(input: { orderId: string; answer: 'confirmed' | 'declined'; declinedStatus: CodDeclinedStatus | null;
  /** When the buyer answered; null (not known) never changes a status. */
  answeredAt: Date | null; now: Date }): string {
  const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
  return JSON.stringify({
    v: 1, type: 'cod_answer', sent_at: seconds(input.now), answered_at: input.answeredAt && seconds(input.answeredAt), order_id: input.orderId, answer: input.answer,
    set_status: input.answer === 'declined' ? input.declinedStatus : null,
  });
}

export type CodAnswerFailure = 'store_unreachable' | 'store_redirected' | 'signature_refused' | 'plugin_missing' | 'order_not_found'
  | 'store_blocked' | 'store_bad_answer' | 'store_disconnected';

/** What the store's answer means. status_kept: saved as a note, the status left alone. `final`: trying again cannot help. */
export function classifyCodAnswer(result: SafeFetchResult): 'saved' | 'status_kept' | { code: CodAnswerFailure; final: boolean } {
  const retry = (code: CodAnswerFailure) => ({ code, final: false });
  if (!result.ok) {
    return result.error === 'blocked' || result.error === 'invalid_url' ? { code: 'store_blocked', final: true } : retry('store_unreachable');
  }
  const { status } = result;
  let answer: { ok?: unknown; code?: unknown; status_kept?: unknown } | null = null;
  try {
    answer = JSON.parse(result.body);
  } catch {
    // An HTML page (maintenance, a security plugin) is never a success.
  }
  if (status === 200 && answer?.ok === true) return answer.status_kept === true ? 'status_kept' : 'saved';
  if (status >= 500) return retry('store_unreachable');
  if (status >= 300 && status < 400) return retry('store_redirected');
  if (status === 401 || status === 403) return retry('signature_refused');
  if (status === 404 && answer?.code === 'rest_no_route') return retry('plugin_missing');
  if (status === 404 && answer?.code === 'bodhinox_order_not_found') return { code: 'order_not_found', final: true };
  return retry('store_bad_answer');
}

export async function handleStoreCodAnswerJob(
  accountId: string, payload: { orderId: string }, meta: { attempts: number; maxAttempts: number }, now = new Date(),
): Promise<'saved' | 'status_kept' | CodAnswerFailure | null> {
  if (!wooCodConfirmEnabled()) return null;
  const { orderId } = payload;
  const [order] = await worker(accountId, (tx) => tx.$queryRaw<{ external_id: string | null; external_store_id: string | null;
    cod_confirmation: string | null; declined_status: CodDeclinedStatus | null; answered_at: Date | null }[]>`
    SELECT o.external_id, o.external_store_id, o.cod_confirmation, s.cod_declined_status AS declined_status,
      (SELECT max(e.created_at) FROM order_events e WHERE e.account_id=o.account_id AND e.order_id=o.id
        AND e.kind='cod_customer_'||o.cod_confirmation) AS answered_at
    FROM orders o LEFT JOIN woocommerce_stores s ON s.account_id=o.account_id AND s.id::text=o.external_store_id
    WHERE o.account_id=${accountId}::uuid AND o.id=${orderId}::uuid AND o.source='woocommerce'
      AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.account_id=o.account_id AND e.order_id=o.id
        AND e.kind IN ('store_answer_saved','store_answer_failed'))`);
  const answer = order?.cod_confirmation;
  if (!order || (answer !== 'confirmed' && answer !== 'declined')) return null;

  const record = (kind: 'store_answer_saved' | 'store_answer_failed', detail: CodAnswerFailure | 'status_kept' | null) =>
    worker(accountId, (tx) => tx.$executeRaw`INSERT INTO order_events(account_id,order_id,kind,detail,actor)
      SELECT ${accountId}::uuid,${orderId}::uuid,${kind},${detail},'system'
      WHERE NOT EXISTS (SELECT 1 FROM order_events WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND kind=${kind})`);
  const fail = async (code: CodAnswerFailure) => {
    console.warn('[store-cod-answer] not saved', { accountId, orderId, code });
    await record('store_answer_failed', code);
    return code;
  };

  const storeId = order.external_store_id ?? '';
  const ref = /^(.+):(\d{1,20})$/.exec(order.external_id ?? '');
  const store = ref && ref[1] === storeId ? await resolveWooStore(storeId) : null;
  // The store must be this workspace's own: an order row can never point the write at another workspace's store.
  if (!ref || !store || store.accountId !== accountId) return fail('store_disconnected');

  const body = codAnswerBody({ orderId: ref[2], answer, declinedStatus: order.declined_status, answeredAt: order.answered_at, now });
  const outcome = classifyCodAnswer(await safeFetch(codAnswerUrl(store.storeUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)), Accept: 'application/json',
      'X-Bodhinox-Signature': signCodAnswer(body, store.secret),
    },
    body,
  }, { timeoutMs: 10_000, maxBytes: 16 * 1024 }));
  if (outcome === 'saved' || outcome === 'status_kept') {
    await record('store_answer_saved', outcome === 'status_kept' ? outcome : null);
    return outcome;
  }
  if (outcome.final || meta.attempts >= meta.maxAttempts) return fail(outcome.code);
  throw new Error(outcome.code); // the job's backoff tries again
}
