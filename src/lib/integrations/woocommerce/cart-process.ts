import { createHash } from 'node:crypto';

import { stopFollowupsTx } from '@/lib/commerce/event-followups';
import { minimiseCommercePayload, recordCommerceEvent } from '@/lib/commerce/event-rules';
import { claimWebhookReceipt, markWebhookReceiptProcessed, receiptDedupeKey } from '@/lib/commerce/webhook-receipts';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { earliestStoreTime } from '../store-date';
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
 *  200 { status }: 'ok' (ping, nothing stored), 'duplicate' (same body again), 'stopped' (emptied, ordered, box unticked or no
 *      usable phone: a waiting reminder is skipped, no contact is made), 'skipped' (no reminder set up: nothing is
 *      stored), 'received' (event and its job recorded) or 'updated' (a still waiting event got the newer cart)
 * One person gets one series at a time: a new cart replaces the same contact's older ones ('newer_cart'), and from the
 * fourth cart in 24 hours no reminder is sent ('cart_limit').
 * A stop is remembered by its token, so a snapshot that arrives after it starts nothing.
 * The box on the checkout is the marketing consent, so only a ticked snapshot ever becomes an event.
 * Nothing here logs the body, the phone, the token or the secret.
 */

/** Carts of one contact within 24 hours that may still get reminders. */
const CARTS_PER_DAY = 3;

/** One series per contact. `tx` is the worker transaction that just recorded `eventId`. */
async function keepNewestCart(tx: TenantTransaction, accountId: string, contactId: string, eventId: string): Promise<void> {
  // Two carts of one person at the same moment wait for each other here.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`woo-cart-contact:${accountId}:${contactId}`}, 0))`;
  const carts = await tx.$queryRaw<{ id: string; recent: boolean }[]>`
    SELECT id, created_at > now() - interval '24 hours' AS recent FROM commerce_events
    WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND source='woocommerce' AND event='checkout_abandoned'
      AND created_at > now() - interval '30 days'`; // a whole series takes at most 21 days
  if (carts.filter((c) => c.recent).length > CARTS_PER_DAY) {
    await tx.$executeRaw`UPDATE commerce_events SET status='skipped',reason='cart_limit'
      WHERE id=${eventId}::uuid AND account_id=${accountId}::uuid AND status='scheduled' AND reason IS NULL`;
    return;
  }
  await tx.$executeRaw`UPDATE commerce_events SET status='skipped',reason='newer_cart'
    WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND source='woocommerce' AND event='checkout_abandoned'
      AND id<>${eventId}::uuid AND status='scheduled' AND reason IS NULL`;
  await stopFollowupsTx(tx, accountId, carts.map((c) => c.id).filter((id) => id !== eventId), 'newer_cart');
}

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
      // A stop and a snapshot of the same cart run one after the other.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`woo-cart:${storeId}:${token}`}, 0))`;
      const stopId = `${storeId}:cart-stop:${token}`;
      let outcome: 'stopped' | 'skipped' | 'received' | 'updated';
      if (!event) {
        outcome = 'stopped';
        const [known] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce_events
          WHERE account_id=${accountId}::uuid AND dedupe_key=${wooCartDedupeKey(storeId, token)} FOR UPDATE`;
        if (known) {
          await tx.$executeRaw`UPDATE commerce_events SET status='skipped',reason=${stopReason}
            WHERE id=${known.id}::uuid AND account_id=${accountId}::uuid AND status='scheduled' AND reason IS NULL`;
          await stopFollowupsTx(tx, accountId, [known.id], stopReason!);
          // The yes of this cart is over for every marketing message. The plugin reports an unticked box as 'emptied', the same
          // as an emptied cart, so both end it, from the moment the message came. An order ('ordered') leaves the yes alone.
          const endedAt = type === 'emptied' ? new Date() : type === 'cart' && !cart.consent ? new Date(sentAt * 1000) : null;
          if (endedAt) await tx.$executeRaw`UPDATE commerce_events SET marketing_consent=false,
              payload=payload || jsonb_build_object('consent_at', ${earliestStoreTime(endedAt)}::text)
            WHERE id=${known.id}::uuid AND account_id=${accountId}::uuid AND marketing_consent`;
        }
        // Kept longer than a snapshot stays fresh. A missing phone is no withdrawal, so it is not remembered.
        if (stopReason !== 'no_phone') {
          const stop = await claimWebhookReceipt(tx, { provider: 'woocommerce', receiptId: stopId, payload: { store_id: storeId, type: 'stop' } });
          await markWebhookReceiptProcessed(tx, stop.id);
        }
      } else if ((await tx.$queryRaw<{ id: string }[]>`SELECT id FROM webhook_receipts WHERE dedupe_key=${receiptDedupeKey('woocommerce', stopId)}`).length) {
        outcome = 'stopped';
      } else {
        const rule = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce_event_rules
          WHERE account_id=${accountId}::uuid AND source='woocommerce' AND event='checkout_abandoned' AND enabled`;
        if (!rule.length) outcome = 'skipped';
        else {
          const result = await recordCommerceEvent(tx, event);
          outcome = result.duplicate ? 'updated' : 'received';
          if (!result.duplicate && result.contactId) await keepNewestCart(tx, accountId, result.contactId, result.eventId);
          // Only an event still waiting takes the newer cart, and never an older snapshot that arrives late.
          if (result.duplicate) {
            await tx.$executeRaw`UPDATE commerce_events SET payload=${JSON.stringify(minimiseCommercePayload(event.payload, event.name))}::jsonb
                || jsonb_build_object('consent_at', payload->'consent_at')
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
