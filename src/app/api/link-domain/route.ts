// /api/link-domain: the workspace's own address for its tracked links (backlog 87). 404 while LINK_CUSTOM_DOMAIN_ENABLED is off.
// GET (agents and above) 200 { domain: { id, hostname, status, checkError, lastCheckedAt, records, url: null } | null, shopSaved: true }
// POST { hostname } (admins) claims an address: 201 like GET; 400 invalid_domain | domain_needs_subdomain, 409 domain_taken | domain_exists.
// DELETE (admins) takes it off: it stops working at once here, within 60 seconds elsewhere. Links on the app's own address stay.
// Mutations pass the proxy's session, origin and CSRF check like every dashboard route.

import { NextResponse } from 'next/server';
import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { linkCustomDomainEnabled } from '@/lib/commerce/shop-domain-config';
import { claimShopDomain, getShopDomain, removeShopDomain } from '@/lib/commerce/shop-domains';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const noStore = { 'Cache-Control': 'no-store' };
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers: noStore });

export async function GET() {
  if (!linkCustomDomainEnabled()) return off();
  try {
    return NextResponse.json(await getShopDomain(tenantOf(await requireRole('agent')), 'links'), { headers: noStore });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!linkCustomDomainEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`link-domain:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = await request.json().catch(() => null) as { hostname?: unknown } | null;
    return NextResponse.json(await claimShopDomain({ ...tenantOf(ctx), userId: ctx.userId }, body?.hostname, 'links'), { status: 201, headers: noStore });
  } catch (error) {
    return storeErrorResponse(error);
  }
}

export async function DELETE() {
  if (!linkCustomDomainEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`link-domain:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    await removeShopDomain({ ...tenantOf(ctx), userId: ctx.userId }, 'links');
    return NextResponse.json({ domain: null, shopSaved: true }, { headers: noStore });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
