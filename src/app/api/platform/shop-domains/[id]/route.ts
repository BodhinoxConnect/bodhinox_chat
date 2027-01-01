// POST /api/platform/shop-domains/{id} (platform admins with 'health', recent MFA, origin and CSRF checked, v1.4-f) - one step:
//   { action: 'records', cnameTarget, txtName?, txtValue? }  the DNS records the hosting console gave (verified or active)
//   { action: 'activate' }                                   verified -> active; needs the records first
//   { action: 'deactivate', reason (10..500) }               active -> verified
//   { action: 'release', reason (10..500) }                  verified, active or stopped -> removing: another shop can prove the address
//   { action: 'purge' }                                      it was taken off or released, and staff deleted it at the hosting side
// 200 { status }; 400 invalid / reason_required / invalid_shop_domain_records; 404 unknown_shop_domain; 409 shop_domain_state.
// Every step is audited. While SHOP_CUSTOM_DOMAIN_ENABLED and LINK_CUSTOM_DOMAIN_ENABLED (tracked links, backlog 87) are off, records and
// activate answer 404; the steps that take an address away go on working.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { revalidateShop } from '@/lib/commerce/shop-cache';
import { anyCustomDomainEnabled } from '@/lib/commerce/shop-domain-config';
import { forgetShopDomain } from '@/lib/commerce/shop-domain-lookup';
import { platformErrorResponse, PlatformNotFoundError, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformShopDomainSet } from '@/lib/platform/db';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };
const refuse = (code: string, status: number) => NextResponse.json({ error: code, code }, { status, headers: noStore });

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('records'), cnameTarget: z.string().max(260), txtName: z.string().max(260).nullish(), txtValue: z.string().max(500).nullish() }).strict(),
  z.object({ action: z.literal('activate') }).strict(),
  z.object({ action: z.literal('deactivate'), reason: z.string().max(500) }).strict(),
  z.object({ action: z.literal('release'), reason: z.string().max(500) }).strict(),
  z.object({ action: z.literal('purge') }).strict(),
]);

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'health', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return refuse('unknown_shop_domain', 404);
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return refuse('invalid', 400);
    if (!anyCustomDomainEnabled() && ['records', 'activate'].includes(parsed.data.action)) throw new PlatformNotFoundError();
    const done = await platformShopDomainSet({ id: id.toLowerCase(), adminEmail: admin.email, ...parsed.data });
    forgetShopDomain(done.hostname, done.handle);
    revalidateShop(done.accountId);
    return NextResponse.json({ status: done.status }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
