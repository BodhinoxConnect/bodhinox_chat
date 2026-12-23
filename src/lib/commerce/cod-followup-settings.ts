/**
 * v3.1-f: what a workspace chose for unanswered cash-on-delivery questions (cod_followup_settings).
 *
 * Agents read and admins write as themselves (the table's policies enforce the same rule); the jobs read the row inside their own
 * transaction (codFollowupSettingsTx). No row means the defaults, off.
 */
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { wooCodConfirmEnabled } from '@/lib/integrations/woocommerce/cod';
import { codFollowupSettingsTx, COD_FOLLOWUP_LIMITS as LIMITS } from './cod-followup-rules';

/** PUT /api/commerce/marketing-settings/cod-followup. */
export interface CodFollowupInput { enabled: boolean; reminder_gap_minutes: number; final_gap_minutes: number; auto_cancel: boolean }

export interface CodFollowupView extends CodFollowupInput {
  limits: typeof LIMITS;
  /** WooCommerce orders can be asked and cancelled on this deployment. */
  woo_available: boolean;
  /** The Bodhinox shop asks its cash-on-delivery buyers to confirm: without a question there is nothing to follow up. */
  shop_asks: boolean;
  /** A COD confirmation template is set: outside the 24-hour window the reminder needs it. */
  has_template: boolean;
}

export class CodFollowupError extends Error {
  readonly status = 400;
  readonly code = 'invalid';
  constructor() {
    super('invalid');
    this.name = 'CodFollowupError';
  }
}

/** Validates a PUT body: all four values, in range. Pure. */
export function parseCodFollowupInput(raw: unknown): CodFollowupInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new CodFollowupError();
  const { enabled, reminder_gap_minutes, final_gap_minutes, auto_cancel } = raw as Record<string, unknown>;
  const inRange = (value: unknown, min: number, max: number): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
  if (typeof enabled !== 'boolean' || typeof auto_cancel !== 'boolean' || !inRange(reminder_gap_minutes, LIMITS.reminderMin, LIMITS.reminderMax)
    || !inRange(final_gap_minutes, LIMITS.finalMin, LIMITS.finalMax)) throw new CodFollowupError();
  return { enabled, reminder_gap_minutes, final_gap_minutes, auto_cancel };
}

export async function getCodFollowup(ctx: TenantContext): Promise<CodFollowupView> {
  return withTenant(ctx, async (tx) => {
    const saved = await codFollowupSettingsTx(tx, ctx.accountId);
    const [shop] = await tx.$queryRaw<{ asks: boolean; template: boolean }[]>`SELECT
      COALESCE((SELECT cod_confirm_enabled FROM commerce_settings WHERE account_id=${ctx.accountId}::uuid), false) AS asks,
      EXISTS (SELECT 1 FROM order_notice_templates WHERE account_id=${ctx.accountId}::uuid AND kind='cod_confirm') AS template`;
    return {
      enabled: saved?.enabled ?? false, reminder_gap_minutes: saved?.reminderGapMinutes ?? LIMITS.reminderDefault,
      final_gap_minutes: saved?.finalGapMinutes ?? LIMITS.finalDefault, auto_cancel: saved?.autoCancel ?? false,
      limits: LIMITS, woo_available: wooCodConfirmEnabled(), shop_asks: shop?.asks ?? false, has_template: shop?.template ?? false,
    };
  });
}

/** Saves the settings (admins; the table's policy refuses anyone else). */
export async function saveCodFollowup(ctx: TenantContext & { userId: string }, input: CodFollowupInput): Promise<CodFollowupView> {
  await withTenant(ctx, async (tx) => {
    await tx.$executeRaw`INSERT INTO cod_followup_settings(account_id,enabled,reminder_gap_minutes,final_gap_minutes,auto_cancel,updated_by)
      VALUES(${ctx.accountId}::uuid,${input.enabled},${input.reminder_gap_minutes},${input.final_gap_minutes},${input.auto_cancel},${ctx.userId}::uuid)
      ON CONFLICT (account_id) DO UPDATE SET enabled=EXCLUDED.enabled, reminder_gap_minutes=EXCLUDED.reminder_gap_minutes,
        final_gap_minutes=EXCLUDED.final_gap_minutes, auto_cancel=EXCLUDED.auto_cancel, updated_by=EXCLUDED.updated_by`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,'commerce.cod_followup_settings_updated',${ctx.accountId},${JSON.stringify(input)}::jsonb)`;
  });
  return getCodFollowup(ctx);
}
