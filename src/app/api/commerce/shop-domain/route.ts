// /api/commerce/shop-domain: the shop's own web address (v1.4-f). 404 while SHOP_CUSTOM_DOMAIN_ENABLED is off.
// GET (agents and above) 200 { domain: { id, hostname, status, checkError, lastCheckedAt, records, url } | null, shopSaved }
// POST { hostname } (admins) claims an address: 201 like GET; 400 invalid_domain | domain_needs_subdomain,
//   409 domain_taken | domain_exists | shop_not_set_up, as { error, code }.
// DELETE (admins) takes it off: 200 like GET. An active address stops working at once here, within 60 seconds elsewhere.
// Mutations pass the proxy's session, origin and CSRF check like every dashboard route.

import { NextResponse } from 'next/server';
import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { revalidateShop } from '@/lib/commerce/shop-cache';
import { shopCustomDomainEnabled } from '@/lib/commerce/shop-domain-config';
import { claimShopDomain, getShopDomain, removeShopDomain } from '@/lib/commerce/shop-domains';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const noStore = { 'Cache-Control': 'no-store' };
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers: noStore });

export async function GET() {
  if (!shopCustomDomainEnabled()) return off();
  try {
    return NextResponse.json(await getShopDomain(tenantOf(await requireRole('agent'))), { headers: noStore });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!shopCustomDomainEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`commerce:shop-domain:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = await request.json().catch(() => null) as { hostname?: unknown } | null;
    const reply = await claimShopDomain({ ...tenantOf(ctx), userId: ctx.userId }, body?.hostname);
    revalidateShop(ctx.accountId);
    return NextResponse.json(reply, { status: 201, headers: noStore });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function DELETE() {
  if (!shopCustomDomainEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`commerce:shop-domain:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    await removeShopDomain({ ...tenantOf(ctx), userId: ctx.userId });
    revalidateShop(ctx.accountId);
    return NextResponse.json({ domain: null, shopSaved: true }, { headers: noStore });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
