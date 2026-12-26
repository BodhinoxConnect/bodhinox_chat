// The workspace's inbox rules (A04, 238 and 206; src/lib/inbox/inbox-rules.ts). Admins and owners only, because a rule can hold a
// phone number. 404 not_available while INBOX_RULES_ENABLED is off.
// GET: 200 { rules: InboxRule[] } in their order; InboxRule = { id, name, position, enabled, conditions, result: label | ignore,
//   label_id, created_at, updated_at }.
// POST { name, conditions, result, label_id? (needed for label) }: 201 { rule }, last in the list and turned off (PATCH turns it on);
//   400 invalid_name | invalid_enabled | invalid_conditions | invalid_result | invalid_label | ignore_needs_sender (ignore without a
//   tag or a contact field with a value) | unknown_label | unknown_tag | unknown_number | unknown_field; 409 limit (30).
// A member whose phone numbers are masked (a custom role) reads phone conditions masked, in every answer of these routes, and gets
//   403 conditions_masked for setting or changing one; what they read may be sent back unchanged.
// PUT { ids }, every rule exactly once: 200 { rules }; 400 invalid_order. CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { createInboxRule, INBOX_RULE_WRITE_LIMIT, listInboxRules, reorderInboxRules } from '@/lib/inbox/inbox-rules';
import { inboxRuleError, inboxRulesOff, noStore } from '@/lib/inbox/inbox-rules-http';
import { inboxRulesEnabled } from '@/lib/inbox/resolve-flags';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    if (!inboxRulesEnabled()) return inboxRulesOff();
    return NextResponse.json({ rules: await listInboxRules(tenantOf(ctx)) }, { headers: noStore });
  } catch (error) {
    return inboxRuleError(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!inboxRulesEnabled()) return inboxRulesOff();
    const limit = await checkRateLimit(`inboxRules:${ctx.userId}`, INBOX_RULE_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json({ rule: await createInboxRule(tenantOf(ctx), await request.json().catch(() => null)) }, { status: 201, headers: noStore });
  } catch (error) {
    return inboxRuleError(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!inboxRulesEnabled()) return inboxRulesOff();
    const limit = await checkRateLimit(`inboxRules:${ctx.userId}`, INBOX_RULE_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json({ rules: await reorderInboxRules(tenantOf(ctx), await request.json().catch(() => null)) }, { headers: noStore });
  } catch (error) {
    return inboxRuleError(error);
  }
}
