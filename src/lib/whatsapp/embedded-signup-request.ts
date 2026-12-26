// One Embedded Signup request, for the website (POST /api/whatsapp/embedded-signup, which lists the bodies and answers)
// and for the phone app's hand-off page (POST /api/mobile/handoff/complete). The caller has checked who is asking.
import { NextResponse } from 'next/server';

import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import type { TenantContext } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { demoWorkspaceResponse, isDemoWorkspace } from '@/lib/platform/demo';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { parseCoexistenceSignupRequest, parseEmbeddedSignupRequest } from './embedded-signup';
import {
  connectCoexistenceSignup,
  connectEmbeddedSignup,
  embeddedSignupConfigured,
  isTwoStepPin,
  retryEmbeddedSignupRegistration,
} from './embedded-signup-connect';

const t = getT('Api.embeddedSignup');
/** Each attempt spends a signup code and may set a new PIN; a few per hour per workspace is plenty. */
const ACCOUNT_LIMIT = { limit: 10, windowMs: 60 * 60_000 };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Tenant = TenantContext & { userId: string; role: AccountRole };

/** The admin role (throws 403), the demo workspace (its 403) and a server without the settings (503). null = allowed. */
export async function embeddedSignupRefusal(tenant: Tenant): Promise<NextResponse | null> {
  if (!hasMinRole(tenant.role, 'admin')) throw new ForbiddenError();
  // The demo workspace never connects a number (it must not message real people).
  if (await isDemoWorkspace(tenant)) return demoWorkspaceResponse();
  return embeddedSignupConfigured() ? null : NextResponse.json({ error: t('notConfigured'), code: 'notConfigured' }, { status: 503 });
}

/** Counts one attempt for the member and the workspace; the 429 when either has had too many. */
export async function embeddedSignupLimit(tenant: Tenant): Promise<NextResponse | null> {
  const userLimit = await checkRateLimit(`embeddedSignup:${tenant.userId}`, RATE_LIMITS.adminAction);
  if (!userLimit.success) return rateLimitResponse(userLimit);
  const accountLimit = await checkRateLimit(`embeddedSignupAccount:${tenant.accountId}`, ACCOUNT_LIMIT);
  return accountLimit.success ? null : rateLimitResponse(accountLimit);
}

/** Connects the number, or retries its registration with a PIN. Throws PlanLimitError over the plan's numbers. */
export async function embeddedSignupAnswer(tenant: Tenant, body: unknown): Promise<NextResponse> {
  const fields = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const pin = fields.pin === undefined || fields.pin === null || fields.pin === '' ? null : fields.pin;
  if (pin !== null && !isTwoStepPin(pin)) {
    return NextResponse.json({ error: t('invalidPin'), code: 'invalidPin' }, { status: 400 });
  }

  let result;
  if (fields.onboarding !== undefined) {
    const input = parseCoexistenceSignupRequest(body);
    if (!input) return NextResponse.json({ error: t('invalidRequest'), code: 'invalidRequest' }, { status: 400 });
    result = await connectCoexistenceSignup(tenant, input);
  } else if (fields.config_id !== undefined) {
    if (typeof fields.config_id !== 'string' || !UUID.test(fields.config_id) || pin === null) {
      return NextResponse.json({ error: t('invalidPin'), code: 'invalidPin' }, { status: 400 });
    }
    result = await retryEmbeddedSignupRegistration(tenant, { config_id: fields.config_id, pin });
  } else {
    const input = parseEmbeddedSignupRequest(body);
    if (!input) return NextResponse.json({ error: t('invalidRequest'), code: 'invalidRequest' }, { status: 400 });
    result = await connectEmbeddedSignup(tenant, input, { pin });
  }
  const headers = { 'Cache-Control': 'private, no-store' };
  if (!result.ok) {
    return NextResponse.json(
      {
        error: t(result.code),
        code: result.code,
        step: result.step,
        ...(result.meta ? { meta: result.meta } : {}),
        ...(result.pin ? { pin: result.pin } : {}),
        ...(result.config_id ? { config_id: result.config_id } : {}),
      },
      { status: result.status, headers }
    );
  }
  return NextResponse.json({ number: result.number, created: result.created, pin: result.pin }, { headers });
}
