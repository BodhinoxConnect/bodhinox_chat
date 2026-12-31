// GET /api/account/consent-settings (any member): the workspace's WhatsApp opt-out / opt-in settings:
//   200 { settings: { opt_out_keywords, opt_in_keywords, opt_out_reply, opt_in_reply, resubscribe_button,
//   resubscribe_label, all_channels, marketing_enabled, api_opt_out_enabled }, built_in: { opt_out, opt_in }, limits, default_label,
//   channels: { instagram, messenger } } (defaults when never saved). Read as the member, under RLS.
// PUT (admins and owners): replaces them with the same shape; absent fields are empty or off, except the last two
//   (S10b: marketing templates on or off; the public API's marketing templates skip opted-out contacts), which stay as saved. Keywords: up to
//   20 each, 1-50 characters, stored trimmed and lowercased; a word cannot be in both lists, and a word that is a
//   built-in opt-out cannot be an opt-in word, nor the reverse. Replies: up to 1,000 characters. The button needs an opt-out reply
//   and its label is up to 20 characters. Writes one audit row (counts and on/off only).
//   400 { error, code: invalid_keywords | invalid_reply | invalid_button | invalid_setting }.
//   CSRF/mutation origin is enforced by src/proxy.ts. Behind WHATSAPP_CONSENT_SETTINGS_ENABLED (404 when off,
//   before the session is read).
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getEntitlements } from '@/lib/billing/entitlements';
import { BUILT_IN_OPT_IN, BUILT_IN_OPT_OUT } from '@/lib/contacts/consent';
import {
  loadWhatsAppConsentSettings,
  parseWhatsAppConsentSettingsInput,
  RESUBSCRIBE_DEFAULT_LABEL,
  RESUBSCRIBE_LABEL_CHARS,
  saveWhatsAppConsentSettings,
  whatsappConsentSettingsEnabled,
  WhatsAppConsentSettingsError,
  type WhatsAppConsentSettings,
} from '@/lib/contacts/consent-settings';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { instagramEnabled } from '@/lib/instagram/config';
import { messengerConfig } from '@/lib/messenger/config';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { STAGE5_LIMITS } from '@/types';

const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });
/** Offered to this workspace: set up on the server, and in its plan. */
const messengerAvailable = async (tenant: TenantContext) => messengerConfig() !== null
  && (await withTenant(tenant, (tx) => getEntitlements(tx, tenant.accountId))).features.messenger === true;
const answer = async (tenant: TenantContext, settings: WhatsAppConsentSettings) => NextResponse.json({
  settings,
  built_in: { opt_out: BUILT_IN_OPT_OUT, opt_in: BUILT_IN_OPT_IN },
  limits: {
    keywords: STAGE5_LIMITS.consentKeywords, keyword_chars: STAGE5_LIMITS.consentKeywordChars,
    reply_chars: STAGE5_LIMITS.consentReplyChars, label_chars: RESUBSCRIBE_LABEL_CHARS,
  },
  default_label: RESUBSCRIBE_DEFAULT_LABEL,
  channels: { instagram: instagramEnabled(), messenger: await messengerAvailable(tenant) },
}, { headers });

export async function GET() {
  if (!whatsappConsentSettingsEnabled()) return off();
  try {
    const ctx = await requireRole('viewer');
    const tenant = tenantOf(ctx);
    return await answer(tenant, await loadWhatsAppConsentSettings(tenant));
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!whatsappConsentSettingsEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`consentSettings:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const settings = parseWhatsAppConsentSettingsInput(await request.json().catch(() => null));
    const tenant = tenantOf(ctx);
    return await answer(tenant, await saveWhatsAppConsentSettings(tenant, settings));
  } catch (error) {
    if (error instanceof WhatsAppConsentSettingsError)
      return NextResponse.json({ error: error.code, code: error.code }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
