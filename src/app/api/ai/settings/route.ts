// GET /api/ai/settings (admins and owners, 'ai.settings') — the workspace's AI
//   assistant switches: 200 { settings, deployment_enabled, configured,
//   holding_message_default } (the standard holding message in the workspace
//   language, shown when settings.holding_message is null), rewrite_available (AI_REWRITE_ENABLED is
//   on, so the Polish switch is worth showing) and, only while VOICE_TRANSCRIPTS_ENABLED is on,
//   settings.transcripts_enabled and transcripts_available (a speech-to-text provider is set up too).
//   goods_orders_available (left-d): AI_ORDER_TAKING_ENABLED is on; only then settings.goods_orders_enabled is in the answer.
//   call_details_available (v3.4-b): AI_CONTACT_DETAILS_V2_ENABLED is on; only then settings.call_details_enabled and
//   settings.call_detail_fields are in the answer.
//   auto_translate (v3.4-c): only while AI_AUTO_TRANSLATE_ENABLED is on, with settings.auto_translate_enabled and
//   settings.auto_translate_daily_limit: { estimate: { messages, credits }, used_today, paused: 'credits' | 'tokens' | 'daily' | null }.
//   A workspace that never saved has every feature off.
// PUT /api/ai/settings (admins and owners, 'ai.settings') — any of
//   { summaries_enabled, suggestions_enabled, assessment_enabled,
//     insights_enabled: boolean, monthly_token_cap: positive integer | null,
//     holding_message: string (1-300 characters, no placeholders) | null,
//     rewrite_enabled: boolean, rewrite_brand_tone: string (1-300 characters) | null }
//   (the two rewrite keys are ignored while AI_REWRITE_ENABLED is off), transcripts_enabled: boolean
//   (ignored while VOICE_TRANSCRIPTS_ENABLED is off), goods_orders_enabled: boolean (ignored while AI_ORDER_TAKING_ENABLED is off),
//   call_details_enabled: boolean and call_detail_fields: at most 10 different of 'name', 'email', 'company', 'custom:<custom field id>'
//   (both ignored while AI_CONTACT_DETAILS_V2_ENABLED is off), auto_translate_enabled: boolean and auto_translate_daily_limit: 1 to 10000
//   (both ignored while AI_AUTO_TRANSLATE_ENABLED is off).
//   Audited as 'ai.settings_updated'. Turning a feature on calls no provider:
//   it still needs the deployment switch and a configured key. 200 (same shape
//   as GET); 400 invalid. Session and CSRF are enforced by the proxy.

import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { aiDeploymentEnabled } from '@/lib/ai/gate';
import { aiConfigured, parseSettingsPatch, readAiSettings, writeAiSettings, type AiWorkspaceSettings } from '@/lib/ai/settings';
import { aiRewriteEnabled } from '@/lib/ai/assist/rewrite-flag';
import { voiceTranscriptsEnabled } from '@/lib/ai/transcribe/flag';
import { aiOrderTakingEnabled } from '@/lib/ai/rich-replies-flag';
import { aiContactDetailsEnabled } from '@/lib/ai/contact-details-flag';
import { autoTranslateEnabled } from '@/lib/ai/auto-translate-flag';
import { autoTranslateOverview } from '@/lib/ai/auto-translate';
import { transcribeConfigured } from '@/lib/ai/transcribe/runtime';
import { holdingMessageDefaultFor } from '@/lib/ai/holding-message';
import { getT } from '@/lib/i18n/translate';

const t = getT('Api');
const noStore = { 'Cache-Control': 'private, no-store' };

/** While VOICE_TRANSCRIPTS_ENABLED is off the answer has no trace of transcripts (v1.5-a); the goods order switch goes only with AI_ORDER_TAKING_ENABLED (left-d), the call details only with AI_CONTACT_DETAILS_V2_ENABLED (v3.4-b), automatic translation only with AI_AUTO_TRANSLATE_ENABLED (v3.4-c). */
function settingsView({ transcripts_enabled, goods_orders_enabled, call_details_enabled, call_detail_fields, auto_translate_enabled, auto_translate_daily_limit, ...rest }: AiWorkspaceSettings) {
  const settings = { ...rest, ...(aiOrderTakingEnabled() ? { goods_orders_enabled } : {}),
    ...(aiContactDetailsEnabled() ? { call_details_enabled, call_detail_fields } : {}),
    ...(autoTranslateEnabled() ? { auto_translate_enabled, auto_translate_daily_limit } : {}) };
  return voiceTranscriptsEnabled()
    ? { settings: { ...settings, transcripts_enabled }, transcripts_available: transcribeConfigured() }
    : { settings };
}

/** The saved settings with what the page shows around them. */
async function pageView(tx: TenantTransaction, accountId: string, settings: AiWorkspaceSettings) {
  return {
    ...settingsView(settings),
    deployment_enabled: aiDeploymentEnabled(),
    configured: await aiConfigured(tx, accountId),
    holding_message_default: await holdingMessageDefaultFor(tx, accountId),
    rewrite_available: aiRewriteEnabled(),
    goods_orders_available: aiOrderTakingEnabled(),
    call_details_available: aiContactDetailsEnabled(),
    ...(autoTranslateEnabled() ? { auto_translate: await autoTranslateOverview(tx, accountId, settings.auto_translate_daily_limit) } : {}),
  };
}

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'ai.settings');
    const view = await withTenant(tenantOf(ctx), async (tx) => pageView(tx, ctx.accountId, await readAiSettings(tx, ctx.accountId)));
    return NextResponse.json(view, { headers: noStore });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    await requirePermission(tenantOf(ctx), 'ai.settings');
    const limit = await checkRateLimit(`ai-settings:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const patch = parseSettingsPatch(await request.json().catch(() => null));
    if (!patch) return NextResponse.json({ error: t('common.invalidRequestBody'), code: 'invalid' }, { status: 400 });
    const view = await withTenant(tenantOf(ctx), async (tx) =>
      pageView(tx, ctx.accountId, await writeAiSettings(tx, { accountId: ctx.accountId, userId: ctx.userId }, patch)));
    return NextResponse.json(view, { headers: noStore });
  } catch (error) {
    return toErrorResponse(error);
  }
}
