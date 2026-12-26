// S10b: the workspace's two choices about marketing templates (consent_settings, saved with the opt-out words). Server only.
//
//   marketing_enabled    off: no WhatsApp marketing template is sent, whoever or whatever sends it
//   api_opt_out_enabled  on: a marketing template sent with POST /api/v1/messages is refused for a contact who opted out
//                        (the API's campaigns always leave those people out, whatever this says)
//
// marketingTemplateOff is the one check. It stands right before each way a template leaves: automations/meta-send
// (rules, flows, sequences, store messages, AI), whatsapp/send-message (inbox, public API), whatsapp/broadcast-core (each
// person of a campaign) and broadcasts/test-send. Campaign creation, resume and "send now" ask it too, so a member hears
// it at once. Utility and authentication templates always go on. A template with no local row (never synced, or only another
// language of it) has no known category, so while marketing is off it is refused too: marketingRefusal, which a sender asks
// with the row it looked up. Nothing is read while WHATSAPP_CONSENT_SETTINGS_ENABLED is off.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { whatsappConsentSettingsEnabled } from './consent-status-flag';

/** The code of every refusal, and the reason a campaign is paused for. */
export const MARKETING_OFF = 'marketing_off';
export const MARKETING_OFF_MESSAGE = 'Marketing messages are switched off for this workspace';
export const TEMPLATE_NOT_SYNCED = 'template_not_synced';
export const TEMPLATE_NOT_SYNCED_MESSAGE =
  'Marketing messages are switched off for this workspace and the category of this template is not known here. Sync this template from Meta first, then send again';

export type MarketingRefusal = { code: typeof MARKETING_OFF | typeof TEMPLATE_NOT_SYNCED; message: string };
/** What a sender answers for the template row it looked up while marketing is off. Pure. */
export const refusalFor = (row: object | null | undefined): MarketingRefusal => row
  ? { code: MARKETING_OFF, message: MARKETING_OFF_MESSAGE } : { code: TEMPLATE_NOT_SYNCED, message: TEMPLATE_NOT_SYNCED_MESSAGE };

async function choice(accountId: string, category: string | null | undefined, column: 'marketing_enabled' | 'api_opt_out_enabled',
  tx?: TenantTransaction): Promise<boolean | undefined> {
  if (!whatsappConsentSettingsEnabled() || category?.toUpperCase() !== 'MARKETING') return undefined;
  const read = (t: TenantTransaction) => t.$queryRaw<Record<typeof column, boolean>[]>`
    SELECT marketing_enabled, api_opt_out_enabled FROM consent_settings WHERE account_id=${accountId}::uuid`;
  const [row] = await (tx ? read(tx) : withTenant({ accountId, role: 'owner' }, read, getWorkerPrisma()));
  return row?.[column];
}

/** Whether a template of this category must not be sent because the workspace switched marketing messages off. */
export async function marketingTemplateOff(accountId: string, category: string | null | undefined, tx?: TenantTransaction): Promise<boolean> {
  return (await choice(accountId, category, 'marketing_enabled', tx)) === false;
}

/** Why the template with this local row must not be sent now, or null. No row: refused while marketing is off, as its category is not known. */
export async function marketingRefusal(accountId: string, row: { category?: string | null } | null | undefined, tx?: TenantTransaction): Promise<MarketingRefusal | null> {
  return await marketingTemplateOff(accountId, row ? row.category : 'MARKETING', tx) ? refusalFor(row) : null;
}

/** Whether the public API must not send a template of this category to a contact who opted out. */
export async function apiKeepsOptOuts(accountId: string, category: string | null | undefined): Promise<boolean> {
  return (await choice(accountId, category, 'api_opt_out_enabled')) === true;
}
