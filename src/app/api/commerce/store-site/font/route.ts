// POST /api/commerce/store-site/font: the shop's own font (backlog 297), the WOFF2 file itself as the body, at most 1 MB (admins).
//   200 { font: { id, url } }: the id for the theme's ownFont.file (media:<id>), the signed-in address for the builder's preview. The shop
//   changes only when a theme that names it is published. 400 { code: 'invalid', field: 'font' } for anything but a WOFF2 font, field
//   'font_size' over the limit; 402/403/429; 404 while PAGE_DESIGN_ENABLED is off. Session CSRF by the proxy (assertMutation).

import { NextResponse } from 'next/server';
import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { pageDesignEnabled } from '@/lib/commerce/page-design-config';
import { saveShopFont } from '@/lib/commerce/shop-font';
import { SHOP_FONT_BYTES } from '@/lib/commerce/shop-font-file';
import { StoreError, storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!pageDesignEnabled()) throw new StoreError('not_found');
    const limit = await checkRateLimit(`commerce:shop-font:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const bytes = await readBoundedBody(request, SHOP_FONT_BYTES);
    return NextResponse.json({ font: await saveShopFont({ ...tenantOf(ctx), userId: ctx.userId }, bytes) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return storeErrorResponse(error instanceof BodyTooLargeError ? new StoreError('invalid', { field: 'font_size' }) : error);
  }
}
