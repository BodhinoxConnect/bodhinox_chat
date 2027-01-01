// GET /api/platform/shop-domains (platform admins with the 'health' permission, v1.4-f) - 200 { domains }: shops' own web addresses
//   that staff connect by hand in the hosting console, to remove first, then to connect, then active. Unproven claims are left out.
//   404 while SHOP_CUSTOM_DOMAIN_ENABLED and LINK_CUSTOM_DOMAIN_ENABLED (tracked links, backlog 87) are off. Changes: POST /api/platform/shop-domains/{id}.

import { NextResponse } from 'next/server';
import { anyCustomDomainEnabled } from '@/lib/commerce/shop-domain-config';
import { platformErrorResponse, PlatformNotFoundError, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformShopDomains } from '@/lib/platform/db';

export async function GET(request: Request) {
  try {
    if (!anyCustomDomainEnabled()) throw new PlatformNotFoundError();
    await requirePlatformAdmin(request, { permission: 'health' });
    return NextResponse.json({ domains: await platformShopDomains() }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
