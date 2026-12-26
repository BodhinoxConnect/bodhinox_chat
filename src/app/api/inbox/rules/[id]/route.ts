// One inbox rule (A04, 238 and 206), admins and owners only. 404 not_found (also another workspace's), or not_available while
// INBOX_RULES_ENABLED is off.
// PATCH { name?, enabled?, conditions?, result?, label_id? } changes what is given: 200 { rule }; 400 and 403 as POST /api/inbox/rules.
//   Send only { enabled } to turn a rule on or off: tags, numbers, fields and the label are checked when they are given and when
//   the rule is turned on, so a rule whose tag was deleted can still be turned off.
// DELETE: 200 { ok: true }. CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { deleteInboxRule, INBOX_RULE_WRITE_LIMIT, updateInboxRule } from '@/lib/inbox/inbox-rules';
import { inboxRuleError, inboxRulesOff, noStore } from '@/lib/inbox/inbox-rules-http';
import { inboxRulesEnabled } from '@/lib/inbox/resolve-flags';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin');
    if (!inboxRulesEnabled()) return inboxRulesOff();
    const limit = await checkRateLimit(`inboxRules:${ctx.userId}`, INBOX_RULE_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    return NextResponse.json({ rule: await updateInboxRule(tenantOf(ctx), id, await request.json().catch(() => null)) }, { headers: noStore });
  } catch (error) {
    return inboxRuleError(error);
  }
}

export async function DELETE(_request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin');
    if (!inboxRulesEnabled()) return inboxRulesOff();
    const limit = await checkRateLimit(`inboxRules:${ctx.userId}`, INBOX_RULE_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    await deleteInboxRule(tenantOf(ctx), id);
    return NextResponse.json({ ok: true }, { headers: noStore });
  } catch (error) {
    return inboxRuleError(error);
  }
}
