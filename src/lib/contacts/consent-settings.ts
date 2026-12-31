// v1.1-h: the workspace's WhatsApp opt-out / opt-in settings (consent_settings). Server only.
//
//   opt_out_keywords / opt_in_keywords  up to 20 own words each, added to the built-in set
//   opt_out_reply / opt_in_reply        one confirmation each way, or none
//   resubscribe_button / _label         one button under the opt-out reply; only its exact id opts back in
//   all_channels                        STOP and START count on WhatsApp, Instagram and Messenger together
//   marketing_enabled / api_opt_out_enabled  S10b, read by ./marketing-off. A save that leaves one out keeps it.
//
// Admins write it. Everything is read only while WHATSAPP_CONSENT_SETTINGS_ENABLED is exactly `true` (web and
// worker); with the switch off a saved row is inert. Instagram's own words, replies and flows stay in
// instagram_consent_settings (./channel-consent).
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { STAGE5_LIMITS } from '@/types';
import { keywordList } from './channel-consent';
import { consentKeyword } from './consent';

export { whatsappConsentSettingsEnabled } from './consent-status-flag';

export interface WhatsAppConsentSettings {
  opt_out_keywords: string[];
  opt_in_keywords: string[];
  opt_out_reply: string | null;
  opt_in_reply: string | null;
  resubscribe_button: boolean;
  resubscribe_label: string | null;
  all_channels: boolean;
  /** S10b: false = no marketing template is sent from this workspace. */
  marketing_enabled: boolean;
  /** S10b: true = a marketing template sent through the public API is refused for a contact who opted out. */
  api_opt_out_enabled: boolean;
}

/** What a save carries. The last two are kept as saved when absent: a client from before them must not change them. */
export type WhatsAppConsentInput = Omit<WhatsAppConsentSettings, 'marketing_enabled' | 'api_opt_out_enabled'>
  & Partial<Pick<WhatsAppConsentSettings, 'marketing_enabled' | 'api_opt_out_enabled'>>;

export const DEFAULT_WHATSAPP_CONSENT_SETTINGS: WhatsAppConsentSettings = {
  opt_out_keywords: [], opt_in_keywords: [], opt_out_reply: null, opt_in_reply: null,
  resubscribe_button: false, resubscribe_label: null, all_channels: false,
  marketing_enabled: true, api_opt_out_enabled: false,
};

/** Meta's reply-button title limit. */
export const RESUBSCRIBE_LABEL_CHARS = 20;
export const RESUBSCRIBE_DEFAULT_LABEL = 'Resubscribe';

const RESUBSCRIBE_ID = /^bnx_resub:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** The button's id names the customer's own opt-out message, so it cannot be reused for anyone else. */
export function resubscribeButtonId(stopMessageId: string): string {
  return `bnx_resub:${stopMessageId.toLowerCase()}`;
}

/** The opt-out message a tapped button id names, or null for any other id. Pure; not proof of anything by itself. */
export function parseResubscribeButtonId(replyId: string | null | undefined): string | null {
  return replyId?.match(RESUBSCRIBE_ID)?.[1].toLowerCase() ?? null;
}

export type WhatsAppConsentSettingsErrorCode = 'invalid_keywords' | 'invalid_reply' | 'invalid_button' | 'invalid_setting';

export class WhatsAppConsentSettingsError extends Error {
  constructor(readonly code: WhatsAppConsentSettingsErrorCode) {
    super(code);
    this.name = 'WhatsAppConsentSettingsError';
  }
}

function words(value: unknown): string[] {
  try {
    return keywordList(value);
  } catch {
    throw new WhatsAppConsentSettingsError('invalid_keywords');
  }
}

function text(value: unknown, max: number, code: WhatsAppConsentSettingsErrorCode): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new WhatsAppConsentSettingsError(code);
  const trimmed = value.trim();
  // PostgreSQL text cannot hold NUL.
  if (trimmed.length > max || trimmed.includes('\u0000')) throw new WhatsAppConsentSettingsError(code);
  return trimmed || null;
}

function flag(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new WhatsAppConsentSettingsError('invalid_button');
  return value;
}

/** An S10b field: undefined when absent, which keeps the saved value. */
function keptFlag(value: unknown): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') throw new WhatsAppConsentSettingsError('invalid_setting');
  return value;
}

/** Validates a PUT /api/account/consent-settings body. Pure. */
export function parseWhatsAppConsentSettingsInput(body: unknown): WhatsAppConsentInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new WhatsAppConsentSettingsError('invalid_keywords');
  const input = body as Record<string, unknown>;
  const optOut = words(input.opt_out_keywords);
  const optIn = words(input.opt_in_keywords);
  // One word cannot do both, and an opt-in word that already reads as an opt-out could never opt in.
  if (optIn.some((word) => optOut.includes(word) || consentKeyword(word) === 'opt_out'))
    throw new WhatsAppConsentSettingsError('invalid_keywords');
  // Opt-out wins, so an own opt-out word that is a built-in opt-in (START) would opt out whoever tries to come back.
  if (optOut.some((word) => consentKeyword(word) === 'opt_in')) throw new WhatsAppConsentSettingsError('invalid_keywords');
  const settings: WhatsAppConsentInput = {
    opt_out_keywords: optOut,
    opt_in_keywords: optIn,
    opt_out_reply: text(input.opt_out_reply, STAGE5_LIMITS.consentReplyChars, 'invalid_reply'),
    opt_in_reply: text(input.opt_in_reply, STAGE5_LIMITS.consentReplyChars, 'invalid_reply'),
    resubscribe_button: flag(input.resubscribe_button),
    resubscribe_label: text(input.resubscribe_label, RESUBSCRIBE_LABEL_CHARS, 'invalid_button'),
    all_channels: flag(input.all_channels),
    marketing_enabled: keptFlag(input.marketing_enabled),
    api_opt_out_enabled: keptFlag(input.api_opt_out_enabled),
  };
  // The button sits under the opt-out reply, so it needs one.
  if (settings.resubscribe_button && !settings.opt_out_reply) throw new WhatsAppConsentSettingsError('invalid_button');
  return settings;
}

/** The settings inside an existing tenant transaction; defaults when never saved. */
export async function readWhatsAppConsentSettings(tx: TenantTransaction, accountId: string): Promise<WhatsAppConsentSettings> {
  const rows = await tx.$queryRaw<WhatsAppConsentSettings[]>`SELECT opt_out_keywords, opt_in_keywords, opt_out_reply, opt_in_reply,
      resubscribe_button, resubscribe_label, all_channels, marketing_enabled, api_opt_out_enabled
    FROM consent_settings WHERE account_id=${accountId}::uuid`;
  return rows[0] ?? { ...DEFAULT_WHATSAPP_CONSENT_SETTINGS };
}

/** Members read the settings as themselves. */
export function loadWhatsAppConsentSettings(tenant: TenantContext): Promise<WhatsAppConsentSettings> {
  return withTenant(tenant, (tx) => readWhatsAppConsentSettings(tx, tenant.accountId));
}

/** The worker's read for inbound processing. */
export function workerWhatsAppConsentSettings(accountId: string): Promise<WhatsAppConsentSettings> {
  return withTenant({ accountId, role: 'owner' }, (tx) => readWhatsAppConsentSettings(tx, accountId), getWorkerPrisma());
}

/** Whether the workspace chose that a STOP or START counts on every channel (switch on). Worker. */
export async function stopOnAllChannels(accountId: string): Promise<boolean> {
  return whatsappConsentSettingsEnabled() && (await workerWhatsAppConsentSettings(accountId)).all_channels;
}

/** Saves the settings as the admin (RLS admin write) with one audit row: counts and on/off only, never the words or texts. */
export function saveWhatsAppConsentSettings(tenant: TenantContext, settings: WhatsAppConsentInput): Promise<WhatsAppConsentSettings> {
  const marketing = settings.marketing_enabled ?? null, apiOptOut = settings.api_opt_out_enabled ?? null;
  return withTenant(tenant, async (tx) => {
    await tx.$executeRaw`INSERT INTO consent_settings(account_id, opt_out_keywords, opt_in_keywords, opt_out_reply, opt_in_reply,
        resubscribe_button, resubscribe_label, all_channels, marketing_enabled, api_opt_out_enabled, updated_by)
      VALUES(${tenant.accountId}::uuid, ${settings.opt_out_keywords}::text[], ${settings.opt_in_keywords}::text[],
        ${settings.opt_out_reply}, ${settings.opt_in_reply}, ${settings.resubscribe_button}, ${settings.resubscribe_label},
        ${settings.all_channels}, COALESCE(${marketing}::boolean, true), COALESCE(${apiOptOut}::boolean, false), ${tenant.userId ?? null}::uuid)
      ON CONFLICT(account_id) DO UPDATE SET opt_out_keywords=EXCLUDED.opt_out_keywords, opt_in_keywords=EXCLUDED.opt_in_keywords,
        opt_out_reply=EXCLUDED.opt_out_reply, opt_in_reply=EXCLUDED.opt_in_reply, resubscribe_button=EXCLUDED.resubscribe_button,
        resubscribe_label=EXCLUDED.resubscribe_label, all_channels=EXCLUDED.all_channels,
        marketing_enabled=COALESCE(${marketing}::boolean, consent_settings.marketing_enabled),
        api_opt_out_enabled=COALESCE(${apiOptOut}::boolean, consent_settings.api_opt_out_enabled), updated_by=EXCLUDED.updated_by`;
    const saved = await readWhatsAppConsentSettings(tx, tenant.accountId);
    const audit = JSON.stringify({
      opt_out_keywords: settings.opt_out_keywords.length, opt_in_keywords: settings.opt_in_keywords.length,
      opt_out_reply: settings.opt_out_reply !== null, opt_in_reply: settings.opt_in_reply !== null,
      resubscribe_button: settings.resubscribe_button, all_channels: settings.all_channels,
      marketing_enabled: saved.marketing_enabled, api_opt_out_enabled: saved.api_opt_out_enabled,
    });
    await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
      VALUES(${tenant.accountId}::uuid, ${tenant.userId ?? null}::uuid, 'consent_settings.updated', ${tenant.accountId}, ${audit}::jsonb)`;
    return saved;
  });
}
