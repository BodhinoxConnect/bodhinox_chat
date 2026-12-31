// New leads of a lead form to a Google Sheet (backlog 55). 404 while AD_LEAD_SHEET_ENABLED is off, 503 while Meta ads are not
// enabled. Admins only, reading too: the rules name the workspace's spreadsheets.
// GET    { connected, rules }.
// PUT    { formId, enabled, spreadsheetId, sheet }: creates or replaces one form's rule. Switching it on needs what the CSV
//        export of leads needs (contacts.export, numbers not masked, contact_export in the plan), and Google must show the
//        sheet and take the column names first. Answers { connected, rules }.
// DELETE ?formId=: removes it. The sheet itself is left alone.
import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { resolvePhoneMask } from '@/lib/inbox/masking-apply';
import { metaAdsConfig } from '@/lib/meta-ads/config';
import { deleteLeadSheetRule, leadSheetSettings, LeadSheetRuleBody, LeadSheetRuleError, saveLeadSheetRule } from '@/lib/meta-ads/lead-sheet';
import { adLeadSheetEnabled } from '@/lib/meta-ads/lead-sheet-queue';
import { leadsErrorResponse, NO_STORE, notEnabledResponse } from '@/lib/meta-ads/leads-http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

function closed(): NextResponse | null {
  if (!adLeadSheetEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  return metaAdsConfig() ? null : notEnabledResponse();
}

function refused(code: LeadSheetRuleError['code'] | 'invalid_rule'): NextResponse {
  const message = code === 'invalid_rule' ? getT('Api.metaAds')('invalidRequest')
    : code === 'form_not_found' ? getT('Api.metaAds')('followupFormNotFound') : getT('Ads.leads.sheet.reason')(code);
  const status = code === 'form_not_found' ? 404 : code === 'google_unavailable' ? 502 : 400;
  // The reasons are written to follow a colon; alone they start with a capital.
  return NextResponse.json({ error: code, message: message.charAt(0).toUpperCase() + message.slice(1) }, { status, headers: NO_STORE });
}

async function admin() {
  const ctx = await requireRole('admin');
  const limit = await checkRateLimit(`admin:metaLeadSheet:${ctx.userId}`, RATE_LIMITS.adminAction);
  return { ctx, limited: limit.success ? null : rateLimitResponse(limit) };
}

export async function GET() {
  try {
    const off = closed();
    if (off) return off;
    const ctx = await requireRole('admin');
    return NextResponse.json(await withTenant(tenantOf(ctx), (tx) => leadSheetSettings(tx, ctx.accountId)), { headers: NO_STORE });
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
    const parsed = LeadSheetRuleBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return refused('invalid_rule');
    if (parsed.data.enabled) {
      // The sheet gets every answer with its phone number, like the export.
      await requirePermission(tenantOf(ctx), 'contacts.export');
      if (await resolvePhoneMask(tenantOf(ctx))) return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: NO_STORE });
    }
    return NextResponse.json(await saveLeadSheetRule({ ...tenantOf(ctx), userId: ctx.userId }, parsed.data), { headers: NO_STORE });
  } catch (error) {
    return error instanceof LeadSheetRuleError ? refused(error.code) : leadsErrorResponse(error);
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
    const deleted = await withTenant(tenantOf(ctx), (tx) => deleteLeadSheetRule(tx, ctx, formId));
    return deleted ? NextResponse.json({ ok: true }, { headers: NO_STORE }) : refused('form_not_found');
  } catch (error) {
    return leadsErrorResponse(error);
  }
}
