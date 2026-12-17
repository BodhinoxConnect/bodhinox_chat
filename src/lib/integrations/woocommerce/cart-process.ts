import { createHash } from 'node:crypto';

import { stopFollowupsTx } from '@/lib/commerce/event-followups';
import { minimiseCommercePayload, recordCommerceEvent } from '@/lib/commerce/event-rules';
import { claimWebhookReceipt, markWebhookReceiptProcessed } from '@/lib/commerce/webhook-receipts';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { isFreshCart, parseWooCart, pinnedRecoveryUrl, wooCartDedupeKey, wooCartEventInput, wooCartStopReason, type WooCartMessage } from './cart';
import { WOO_CART_SIGNATURE_PREFIX } from './cart-config';
import type { WooWebhookResult } from './process';
import { isWellFormedWooSignature, verifyWooSignature } from './signature';
import { resolveWooStore, wooStoreExists } from './stores';

/**
 * One cart snapshot from the WordPress plugin, end to end:
 *  401 the X-Bodhinox-Signature header is missing or malformed (before any database work), or does not verify over
 *      "bodhinox-cart-v1\n" + the raw body with the store's webhook secret; or sent_at is over an hour away (code 'stale')
 *  404 unknown store, or a store disconnected while this ran (everything rolls back, as in process.ts)
 *  400 a body we cannot read, or a recovery link that is not on the store's own host (code 'recovery_url_invalid')
 *  200 { status }: 'ok' (ping, nothing stored), 'duplicate' (same body again), 'stopped' (emptied, box unticked or no
 *      usable phone: a waiting reminder is skipped, no contact is made), 'skipped' (no reminder set up: nothing is
 *      stored), 'received' (event and its job recorded) or 'updated' (a still waiting event got the newer cart)
 * The box on the checkout is the marketing consent, so only a ticked snapshot ever becomes an event.
 * Nothing here logs the body, the phone, the token or the secret.
 */

/** Thrown inside the transaction to roll it back when the store is gone. */
class WooStoreGone extends Error {}

const bad = (status: number, error: string, code?: string): WooWebhookResult => ({ status, body: code ? { error, code } : { error } });

export async function processWooCart(input: { storeId: string; rawBody: string; headers: Headers }): Promise<WooWebhookResult> {
  const signature = input.headers.get('x-bodhinox-signature');
  if (!isWellFormedWooSignature(signature)) return bad(401, 'Invalid signature');
  const store = await resolveWooStore(input.storeId);
  if (!store) return bad(404, 'Unknown store');
  if (!verifyWooSignature(WOO_CART_SIGNATURE_PREFIX + input.rawBody, signature, store.secret)) return bad(401, 'Invalid signature');

  let cart: WooCartMessage | { error: string };
  try {
    cart = parseWooCart(JSON.parse(input.rawBody));
  } catch {
    cart = { error: 'json_invalid' };
  }
  if ('error' in cart) return bad(400, 'Invalid payload', cart.error);
  if (!isFreshCart(cart.sentAt)) return bad(401, 'Stale request', 'stale');
  if (cart.type === 'ping') return { status: 200, body: { status: 'ok' } };

  const { accountId, storeId } = store;
  const stopReason = wooCartStopReason(cart);
  const recoveryUrl = stopReason ? null : pinnedRecoveryUrl(cart.recoveryUrl, store.storeUrl);
  if (!stopReason && !recoveryUrl) return bad(400, 'Invalid payload', 'recovery_url_invalid');
  const event = recoveryUrl ? wooCartEventInput(store, cart, recoveryUrl) : null;
  const { type, token, sentAt } = cart;

  try {
    const status = await withTenant({ accountId, role: 'owner' }, async (tx) => {
      const receipt = await claimWebhookReceipt(tx, {
        provider: 'woocommerce',
        receiptId: `${storeId}:cart:sha256-${createHash('sha256').update(input.rawBody).digest('hex')}`,
        payload: { store_id: storeId, type },
      });
      if (receipt.duplicate) return 'duplicate';
      let outcome: 'stopped' | 'skipped' | 'received' | 'updated';
      if (!event) {
        outcome = 'stopped';
        const [known] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce_events
          WHERE account_id=${accountId}::uuid AND dedupe_key=${wooCartDedupeKey(storeId, token)} FOR UPDATE`;
        if (known) {
          await tx.$executeRaw`UPDATE commerce_events SET status='skipped',reason=${stopReason}
            WHERE id=${known.id}::uuid AND account_id=${accountId}::uuid AND status='scheduled' AND reason IS NULL`;
          await stopFollowupsTx(tx, accountId, known.id, stopReason!);
        }
      } else {
        const rule = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce_event_rules
          WHERE account_id=${accountId}::uuid AND source='woocommerce' AND event='checkout_abandoned' AND enabled`;
        if (!rule.length) outcome = 'skipped';
        else {
          const result = await recordCommerceEvent(tx, event);
          outcome = result.duplicate ? 'updated' : 'received';
          // Only an event still waiting takes the newer cart, and never an older snapshot that arrives late.
          if (result.duplicate) {
            await tx.$executeRaw`UPDATE commerce_events SET payload=${JSON.stringify(minimiseCommercePayload(event.payload, event.name))}::jsonb
              WHERE id=${result.eventId}::uuid AND account_id=${accountId}::uuid AND status='scheduled' AND reason IS NULL
                AND COALESCE((payload->>'cart_seen_at')::bigint,0) <= ${sentAt}`;
          }
        }
      }
      // As in process.ts: no event may outlive a disconnect that committed while this ran.
      if (!(await wooStoreExists(tx, accountId, storeId))) throw new WooStoreGone();
      await markWebhookReceiptProcessed(tx, receipt.id);
      return outcome;
    }, getWorkerPrisma());
    return { status: 200, body: { status } };
  } catch (err) {
    if (err instanceof WooStoreGone) return bad(404, 'Unknown store');
    throw err;
  }
}
