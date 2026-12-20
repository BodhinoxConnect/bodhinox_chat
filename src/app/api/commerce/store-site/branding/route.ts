// PUT /api/commerce/store-site/branding { hideBranding: boolean } — show or hide the Bodhinox name on the shop's public pages
//   (v1.4-g, admins). 200 { branding: { hidden, allowed } }; 400/402/403/409 { error, code? }; 404 while SHOP_WHITE_LABEL_ENABLED
//   is off. Hiding needs the plan feature shop_unbranded; showing the name again never does.

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { saveShopBranding } from '@/lib/commerce/shop-branding';
import { shopWhiteLabelEnabled } from '@/lib/commerce/shop-branding-config';
import { revalidateShop } from '@/lib/commerce/shop-cache';
import { StoreError, storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!shopWhiteLabelEnabled()) throw new StoreError('not_found');
    const limit = await checkRateLimit(`commerce:shop-branding:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { hideBranding?: unknown } | null;
    if (typeof body?.hideBranding !== 'boolean') throw new StoreError('invalid', { field: 'hideBranding' });
    const branding = await saveShopBranding({ ...tenantOf(ctx), userId: ctx.userId }, body.hideBranding);
    revalidateShop(ctx.accountId);
    return NextResponse.json({ branding });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
