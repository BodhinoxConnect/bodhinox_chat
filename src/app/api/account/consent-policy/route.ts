// GET /api/account/consent-policy (any member): 200 { opt_out_blocks: marketing | marketing_and_utility |
//   all_automated, policy_version: string | null } (defaults when never saved). Read as the member, under RLS.
// PUT (admins and owners): replaces both; the label is trimmed, at most 40 characters, empty is null. The opt-out
//   words and replies of the same settings row stay as saved. One audit row. 400 { error, code: invalid_policy }.
//   CSRF/mutation origin is enforced by src/proxy.ts. Behind CONSENT_STATUS_V2_ENABLED (404 when off, before the
//   session is read); the app uses that 404 to keep the v1.1-i screens hidden.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  consentStatusV2Enabled, ConsentPolicyError, parseConsentPolicyInput, readConsentPolicy, saveConsentPolicy,
} from '@/lib/contacts/consent-events';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });

export async function GET() {
  if (!consentStatusV2Enabled()) return off();
  try {
    const ctx = await requireRole('viewer');
    return NextResponse.json(await readConsentPolicy(tenantOf(ctx)), { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!consentStatusV2Enabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`consentPolicy:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const policy = parseConsentPolicyInput(await request.json().catch(() => null));
    return NextResponse.json(await saveConsentPolicy(tenantOf(ctx), policy), { headers });
  } catch (error) {
    if (error instanceof ConsentPolicyError)
      return NextResponse.json({ error: error.code, code: error.code }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
