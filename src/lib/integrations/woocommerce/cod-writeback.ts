import { createHmac } from 'node:crypto';

import { codFollowupEnabled, codFollowupSettingsTx, codQuestionTx, setCodTagTx, staffConfirmedCod } from '@/lib/commerce/cod-followup-rules';
import { worker } from '@/lib/commerce/order-followup';
import { safeFetch, type SafeFetchResult } from '@/lib/webhooks/safe-fetch';
import { isWooOnHold, wooCodConfirmEnabled, type CodDeclinedStatus } from './cod';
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
 *
 * v3.1-f (job commerce.store_cod_cancel): the same message with the answer 'unanswered' asks the store to cancel an order whose
 * buyer never confirmed it, unless the order was changed there since the question. It needs plugin 1.4.0; an older one refuses the word, which is final here.
 */

/** Keeps this signature apart from order webhooks and cart snapshots, which use the same secret. */
export const WOO_COD_SIGNATURE_PREFIX = 'bodhinox-cod-v1\n';

export const signCodAnswer = (body: string, secret: string): string =>
  createHmac('sha256', secret).update(WOO_COD_SIGNATURE_PREFIX + body).digest('base64');

/** The plugin's route, in the form that works without pretty permalinks. */
export const codAnswerUrl = (storeUrl: string): string => `${storeUrl}/?rest_route=/bodhinox/v1/cod-answer`;

export function codAnswerBody(input: { orderId: string; answer: 'confirmed' | 'declined' | 'unanswered'; declinedStatus: CodDeclinedStatus | null;
  /** The plugin keeps the status of an order changed after this: when the buyer answered (unanswered: when the buyer was asked);
   * null (not known) never changes a status. */
  answeredAt: Date | null; now: Date }): string {
  const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
  return JSON.stringify({
    v: 1, type: 'cod_answer', sent_at: seconds(input.now), answered_at: input.answeredAt && seconds(input.answeredAt), order_id: input.orderId, answer: input.answer,
    set_status: input.answer === 'unanswered' ? 'cancelled' : input.answer === 'declined' ? input.declinedStatus : null,
  });
}

export type CodAnswerFailure = 'store_unreachable' | 'store_redirected' | 'signature_refused' | 'plugin_missing' | 'order_not_found'
  | 'store_blocked' | 'store_bad_answer' | 'store_disconnected'
  /** v3.1-f, for a cancel only: the plugin does not know 'unanswered' yet; the buyer confirmed after all, so nothing was sent; or
   * the workspace turned the cancel off, staff confirmed the order, or it was paid or moved on. */
  | 'plugin_outdated' | 'customer_confirmed' | 'cancel_withdrawn';

/** What the store's answer means. status_kept: saved as a note, the status left alone. `final`: trying again cannot help. `invalidIsFinal`: the message
 * uses a word that plugins before 1.4.0 refuse. */
export function classifyCodAnswer(result: SafeFetchResult, opts: { invalidIsFinal?: boolean } = {}): 'saved' | 'status_kept' | { code: CodAnswerFailure; final: boolean } {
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
  if (status === 400 && answer?.code === 'bodhinox_invalid' && opts.invalidIsFinal) return { code: 'plugin_outdated', final: true };
  return retry('store_bad_answer');
}

/** The order's own store, or null: an order row can never point the write at another workspace's store. */
async function orderStore(accountId: string, order: { external_id: string | null; external_store_id: string | null }) {
  const storeId = order.external_store_id ?? '';
  const ref = /^(.+):(\d{1,20})$/.exec(order.external_id ?? '');
  const store = ref && ref[1] === storeId ? await resolveWooStore(storeId) : null;
  return ref && store && store.accountId === accountId ? { store, wooOrderId: ref[2] } : null;
}

/** One signed POST to our plugin on the store. */
const postCodAnswer = (store: { storeUrl: string; secret: string }, body: string): Promise<SafeFetchResult> => safeFetch(codAnswerUrl(store.storeUrl), {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)), Accept: 'application/json',
    'X-Bodhinox-Signature': signCodAnswer(body, store.secret),
  },
  body,
}, { timeoutMs: 10_000, maxBytes: 16 * 1024 });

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

  const target = await orderStore(accountId, order);
  if (!target) return fail('store_disconnected');

  const body = codAnswerBody({ orderId: target.wooOrderId, answer, declinedStatus: order.declined_status, answeredAt: order.answered_at, now });
  const outcome = classifyCodAnswer(await postCodAnswer(target.store, body));
  if (outcome === 'saved' || outcome === 'status_kept') {
    await record('store_answer_saved', outcome === 'status_kept' ? outcome : null);
    return outcome;
  }
  if (outcome.final || meta.attempts >= meta.maxAttempts) return fail(outcome.code);
  throw new Error(outcome.code); // the job's backoff tries again
}

/**
 * v3.1-f: asks the store to cancel an order whose buyer never confirmed it (queued with the cod_auto_cancel_requested event). An
 * answer that came since wins: nothing is sent and staff see why. Our copy of the order is moved only by the store's own webhook.
 */
export async function handleStoreCodCancelJob(
  accountId: string, payload: { orderId: string }, meta: { attempts: number; maxAttempts: number }, now = new Date(),
): Promise<'saved' | 'status_kept' | CodAnswerFailure | null> {
  if (!wooCodConfirmEnabled() || !codFollowupEnabled()) return null;
  const { orderId } = payload;
  const { order, settings, question } = await worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ external_id: string | null; external_store_id: string | null; source: string; status: string;
      external_status: string | null; paid_at: Date | null; tags: string[]; cod_confirmation: string | null; requested_at: Date | null; late_yes: boolean }[]>`
    SELECT o.external_id, o.external_store_id, o.source, o.status, o.external_status, o.paid_at, o.tags, o.cod_confirmation,
      (SELECT max(e.created_at) FROM order_events e WHERE e.account_id=o.account_id AND e.order_id=o.id AND e.kind='cod_auto_cancel_requested') AS requested_at,
      EXISTS (SELECT 1 FROM order_events e WHERE e.account_id=o.account_id AND e.order_id=o.id AND e.kind='cod_late_answer' AND e.detail='yes') AS late_yes
    FROM orders o WHERE o.account_id=${accountId}::uuid AND o.id=${orderId}::uuid AND o.source='woocommerce'
      AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.account_id=o.account_id AND e.order_id=o.id
        AND e.kind IN ('store_cancel_saved','store_cancel_failed'))`;
    return { order: row, settings: await codFollowupSettingsTx(tx, accountId), question: await codQuestionTx(tx, accountId, orderId) };
  });
  if (!order?.requested_at) return null;

  const record = (kind: 'store_cancel_saved' | 'store_cancel_failed', detail: CodAnswerFailure | 'status_kept' | null, cancelled = false) =>
    worker(accountId, async (tx) => {
      await tx.$executeRaw`INSERT INTO order_events(account_id,order_id,kind,detail,actor)
        SELECT ${accountId}::uuid,${orderId}::uuid,${kind},${detail},'system'
        WHERE NOT EXISTS (SELECT 1 FROM order_events WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND kind=${kind})`;
      if (cancelled) await setCodTagTx(tx, accountId, orderId, 'cod_cancelled');
    });
  const fail = async (code: CodAnswerFailure) => {
    console.warn('[store-cod-cancel] not saved', { accountId, orderId, code });
    await record('store_cancel_failed', code);
    return code;
  };
  if (order.cod_confirmation !== 'pending' || order.late_yes) return fail('customer_confirmed');
  // Tries can be hours apart. Already cancelled here: an earlier try may have done it, so the store is asked how it ended.
  const waiting = ['new', 'confirmed', 'cancelled'].includes(order.status) || isWooOnHold(order);
  if (!settings?.enabled || !settings.autoCancel || order.paid_at || !waiting || staffConfirmedCod(order) || question?.storeConfirmed) return fail('cancel_withdrawn');
  const target = await orderStore(accountId, order);
  if (!target) return fail('store_disconnected');

  const body = codAnswerBody({ orderId: target.wooOrderId, answer: 'unanswered', declinedStatus: null, answeredAt: question?.askedAt ?? null, now });
  const outcome = classifyCodAnswer(await postCodAnswer(target.store, body), { invalidIsFinal: true });
  if (outcome === 'saved' || outcome === 'status_kept') {
    await record('store_cancel_saved', outcome === 'status_kept' ? outcome : null, outcome === 'saved');
    return outcome;
  }
  if (outcome.final || meta.attempts >= meta.maxAttempts) return fail(outcome.code);
  throw new Error(outcome.code); // the job's backoff tries again
}
