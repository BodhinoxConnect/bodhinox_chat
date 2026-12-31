/**
 * The shop's marketing settings (store plan Phase 8, batch 6): the order confirmation email switch, the sender details every
 * marketing email carries, and the referral program. One row per workspace, written by admins only (RLS and the route both
 * check); agents read it, and the jobs read it through the worker inside the workspace. Defaults: everything off.
 * The abandoned cart series (v1.4-a, abandoned_cart_steps) and browse reminders (v1.4-b, browse_reminder_*) are each read and
 * written on their own, so no save touches another's columns.
 */
import { NOT_PRODUCT_TEMPLATE } from '@/lib/whatsapp/not-product-template';
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { BROWSE_NUDGE_KIND, loadBrowseSettingsTx } from './browse-reminder';
import { BROWSE_LIMITS, browseReminderEnabled, type BrowseSettingsInput, type BrowseSettingsView, type NudgeStatus } from './browse-reminder-config';
import {
  cartReminderSeriesEnabled, CART_SERIES_LIMITS as LIMITS, CART_SERIES_MAX_STEPS, type CartSeriesStep, type CartSeriesView, type CartStepStatus,
} from './cart-series-config';
import { emailConnected } from './email-send';
import { emailRefusal, type MarketingSettingsInput } from './email-rules';
import { minorFromDb } from './money';
import { auditStoreChange, StoreError } from './store-settings';

export interface MarketingSettings extends MarketingSettingsInput {
  /** The platform's SMTP is configured, so emails can leave. False: "not connected"; nothing is sent. */
  email_connected: boolean;
}

export const DEFAULT_MARKETING_SETTINGS: MarketingSettingsInput = {
  order_emails_enabled: false, sender_name: null, sender_address: null, reply_to: null,
  referral_enabled: false, referral_reward_minor: 0, referral_hold_days: 14,
};

export async function loadMarketingSettingsTx(tx: TenantTransaction, accountId: string): Promise<MarketingSettings> {
  const [row] = await tx.$queryRaw<{ order_emails_enabled: boolean; sender_name: string | null; sender_address: string | null; reply_to: string | null;
    referral_enabled: boolean; referral_reward_minor: bigint; referral_hold_days: number }[]>`
    SELECT order_emails_enabled, sender_name, sender_address, reply_to, referral_enabled, referral_reward_minor, referral_hold_days
    FROM shop_marketing_settings WHERE account_id=${accountId}::uuid`;
  const base = row ? { ...row, referral_reward_minor: minorFromDb(row.referral_reward_minor) ?? 0 } : DEFAULT_MARKETING_SETTINGS;
  return { ...base, email_connected: emailConnected() };
}

/** Why this contact may not get a marketing email now (null: may): emailRefusal, asked just before a send. An unsubscribe counts for the address: also one
 * that another contact of the workspace with the same address made. */
export async function marketingEmailRefusalTx(tx: TenantTransaction, accountId: string, contact: { id: string; email: string | null; blocked_at: Date | null }): Promise<string | null> {
  const [prefs] = await tx.$queryRaw<{ opted_in_at: Date | null; unsubscribed_at: Date | null }[]>`SELECT p.opted_in_at, COALESCE(p.unsubscribed_at,
      (SELECT min(o.unsubscribed_at) FROM contacts c JOIN shop_email_prefs o ON o.account_id=c.account_id AND o.contact_id=c.id
        WHERE c.account_id=${accountId}::uuid AND o.unsubscribed_at IS NOT NULL AND btrim(COALESCE(c.email, '')) <> '' AND lower(btrim(c.email))=lower(btrim(${contact.email}::text)))) AS unsubscribed_at
    FROM shop_email_prefs p WHERE p.account_id=${accountId}::uuid AND p.contact_id=${contact.id}::uuid`;
  return emailRefusal(contact, prefs ?? null);
}

export function getMarketingSettings(ctx: TenantContext): Promise<MarketingSettings> {
  return withTenant(ctx, (tx) => loadMarketingSettingsTx(tx, ctx.accountId));
}

export async function saveMarketingSettings(ctx: TenantContext & { userId: string }, input: MarketingSettingsInput): Promise<MarketingSettings> {
  return withTenant(ctx, async (tx) => {
    await tx.$executeRaw`INSERT INTO shop_marketing_settings(account_id,order_emails_enabled,sender_name,sender_address,reply_to,referral_enabled,
        referral_reward_minor,referral_hold_days)
      VALUES(${ctx.accountId}::uuid,${input.order_emails_enabled},${input.sender_name},${input.sender_address},${input.reply_to},${input.referral_enabled},
        ${BigInt(input.referral_reward_minor)},${input.referral_hold_days})
      ON CONFLICT (account_id) DO UPDATE SET order_emails_enabled=EXCLUDED.order_emails_enabled, sender_name=EXCLUDED.sender_name,
        sender_address=EXCLUDED.sender_address, reply_to=EXCLUDED.reply_to, referral_enabled=EXCLUDED.referral_enabled,
        referral_reward_minor=EXCLUDED.referral_reward_minor, referral_hold_days=EXCLUDED.referral_hold_days`;
    // Switches and the reward only: the sender's words and address stay out of the audit trail.
    await auditStoreChange(tx, ctx, 'commerce.marketing_settings_updated', ctx.accountId, {
      order_emails: input.order_emails_enabled, referral: input.referral_enabled, reward_minor: input.referral_reward_minor, hold_days: input.referral_hold_days,
    });
    return loadMarketingSettingsTx(tx, ctx.accountId);
  });
}

// ---------------------------------------------------------------------------
// Abandoned cart series (v1.4-a)

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown, min: number, max: number, field: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new StoreError('invalid', { field });
  return value;
};

/** A PUT body { steps: [...] | null } (null = back to one reminder). Throws StoreError invalid naming the field. */
export function parseCartSeries(body: unknown): CartSeriesStep[] | null {
  if (!isObject(body)) throw new StoreError('invalid', { field: 'steps' });
  if (body.steps === null) return null;
  if (!Array.isArray(body.steps) || body.steps.length < 1 || body.steps.length > CART_SERIES_MAX_STEPS) throw new StoreError('invalid', { field: 'steps' });
  return body.steps.map((raw: unknown, i): CartSeriesStep => {
    const at = (name: string) => `steps.${i}.${name}`;
    if (!isObject(raw)) throw new StoreError('invalid', { field: `steps.${i}` });
    // Step 1 waits for the store's own delay (abandoned_cart_delay_minutes), so it must not carry a second one.
    if (i === 0 && raw.delay_minutes !== null) throw new StoreError('invalid', { field: at('delay_minutes') });
    const delay = i === 0 ? null : integer(raw.delay_minutes, LIMITS.laterDelayMin, LIMITS.laterDelayMax, at('delay_minutes'));
    const name = typeof raw.template_name === 'string' ? raw.template_name.trim() : '';
    if (name.length < 1 || name.length > 512) throw new StoreError('invalid', { field: at('template_name') });
    const language = typeof raw.language === 'string' ? raw.language.trim() : '';
    if (language.length < 2 || language.length > 15) throw new StoreError('invalid', { field: at('language') });
    if (raw.coupon !== null && !isObject(raw.coupon)) throw new StoreError('invalid', { field: at('coupon') });
    return {
      delay_minutes: delay, template_name: name, language,
      coupon: raw.coupon === null ? null : {
        percent_bps: integer(raw.coupon.percent_bps, LIMITS.couponBpsMin, LIMITS.couponBpsMax, at('coupon.percent_bps')),
        hours: integer(raw.coupon.hours, LIMITS.couponHoursMin, LIMITS.couponHoursMax, at('coupon.hours')),
      },
    };
  });
}

/** The saved steps; null when there are none or the value is not valid (then the one reminder goes as before). */
export async function loadCartSeriesTx(tx: TenantTransaction, accountId: string): Promise<CartSeriesStep[] | null> {
  const [row] = await tx.$queryRaw<{ steps: unknown }[]>`
    SELECT abandoned_cart_steps AS steps FROM shop_marketing_settings WHERE account_id=${accountId}::uuid`;
  try {
    return row ? parseCartSeries({ steps: row.steps }) : null;
  } catch (error) {
    if (error instanceof StoreError) return null;
    throw error;
  }
}

async function cartSeriesViewTx(tx: TenantTransaction, accountId: string): Promise<CartSeriesView> {
  const [store] = await tx.$queryRaw<{ delay: number | null }[]>`
    SELECT abandoned_cart_delay_minutes AS delay FROM commerce_settings WHERE account_id=${accountId}::uuid`;
  const stats = await tx.$queryRaw<{ step: number; status: CartStepStatus; count: number }[]>`
    SELECT step::int AS step, status, count(*)::int AS count FROM storefront_session_reminders
    WHERE account_id=${accountId}::uuid AND created_at > now() - interval '30 days' GROUP BY step, status ORDER BY step, status`;
  return { enabled: true, first_delay_minutes: store?.delay ?? null, steps: await loadCartSeriesTx(tx, accountId), stats };
}

export async function getCartSeries(ctx: TenantContext): Promise<CartSeriesView> {
  if (!cartReminderSeriesEnabled()) return { enabled: false, first_delay_minutes: null, steps: null, stats: null };
  return withTenant(ctx, (tx) => cartSeriesViewTx(tx, ctx.accountId));
}

/**
 * Replace the steps (admins; RLS refuses anyone else). Each template must exist here as a MARKETING one, and a step with a code
 * needs {{3}} in its template, or the code would never reach the customer; a step without one must not use {{3}} or {{4}}, which
 * would go out empty. Approval is checked again when a reminder is sent.
 */
export async function saveCartSeries(ctx: TenantContext & { userId: string }, steps: CartSeriesStep[] | null): Promise<CartSeriesView> {
  return withTenant(ctx, async (tx) => {
    for (const [i, step] of (steps ?? []).entries()) {
      const [template] = await tx.$queryRaw<{ category: string | null; body_text: string | null }[]>`
        SELECT category, body_text FROM message_templates WHERE account_id=${ctx.accountId}::uuid AND name=${step.template_name}
          AND lower(language)=lower(${step.language}) AND ${NOT_PRODUCT_TEMPLATE}
        ORDER BY (upper(coalesce(status,''))='APPROVED') DESC LIMIT 1`;
      const field = `steps.${i}.template_name`;
      if (String(template?.category ?? '').toUpperCase() !== 'MARKETING') throw new StoreError('invalid', { field, reason: 'template' });
      const variables = extractVariableIndices(template.body_text ?? '');
      if (step.coupon && !variables.includes(3)) throw new StoreError('invalid', { field, reason: 'template_needs_code' });
      if (!step.coupon && variables.some((n) => n >= 3)) throw new StoreError('invalid', { field, reason: 'template_has_code' });
    }
    await tx.$executeRaw`INSERT INTO shop_marketing_settings(account_id,abandoned_cart_steps)
      VALUES(${ctx.accountId}::uuid,${steps === null ? null : JSON.stringify(steps)}::jsonb)
      ON CONFLICT (account_id) DO UPDATE SET abandoned_cart_steps=EXCLUDED.abandoned_cart_steps`;
    await auditStoreChange(tx, ctx, 'commerce.cart_series_updated', ctx.accountId, {
      steps: steps?.length ?? 0, coupons: steps?.filter((s) => s.coupon).length ?? 0,
    });
    return cartSeriesViewTx(tx, ctx.accountId);
  });
}

// ---------------------------------------------------------------------------
// Browse reminders (v1.4-b)

/** A PUT body { enabled, delay_minutes, template: { name, language } | null }. Throws StoreError invalid naming the field. */
export function parseBrowseSettings(body: unknown): BrowseSettingsInput {
  if (!isObject(body) || typeof body.enabled !== 'boolean') throw new StoreError('invalid', { field: 'enabled' });
  const delay_minutes = integer(body.delay_minutes, BROWSE_LIMITS.delayMin, BROWSE_LIMITS.delayMax, 'delay_minutes');
  if (body.template === null) return { enabled: body.enabled, delay_minutes, template: null };
  if (!isObject(body.template)) throw new StoreError('invalid', { field: 'template' });
  const name = typeof body.template.name === 'string' ? body.template.name.trim() : '';
  if (name.length < 1 || name.length > 512) throw new StoreError('invalid', { field: 'template.name' });
  const language = typeof body.template.language === 'string' ? body.template.language.trim() : '';
  if (language.length < 2 || language.length > 15) throw new StoreError('invalid', { field: 'template.language' });
  return { enabled: body.enabled, delay_minutes, template: { name, language } };
}

/** The workspace's MARKETING template of that name and language (the approved one first), or null. */
async function browseTemplateTx(tx: TenantTransaction, accountId: string, name: string, language: string) {
  const [template] = await tx.$queryRaw<{ category: string | null; body_text: string | null; status: string | null }[]>`
    SELECT category, body_text, status FROM message_templates WHERE account_id=${accountId}::uuid AND name=${name}
      AND lower(language)=lower(${language}) AND ${NOT_PRODUCT_TEMPLATE} ORDER BY (upper(coalesce(status,''))='APPROVED') DESC LIMIT 1`;
  return String(template?.category ?? '').toUpperCase() === 'MARKETING' ? template : null;
}

async function browseViewTx(tx: TenantTransaction, accountId: string): Promise<BrowseSettingsView> {
  const { enabled, delay, template_name, language } = await loadBrowseSettingsTx(tx, accountId);
  const template = template_name && language ? await browseTemplateTx(tx, accountId, template_name, language) : null;
  const stats = await tx.$queryRaw<{ status: NudgeStatus; count: number }[]>`
    SELECT status, count(*)::int AS count FROM contact_nudges
    WHERE account_id=${accountId}::uuid AND kind=${BROWSE_NUDGE_KIND} AND created_at > now() - interval '30 days' GROUP BY status ORDER BY status`;
  return { available: true, enabled, delay_minutes: delay, template_name, language,
    template_usable: String(template?.status ?? '').toUpperCase() === 'APPROVED', stats };
}

export async function getBrowseSettings(ctx: TenantContext): Promise<BrowseSettingsView> {
  if (!browseReminderEnabled()) return { available: false };
  return withTenant(ctx, (tx) => browseViewTx(tx, ctx.accountId));
}

/**
 * Save the browse reminder settings (admins; RLS refuses anyone else). The template must exist here as a MARKETING one that uses
 * only {{1}} to {{3}}; approval is checked again when a reminder is sent.
 */
export async function saveBrowseSettings(ctx: TenantContext & { userId: string }, { enabled, delay_minutes, template }: BrowseSettingsInput): Promise<BrowseSettingsView> {
  return withTenant(ctx, async (tx) => {
    if (template) {
      const found = await browseTemplateTx(tx, ctx.accountId, template.name, template.language);
      if (!found) throw new StoreError('invalid', { field: 'template', reason: 'template' });
      if (extractVariableIndices(found.body_text ?? '').some((n) => n > 3)) throw new StoreError('invalid', { field: 'template', reason: 'template_variables' });
    }
    await tx.$executeRaw`INSERT INTO shop_marketing_settings(account_id,browse_reminder_enabled,browse_reminder_delay_minutes,
        browse_reminder_template_name,browse_reminder_language)
      VALUES(${ctx.accountId}::uuid,${enabled},${delay_minutes},${template?.name ?? null},${template?.language ?? null})
      ON CONFLICT (account_id) DO UPDATE SET browse_reminder_enabled=EXCLUDED.browse_reminder_enabled,
        browse_reminder_delay_minutes=EXCLUDED.browse_reminder_delay_minutes, browse_reminder_template_name=EXCLUDED.browse_reminder_template_name,
        browse_reminder_language=EXCLUDED.browse_reminder_language`;
    await auditStoreChange(tx, ctx, 'commerce.browse_reminder_updated', ctx.accountId, { enabled, delay_minutes, has_template: template !== null });
    return browseViewTx(tx, ctx.accountId);
  });
}
