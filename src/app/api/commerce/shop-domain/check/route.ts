// POST /api/commerce/shop-domain/check: look for the TXT record of a pending address now (admins, v1.4-f). 202 { ok: true }: the check
// runs in the worker. 404 while SHOP_CUSTOM_DOMAIN_ENABLED is off or there is no address, 409 once it is verified.

import { NextResponse } from 'next/server';
import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { shopCustomDomainEnabled } from '@/lib/commerce/shop-domain-config';
import { checkShopDomain } from '@/lib/commerce/shop-domains';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST() {
  if (!shopCustomDomainEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: noStore });
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`commerce:shop-domain:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    await checkShopDomain(tenantOf(ctx));
    return NextResponse.json({ ok: true }, { status: 202, headers: noStore });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
