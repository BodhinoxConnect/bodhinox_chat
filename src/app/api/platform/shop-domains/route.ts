// GET /api/platform/shop-domains (platform admins with the 'health' permission, v1.4-f) - 200 { domains }: shops' own web addresses
//   that staff connect by hand in the hosting console, to remove first, then to connect, then active. Unproven claims are left out.
//   While SHOP_CUSTOM_DOMAIN_ENABLED and LINK_CUSTOM_DOMAIN_ENABLED (tracked links, backlog 87) are off: 404 when there is no address, else the
//   list, so that staff can still release one. Changes: POST /api/platform/shop-domains/{id}.

import { NextResponse } from 'next/server';
import { anyCustomDomainEnabled } from '@/lib/commerce/shop-domain-config';
import { platformErrorResponse, PlatformNotFoundError, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformShopDomains } from '@/lib/platform/db';

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'health' });
    const domains = await platformShopDomains();
    if (!domains.length && !anyCustomDomainEnabled()) throw new PlatformNotFoundError();
    return NextResponse.json({ domains }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
