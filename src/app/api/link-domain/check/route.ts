// POST /api/link-domain/check: look for the TXT record of the tracked links' own address now (admins, backlog 87). 202 { ok: true }:
// the check runs in the worker. 404 while LINK_CUSTOM_DOMAIN_ENABLED is off or there is no address, 409 once it is verified.

import { NextResponse } from 'next/server';
import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { linkCustomDomainEnabled } from '@/lib/commerce/shop-domain-config';
import { checkShopDomain } from '@/lib/commerce/shop-domains';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST() {
  if (!linkCustomDomainEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: noStore });
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`link-domain:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    await checkShopDomain(tenantOf(ctx), 'links');
    return NextResponse.json({ ok: true }, { status: 202, headers: noStore });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
