// GET /api/commerce/store-site/products?q= (agents and above, as the editor itself): live products whose name, SKU or category matches
// the words, best match first, at most 20, in the editor preview's shape. The builder's product picker asks here, because the editor
// only loads the shop's first products.
//   200 { products: PublicProduct[] }   400/403/429 { error, code }

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { searchEditorProducts } from '@/lib/commerce/shop-theme';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const limit = await checkRateLimit(`commerce:store-products:${ctx.userId}`, RATE_LIMITS.publicApi);
    if (!limit.success) return rateLimitResponse(limit);
    const q = (new URL(request.url).searchParams.get('q') ?? '').slice(0, 100);
    return NextResponse.json({ products: await searchEditorProducts(tenantOf(ctx), q) }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
