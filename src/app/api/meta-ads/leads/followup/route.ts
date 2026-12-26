// The lead form auto-reply rules (ie-d). 404 while AD_LEAD_FOLLOWUP_ENABLED is off, 503 while Meta ads are not enabled.
// GET    — any member: { rules, templates, fields, dailyLimit }.
// PUT    { formId, enabled, templateName, templateLanguage?, whatsappConfigId?, variableMap, consentConfirmed, dailyLimit? } — admin:
//        creates or replaces one form's rule. It can not be on without the consent confirmation (400 consent_required).
//        dailyLimit (1 to 5000) is for all forms of the workspace. Answers { rule, dailyLimit }.
// DELETE ?formId= — admin: removes it.
import { NextResponse } from 'next/server';
import { getCurrentAccount, requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { metaAdsConfig } from '@/lib/meta-ads/config';
import {
  deleteLeadFollowupRule, leadFollowupDailyLimitTx, leadFollowupSettings, LeadFollowupRuleBody, LeadFollowupRuleError, saveLeadFollowupRule,
} from '@/lib/meta-ads/lead-followup';
import { adLeadFollowupEnabled } from '@/lib/meta-ads/lead-followup-flag';
import { leadsErrorResponse, NO_STORE, notEnabledResponse } from '@/lib/meta-ads/leads-http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

function closed(): NextResponse | null {
  if (!adLeadFollowupEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  return metaAdsConfig() ? null : notEnabledResponse();
}

function refused(code: string): NextResponse {
  const key = code === 'consent_required' ? 'followupConsentRequired'
    : code === 'form_not_found' ? 'followupFormNotFound'
      : code.startsWith('template_') ? 'followupTemplateRefused' : 'followupInvalid';
  return NextResponse.json({ error: code, message: getT('Api.metaAds')(key) }, { status: code === 'form_not_found' ? 404 : 400, headers: NO_STORE });
}

async function admin() {
  const ctx = await requireRole('admin');
  const limit = await checkRateLimit(`admin:metaLeadFollowup:${ctx.userId}`, RATE_LIMITS.adminAction);
  return { ctx, limited: limit.success ? null : rateLimitResponse(limit) };
}

export async function GET() {
  try {
    const off = closed();
    if (off) return off;
    const ctx = await getCurrentAccount();
    return NextResponse.json(await withTenant(tenantOf(ctx), (tx) => leadFollowupSettings(tx, ctx.accountId)), { headers: NO_STORE });
  } catch (error) {
    return leadsErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const off = closed();
    if (off) return off;
    const { ctx, limited } = await admin();
    if (limited) return limited;
    const parsed = LeadFollowupRuleBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success)
      return refused(parsed.error.issues.some((issue) => issue.message === 'consent_required') ? 'consent_required' : 'invalid_rule');
    const saved = await withTenant(tenantOf(ctx), async (tx) => ({
      rule: await saveLeadFollowupRule(tx, ctx, parsed.data), dailyLimit: await leadFollowupDailyLimitTx(tx, ctx.accountId),
    }));
    return NextResponse.json(saved, { headers: NO_STORE });
  } catch (error) {
    return error instanceof LeadFollowupRuleError ? refused(error.code) : leadsErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const off = closed();
    if (off) return off;
    const { ctx, limited } = await admin();
    if (limited) return limited;
    const formId = new URL(request.url).searchParams.get('formId') ?? '';
    if (!/^\d{1,32}$/.test(formId)) return refused('invalid_rule');
    const deleted = await withTenant(tenantOf(ctx), (tx) => deleteLeadFollowupRule(tx, ctx, formId));
    return deleted ? NextResponse.json({ ok: true }, { headers: NO_STORE }) : refused('form_not_found');
  } catch (error) {
    return leadsErrorResponse(error);
  }
}
