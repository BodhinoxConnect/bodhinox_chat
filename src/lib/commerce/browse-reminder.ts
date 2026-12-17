/**
 * Browse reminders (v1.4-b), the rules and the public side: what a signed-in buyer's product view records and queues. The send is in
 * browse-reminder-jobs.ts (kept apart so the public route stays light).
 *
 * Who gets one: a buyer signed in on the shop (the account cookie), in a store that turned reminders on, who looked at a product
 * and has no cart and no order, opted in to marketing, and had no browse reminder in the last 7 days. Nothing is stored for anyone
 * else. The contact comes only from the cookie's session, the workspace only from the shop's handle.
 *
 * Ledger rule (contact_nudges, shared with later nudges): one row per (kind, subject_key). The unique key has no contact_id, so a
 * subject_key must hold an id that belongs to one contact; then merging two contacts can never collide. A settled row is
 * never sent again, except one an admin cleared for another send in Settings > Needs review.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { BROWSE_LIMITS, browseReminderEnabled } from './browse-reminder-config';
import { marketingConsentRefusal } from './marketing-consent';
import { enforceShopLimit } from './public-shop';
import type { Customer } from './shop-customer';
import { isUuid, StoreError } from './store-settings';

export const BROWSE_REMINDER_JOB = 'commerce.browse_reminder';
export const BROWSE_NUDGE_KIND = 'browse_reminder';

/** The UTC day a view belongs to, 'yyyymmdd'. */
export const browseDay = (now: Date) => now.toISOString().slice(0, 10).replaceAll('-', '');
/** One reminder at most per contact and day. */
export const browseSubjectKey = (contactId: string, day: string) => `${contactId}:${day}`;
export const browseJobKey = (subjectKey: string) => `browse:${subjectKey}`;
export const browseIntentKey = (subjectKey: string) => `browse_reminder:${subjectKey}`;

/** Why this contact may not get marketing, or null. Consent: an explicit WhatsApp opt-in, or an order placed with the offers box ticked. */
export function browseConsentRefusal(contact: { blocked_at: Date | null; opted_out_at: Date | null; opted_in_at: Date | null }, orderOptIn: boolean): string | null {
  return marketingConsentRefusal({ marketing_opt_in: contact.opted_in_at || orderOptIn ? true : null }, contact);
}

export const inBrowseCooldown = (lastAt: Date | null, now: Date) =>
  lastAt !== null && now.getTime() - lastAt.getTime() < BROWSE_LIMITS.cooldownDays * 86_400_000;

export interface BrowseSettingsRow { enabled: boolean; delay: number; template_name: string | null; language: string | null }

export async function loadBrowseSettingsTx(tx: TenantTransaction, accountId: string): Promise<BrowseSettingsRow> {
  const [row] = await tx.$queryRaw<BrowseSettingsRow[]>`
    SELECT browse_reminder_enabled AS enabled, browse_reminder_delay_minutes AS delay, browse_reminder_template_name AS template_name,
      browse_reminder_language AS language
    FROM shop_marketing_settings WHERE account_id=${accountId}::uuid`;
  return row ?? { enabled: false, delay: BROWSE_LIMITS.delayDefault, template_name: null, language: null };
}

/** Queue (or move) a reminder job; `dedupeKey` makes a repeat a no-op. */
export async function queueBrowseReminderTx(tx: TenantTransaction, accountId: string, payload: { contactId: string; key: string }, dedupeKey: string, runAt: Date): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${BROWSE_REMINDER_JOB},${accountId}::uuid,${JSON.stringify({ contactId: payload.contactId, key: payload.key })}::jsonb,${dedupeKey},${runAt})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

const INTENT_KEY = /^browse_reminder:(([0-9a-f-]{36}):\d{8})$/i;

/**
 * An admin confirmed that an unclear reminder did go out (Settings > Needs review): run its job once more, so the worker records it
 * as sent. It sends nothing itself: the intent is accepted in the same transaction. A no-op for any other key.
 */
export async function queueConfirmedBrowseReminderTx(tx: TenantTransaction, accountId: string, intentKey: string, intentId: string): Promise<void> {
  const match = INTENT_KEY.exec(intentKey);
  if (!match) return;
  const [, key, contactId] = match;
  const open = await tx.$queryRaw<unknown[]>`SELECT 1 FROM contact_nudges WHERE account_id=${accountId}::uuid AND kind=${BROWSE_NUDGE_KIND}
    AND subject_key=${key} AND status IN ('pending','outcome_unknown')`;
  if (open.length) await queueBrowseReminderTx(tx, accountId, { contactId, key }, `needs-review:${intentId}`, new Date());
}

/** How far back views, carts and orders count. */
export const browseLookback = (delayMinutes: number, now: Date) =>
  new Date(now.getTime() - BROWSE_LIMITS.windowHours * 3_600_000 - delayMinutes * 60_000);

/**
 * Record that the signed-in buyer looked at a product and queue the day's one reminder, in the same transaction. `cart` true: their
 * browser cart has something in it, which cancels the reminder. `cart` true without a product (something was added on another shop
 * page) only marks the views already kept. A store that did not turn reminders on keeps nothing.
 * Throws not_found for a product this shop does not sell now (also any other workspace's), too_many over the limit.
 */
export async function recordProductViewTx(tx: TenantTransaction, customer: Customer, input: { productId: unknown; cart?: unknown }, now = new Date()): Promise<{ ok: true }> {
  const { accountId, contactId } = customer;
  if (!browseReminderEnabled()) return { ok: true };
  const settings = await loadBrowseSettingsTx(tx, accountId);
  if (!settings.enabled) return { ok: true };
  await enforceShopLimit('browseView', customer.tokenHash);
  const { productId } = input;
  if (productId === undefined && input.cart === true) {
    await tx.$executeRaw`UPDATE shop_product_views SET cart_seen_at=${now}
      WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND cart_seen_at IS NULL AND viewed_at > ${browseLookback(settings.delay, now)}`;
    return { ok: true };
  }
  if (!isUuid(productId)) throw new StoreError('not_found');
  const live = await tx.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM shop_products
    WHERE account_id=${accountId}::uuid AND id=${productId}::uuid AND shop_product_live(status, publish_at, hide_at)`;
  if (!live.length) throw new StoreError('not_found');

  const cartSeen = input.cart === true ? now : null;
  const since = new Date(now.getTime() - BROWSE_LIMITS.repeatViewMinutes * 60_000);
  const [recent] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM shop_product_views
    WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid AND product_id=${productId}::uuid AND viewed_at > ${since}
    ORDER BY viewed_at DESC LIMIT 1`;
  if (!recent) await tx.$executeRaw`INSERT INTO shop_product_views(account_id,contact_id,product_id,viewed_at,cart_seen_at)
    VALUES(${accountId}::uuid,${contactId}::uuid,${productId}::uuid,${now},${cartSeen}::timestamptz)`;
  // Seen again: the wait counts from now, and this is the product last looked at.
  else await tx.$executeRaw`UPDATE shop_product_views SET viewed_at=${now}, cart_seen_at=COALESCE(cart_seen_at, ${cartSeen}::timestamptz)
    WHERE account_id=${accountId}::uuid AND id=${recent.id}::uuid`;

  const key = browseSubjectKey(contactId, browseDay(now));
  // The day's first view queues the job; if the buyer looks again before it runs, the job moves itself (browse-reminder-jobs.ts).
  await queueBrowseReminderTx(tx, accountId, { contactId, key }, browseJobKey(key), new Date(now.getTime() + settings.delay * 60_000));
  return { ok: true };
}
