// GET /api/broadcasts/products?whatsapp_config_id=&q= — the products a campaign can show (backlog 75), by name, at most 50:
// only shown ones, from the catalogue of the number it will send from (none given: the default number). For members who may
// make campaigns, also without the shop area: { products: [{ id, retailer_id, name, price_minor, currency, image_url }] }.
// 404 while PRODUCT_TEMPLATES_ENABLED is off.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { requirePermission } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { listCampaignProducts } from '@/lib/broadcasts/campaign-products';
import { withTenant } from '@/lib/db/tenant';
import { productTemplatesEnabled } from '@/lib/whatsapp/product-templates';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  if (!productTemplatesEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('Campaigns require an agent role');
    const scope = { accountId: session.accountId, userId: session.userId, role: session.role };
    await requirePermission(scope, 'campaigns.send');
    const params = new URL(request.url).searchParams;
    const whatsappConfigId = params.get('whatsapp_config_id') || null;
    if (whatsappConfigId && !UUID.test(whatsappConfigId)) throw new AuthError('Invalid WhatsApp number', 400);
    const q = (params.get('q') ?? '').trim().slice(0, 100);
    return NextResponse.json({ products: await withTenant(scope, (tx) => listCampaignProducts(tx, scope.accountId, { whatsappConfigId, q })) }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
