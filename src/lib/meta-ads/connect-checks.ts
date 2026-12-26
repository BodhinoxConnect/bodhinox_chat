// What must hold before a Meta ads sign-in is taken, for the website (POST /api/meta-ads/connect) and for the phone app's
// hand-off page (POST /api/mobile/handoff/complete). The caller has checked metaAdsConfig() and who is asking.
import type { NextResponse } from 'next/server';
import { ForbiddenError } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { demoWorkspaceResponse, isDemoWorkspace } from '@/lib/platform/demo';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import type { MetaAdsActor } from './connection';
import { requireMetaAdsPlan } from './http';

/** Each attempt is one login; a few per hour per workspace is plenty. */
const ACCOUNT_LIMIT = { limit: 10, windowMs: 60 * 60_000 };

/** The plan (throws 402), the admin role (throws 403) and the demo workspace (its 403). null = allowed. */
export async function metaAdsConnectRefusal(actor: MetaAdsActor): Promise<NextResponse | null> {
  await requireMetaAdsPlan(actor);
  if (!hasMinRole(actor.role, 'admin')) throw new ForbiddenError();
  // The demo workspace never connects Meta Ads.
  return (await isDemoWorkspace({ accountId: actor.accountId, userId: actor.userId, role: actor.role })) ? demoWorkspaceResponse() : null;
}

/** Counts one attempt for the member and the workspace; the 429 when either has had too many. */
export async function metaAdsConnectLimit(actor: MetaAdsActor): Promise<NextResponse | null> {
  const userLimit = await checkRateLimit(`metaAdsConnect:${actor.userId}`, RATE_LIMITS.adminAction);
  if (!userLimit.success) return rateLimitResponse(userLimit);
  const accountLimit = await checkRateLimit(`metaAdsConnectAccount:${actor.accountId}`, ACCOUNT_LIMIT);
  return accountLimit.success ? null : rateLimitResponse(accountLimit);
}
