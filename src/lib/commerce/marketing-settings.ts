/**
 * The shop's marketing settings (store plan Phase 8, batch 6): the order confirmation email switch, the sender details every
 * marketing email carries, and the referral program. One row per workspace, written by admins only (RLS and the route both
 * check); agents read it, and the jobs read it through the worker inside the workspace. Defaults: everything off.
 * The abandoned cart series (v1.4-a, abandoned_cart_steps) is read and written on its own, so neither save touches the other.
 */
import { extractVariableIndices } from '@/lib/whatsapp/template-validators';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import {
  cartReminderSeriesEnabled, CART_SERIES_LIMITS as LIMITS, CART_SERIES_MAX_STEPS, type CartSeriesStep, type CartSeriesView, type CartStepStatus,
} from './cart-series-config';
import { emailConnected } from './email-send';
import type { MarketingSettingsInput } from './email-rules';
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
          AND lower(language)=lower(${step.language})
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
