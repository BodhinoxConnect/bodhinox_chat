/**
 * ie-f: what a workspace chose for "pay now instead of cash on delivery" and payment reminders (payment_nudge_settings).
 *
 * Members read and admins write as themselves (the table's policies enforce the same rule); the worker reads them inside its own
 * transaction. No row means the defaults, both off. Templates are checked for existence and category here, and again with their
 * approval when a message is sent.
 */
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { NOT_PRODUCT_TEMPLATE } from '@/lib/whatsapp/not-product-template';
import { COD_PREPAID_LIMITS, codToPrepaidEnabled, instagramPaymentRemindersEnabled, paymentRemindersEnabled, REMINDER_LIMITS } from './nudge-flags';
import { connectedLinkProviders } from './providers';

export interface NudgeTemplate { name: string; language: string }
export interface CodPrepaidSettings { enabled: boolean; percent_bps: number; valid_hours: number; template: NudgeTemplate | null }
export interface ReminderSettings {
  enabled: boolean; gap1_minutes: number; gap2_minutes: number | null; template: NudgeTemplate | null;
  /** Backlog 352, "Also on Instagram": in the view only while INSTAGRAM_PAYMENT_REMINDERS_ENABLED is on; left out of a save = not changed. */
  instagram?: boolean;
}
export interface PaymentNudgeInput { cod_prepaid?: CodPrepaidSettings; reminders?: ReminderSettings }

/** GET and PUT /api/commerce/marketing-settings/payment-nudges. */
export interface PaymentNudgeView {
  /** The deployment's switches: a half that is off is not shown and cannot be saved. */
  cod_prepaid_available: boolean;
  reminders_available: boolean;
  cod_prepaid: CodPrepaidSettings;
  reminders: ReminderSettings;
  limits: typeof COD_PREPAID_LIMITS & typeof REMINDER_LIMITS;
  /** Approved UTILITY and MARKETING templates to choose from. */
  options: Array<NudgeTemplate & { category: 'UTILITY' | 'MARKETING' }>;
  /** Without Razorpay or PayU connected no link can be made, so neither half does anything. */
  provider_connected: boolean;
}

export type PaymentNudgeErrorCode = 'invalid' | 'template_not_found' | 'wrong_category' | 'unavailable';
export class PaymentNudgeError extends Error {
  readonly status = 400;
  constructor(readonly code: PaymentNudgeErrorCode) {
    super(code);
    this.name = 'PaymentNudgeError';
  }
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PaymentNudgeError('invalid');
  return value as Record<string, unknown>;
};
const flag = (value: unknown): boolean => {
  if (typeof value !== 'boolean') throw new PaymentNudgeError('invalid');
  return value;
};
const whole = (value: unknown, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new PaymentNudgeError('invalid');
  return value;
};
function template(value: unknown): NudgeTemplate | null {
  if (value === null || value === undefined) return null;
  const { name, language } = object(value);
  if (typeof name !== 'string' || typeof language !== 'string') throw new PaymentNudgeError('invalid');
  const parsed = { name: name.trim(), language: language.trim() };
  if (!parsed.name || parsed.name.length > 512 || parsed.language.length < 2 || parsed.language.length > 15) throw new PaymentNudgeError('invalid');
  return parsed;
}

/** Validates a PUT body; a half that is left out is not changed. Pure. */
export function parsePaymentNudgeInput(raw: unknown): PaymentNudgeInput {
  const body = object(raw);
  const input: PaymentNudgeInput = {};
  if (body.cod_prepaid !== undefined) {
    const c = object(body.cod_prepaid);
    input.cod_prepaid = {
      enabled: flag(c.enabled), percent_bps: whole(c.percent_bps, COD_PREPAID_LIMITS.bpsMin, COD_PREPAID_LIMITS.bpsMax),
      valid_hours: whole(c.valid_hours, COD_PREPAID_LIMITS.hoursMin, COD_PREPAID_LIMITS.hoursMax), template: template(c.template),
    };
  }
  if (body.reminders !== undefined) {
    const r = object(body.reminders);
    const gap = (value: unknown) => whole(value, REMINDER_LIMITS.gapMinMinutes, REMINDER_LIMITS.gapMaxMinutes);
    input.reminders = {
      enabled: flag(r.enabled), gap1_minutes: gap(r.gap1_minutes),
      gap2_minutes: r.gap2_minutes === null || r.gap2_minutes === undefined ? null : gap(r.gap2_minutes), template: template(r.template),
      ...(r.instagram === undefined ? {} : { instagram: flag(r.instagram) }),
    };
  }
  if (!input.cod_prepaid && !input.reminders) throw new PaymentNudgeError('invalid');
  return input;
}

interface Row {
  cod_prepaid_enabled: boolean; cod_prepaid_percent_bps: number; cod_prepaid_valid_hours: number;
  cod_prepaid_template_name: string | null; cod_prepaid_template_language: string | null;
  reminders_enabled: boolean; reminders_enabled_at: Date | null; reminder_gap1_minutes: number; reminder_gap2_minutes: number | null;
  reminder_template_name: string | null; reminder_template_language: string | null; reminders_instagram_enabled_at: Date | null;
}

const readRow = async (tx: TenantTransaction, accountId: string): Promise<Row | null> => (await tx.$queryRaw<Row[]>`
  SELECT cod_prepaid_enabled, cod_prepaid_percent_bps, cod_prepaid_valid_hours, cod_prepaid_template_name, cod_prepaid_template_language,
    reminders_enabled, reminders_enabled_at, reminder_gap1_minutes, reminder_gap2_minutes, reminder_template_name, reminder_template_language,
    reminders_instagram_enabled_at
  FROM payment_nudge_settings WHERE account_id=${accountId}::uuid`)[0] ?? null;

const pair = (name: string | null | undefined, language: string | null | undefined): NudgeTemplate | null => (name && language ? { name, language } : null);

export interface WorkerPaymentNudges {
  codPrepaid: { enabled: boolean; percentBps: number; validHours: number; template: NudgeTemplate | null };
  /** `enabledAt`: only links made after the reminders were turned on are reminded about. */
  reminders: {
    enabled: boolean; enabledAt: Date | null; gap1Minutes: number; gap2Minutes: number | null; template: NudgeTemplate | null;
    /** Backlog 352: when "Also on Instagram" was turned on; null while it, or its switch, is off. Only links made later qualify. */
    instagramSince: Date | null;
  };
}

/** The settings inside a worker transaction, or null when none were saved (both off). */
export async function workerPaymentNudgesTx(tx: TenantTransaction, accountId: string): Promise<WorkerPaymentNudges | null> {
  const row = await readRow(tx, accountId);
  return row && {
    codPrepaid: {
      enabled: row.cod_prepaid_enabled, percentBps: row.cod_prepaid_percent_bps, validHours: row.cod_prepaid_valid_hours,
      template: pair(row.cod_prepaid_template_name, row.cod_prepaid_template_language),
    },
    reminders: {
      enabled: row.reminders_enabled, enabledAt: row.reminders_enabled_at, gap1Minutes: row.reminder_gap1_minutes, gap2Minutes: row.reminder_gap2_minutes,
      template: pair(row.reminder_template_name, row.reminder_template_language),
      instagramSince: instagramPaymentRemindersEnabled() ? row.reminders_instagram_enabled_at : null,
    },
  };
}

export async function getPaymentNudges(ctx: TenantContext): Promise<PaymentNudgeView> {
  const connected = await connectedLinkProviders(ctx.accountId);
  return withTenant(ctx, async (tx) => {
    const row = await readRow(tx, ctx.accountId);
    const options = await tx.$queryRaw<PaymentNudgeView['options']>`
      SELECT DISTINCT name, language, upper(category) AS category FROM message_templates
      WHERE account_id=${ctx.accountId}::uuid AND upper(coalesce(status,''))='APPROVED' AND language IS NOT NULL
        AND upper(coalesce(category,'')) IN ('UTILITY','MARKETING') AND ${NOT_PRODUCT_TEMPLATE}
      ORDER BY name, language LIMIT 500`;
    return {
      cod_prepaid_available: codToPrepaidEnabled(), reminders_available: paymentRemindersEnabled(),
      cod_prepaid: {
        enabled: row?.cod_prepaid_enabled ?? false, percent_bps: row?.cod_prepaid_percent_bps ?? 500, valid_hours: row?.cod_prepaid_valid_hours ?? 6,
        template: pair(row?.cod_prepaid_template_name, row?.cod_prepaid_template_language),
      },
      reminders: {
        enabled: row?.reminders_enabled ?? false, gap1_minutes: row?.reminder_gap1_minutes ?? 180, gap2_minutes: row?.reminder_gap2_minutes ?? null,
        template: pair(row?.reminder_template_name, row?.reminder_template_language),
        ...(instagramPaymentRemindersEnabled() ? { instagram: Boolean(row?.reminders_instagram_enabled_at) } : {}),
      },
      limits: { ...COD_PREPAID_LIMITS, ...REMINDER_LIMITS }, options, provider_connected: connected.length > 0,
    };
  });
}

async function assertTemplateTx(tx: TenantTransaction, accountId: string, choice: NudgeTemplate | null, category: 'UTILITY' | 'MARKETING'): Promise<void> {
  if (!choice) return;
  const [row] = await tx.$queryRaw<{ category: string | null }[]>`SELECT category FROM message_templates
    WHERE account_id=${accountId}::uuid AND name=${choice.name} AND lower(language)=lower(${choice.language}) AND ${NOT_PRODUCT_TEMPLATE}
    ORDER BY (upper(coalesce(status,''))='APPROVED') DESC LIMIT 1`;
  if (!row) throw new PaymentNudgeError('template_not_found');
  if ((row.category ?? '').toUpperCase() !== category) throw new PaymentNudgeError('wrong_category');
}

/** Saves the halves that were sent (admins; the table's policy refuses anyone else). */
export async function savePaymentNudges(ctx: TenantContext & { userId: string }, input: PaymentNudgeInput): Promise<PaymentNudgeView> {
  const { cod_prepaid: offer, reminders } = input;
  if ((offer && !codToPrepaidEnabled()) || (reminders && !paymentRemindersEnabled())
    || (reminders?.instagram !== undefined && !instagramPaymentRemindersEnabled())) throw new PaymentNudgeError('unavailable');
  await withTenant(ctx, async (tx) => {
    await assertTemplateTx(tx, ctx.accountId, offer?.template ?? null, 'MARKETING');
    await assertTemplateTx(tx, ctx.accountId, reminders?.template ?? null, 'UTILITY');
    await tx.$executeRaw`INSERT INTO payment_nudge_settings(account_id,updated_by) VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid)
      ON CONFLICT (account_id) DO UPDATE SET updated_by=EXCLUDED.updated_by`;
    if (offer) await tx.$executeRaw`UPDATE payment_nudge_settings SET cod_prepaid_enabled=${offer.enabled}, cod_prepaid_percent_bps=${offer.percent_bps},
        cod_prepaid_valid_hours=${offer.valid_hours}::smallint, cod_prepaid_template_name=${offer.template?.name ?? null},
        cod_prepaid_template_language=${offer.template?.language ?? null} WHERE account_id=${ctx.accountId}::uuid`;
    // Turning them on starts the clock: links sent before that moment are never reminded about.
    if (reminders) await tx.$executeRaw`UPDATE payment_nudge_settings SET
        reminders_enabled_at=CASE WHEN ${reminders.enabled} AND NOT reminders_enabled THEN now() ELSE reminders_enabled_at END,
        reminders_enabled=${reminders.enabled}, reminder_gap1_minutes=${reminders.gap1_minutes}, reminder_gap2_minutes=${reminders.gap2_minutes}::int,
        reminder_template_name=${reminders.template?.name ?? null}, reminder_template_language=${reminders.template?.language ?? null}
      WHERE account_id=${ctx.accountId}::uuid`;
    if (reminders?.instagram !== undefined) await tx.$executeRaw`UPDATE payment_nudge_settings SET
        reminders_instagram_enabled_at=CASE WHEN ${reminders.instagram} THEN COALESCE(reminders_instagram_enabled_at, now()) END
      WHERE account_id=${ctx.accountId}::uuid`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,'payments.nudge_settings_updated',${ctx.accountId},${JSON.stringify({
        ...(offer ? { cod_prepaid_enabled: offer.enabled, percent_bps: offer.percent_bps, valid_hours: offer.valid_hours, offer_template: offer.template !== null } : {}),
        ...(reminders ? { reminders_enabled: reminders.enabled, gap1_minutes: reminders.gap1_minutes, gap2_minutes: reminders.gap2_minutes, reminder_template: reminders.template !== null,
          reminders_instagram: reminders.instagram } : {}),
      })}::jsonb)`;
  });
  return getPaymentNudges(ctx);
}
