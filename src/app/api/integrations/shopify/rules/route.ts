// PUT /api/integrations/shopify/rules { event, enabled, template_name,
// template_language, whatsapp_config_id, delay_minutes, variable_map, sms_template_id?, fallback? } — admin.
// fallback: { rule, optOutInText? } | null, the backup SMS (v2.3-d); left out, the stored one stays. Refused: 400 or 409 { error, code, field }.
// Creates or replaces the Shopify rule for one event. The template must be
// approved (and on the chosen number's WhatsApp Business account); variables map
// to the supported event fields only.

import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { fallbackErrorResponse } from '@/lib/fallback/save';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { shopifyConfig } from '@/lib/integrations/shopify/config';
import { CommerceRuleInputError, stopRemindersOfRule } from '@/lib/integrations/commerce-rules';
import { RuleBody, saveShopifyRule, ShopifyRuleError } from '@/lib/integrations/shopify/rules';

export const runtime = 'nodejs';
const headers = { 'Cache-Control': 'private, no-store' };

export async function PUT(request: Request) {
  try {
    if (!shopifyConfig()) return NextResponse.json({ error: 'not_configured' }, { status: 503, headers });
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`shopifyRules:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = RuleBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'invalid_rule' }, { status: 400, headers });
    try {
      const rule = await withTenant(tenantOf(ctx), (tx) => saveShopifyRule(tx, ctx.accountId, parsed.data));
      if (!parsed.data.enabled) await stopRemindersOfRule(ctx.accountId, 'shopify', parsed.data.event);
      return NextResponse.json({ rule }, { headers });
    } catch (error) {
      if (error instanceof CommerceRuleInputError) return NextResponse.json({ error: error.code }, { status: 400, headers });
      if (error instanceof ShopifyRuleError) return NextResponse.json({ error: error.reason }, { status: 400, headers });
      throw error;
    }
  } catch (error) {
    return fallbackErrorResponse(error) ?? toErrorResponse(error);
  }
}
