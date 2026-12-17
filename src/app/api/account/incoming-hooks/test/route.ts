// POST /api/account/incoming-hooks/test { config, sample } (v1.2-d, admins only): a dry run. Maps the pasted sample
// with the settings on screen and says what a real post would do now. Writes, queues and sends nothing.

import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { withTenant } from '@/lib/db/tenant';
import { incomingHooksEnabled, MAX_BODY_BYTES, MAX_SAMPLE_CHARS } from '@/lib/integrations/incoming-hooks/config';
import { hookError, hookNotFound, jsonBody, noStore } from '@/lib/integrations/incoming-hooks/http';
import { previewHookAction } from '@/lib/integrations/incoming-hooks/job';
import { extractFields, HookInputError } from '@/lib/integrations/incoming-hooks/mapping';
import { validateHookConfig } from '@/lib/integrations/incoming-hooks/store';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function POST(request: Request) {
  if (!incomingHooksEnabled()) return hookNotFound();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:incomingHook:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) throw new HookInputError('invalid_sample');
    const { config: input, sample } = await jsonBody(request);
    if (!sample || typeof sample !== 'object' || Array.isArray(sample) || JSON.stringify(sample).length > MAX_SAMPLE_CHARS)
      throw new HookInputError('invalid_sample');
    const config = await withTenant(tenantOf(ctx), (tx) => validateHookConfig(tx, ctx.accountId, input));
    const fields = extractFields(config.mapping, sample, config.default_country_code);
    const { would, reason } = await previewHookAction(ctx.accountId, config, fields);
    return NextResponse.json({
      phone: fields.phone, name: fields.name, email: fields.email, consent: fields.consent,
      variables: fields.variables, custom_fields: fields.custom, would, reason,
    }, { headers: noStore });
  } catch (err) {
    return hookError(err);
  }
}
