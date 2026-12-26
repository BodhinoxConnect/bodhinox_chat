// S10b: the workspace's two choices about marketing templates (consent_settings, saved with the opt-out words). Server only.
//
//   marketing_enabled    off: no WhatsApp marketing template is sent, whoever or whatever sends it
//   api_opt_out_enabled  on: a marketing template sent with POST /api/v1/messages is refused for a contact who opted out
//                        (the API's campaigns always leave those people out, whatever this says)
//
// marketingTemplateOff is the one check. It stands right before each way a template leaves: automations/meta-send
// (rules, flows, sequences, store messages, AI), whatsapp/send-message (inbox, public API), whatsapp/broadcast-core (each
// person of a campaign) and broadcasts/test-send. Campaign creation, resume and "send now" ask it too, so a member hears
// it at once. Utility and authentication templates always go on, and so does a template with no local row: its category is
// not known, the rule every other marketing check follows. Nothing is read while WHATSAPP_CONSENT_SETTINGS_ENABLED is off.
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { whatsappConsentSettingsEnabled } from './consent-status-flag';

/** The code of every refusal, and the reason a campaign is paused for. */
export const MARKETING_OFF = 'marketing_off';
export const MARKETING_OFF_MESSAGE = 'Marketing messages are switched off for this workspace';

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

/** Whether the public API must not send a template of this category to a contact who opted out. */
export async function apiKeepsOptOuts(accountId: string, category: string | null | undefined): Promise<boolean> {
  return (await choice(accountId, category, 'api_opt_out_enabled')) === true;
}
