// /api/integrations/woocommerce — WooCommerce store connections (admin only).
//   GET                                   list stores (never the secret); cart_enabled = WOOCOMMERCE_CART_ENABLED;
//                                         cod_confirm_available = the COD switch, cod_template = its template and buttons
//   POST   { storeUrl, consentMetaKey? }   connect; returns the webhook secret ONCE
//   PATCH  { id, consentMetaKey }          change the consent meta key
//   PATCH  { id, cod: { enabled, declinedStatus, onHold? } }   cash on delivery confirmation (v1.4-d; 404 while it
//                                         is off); onHold also asks about orders the shop puts on hold
//   DELETE ?id=…                           disconnect (the webhook URL stops working, the
//                                         store's queued sends are skipped and, with no
//                                         store left, every WooCommerce rule is switched off)
// Mutations pass the proxy's session origin/CSRF check like every dashboard route.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { loadTemplate, noticeTemplate, orderTemplateOutcome } from '@/lib/commerce/order-followup';
import { wooCartEnabled } from '@/lib/integrations/woocommerce/cart-config';
import { codTemplateButtons, parseWooCodSettings, wooCodConfirmEnabled } from '@/lib/integrations/woocommerce/cod';
import { wooDeliveryUrl } from '@/lib/integrations/woocommerce/delivery-url';
import {
  createWooStore,
  deleteWooStore,
  listWooStores,
  stopWooStore,
  updateWooStoreCod,
  updateWooStoreConsentKey,
  WooStoreInputError,
} from '@/lib/integrations/woocommerce/stores';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const isUuid = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
const noStore = { 'Cache-Control': 'private, no-store' };
const bad = (code: string, status = 400) => NextResponse.json({ error: 'Invalid store', code }, { status });

/** The workspace's COD question template as the card shows it: what its two buttons say and whether it can be sent. */
async function codTemplate(tx: TenantTransaction, accountId: string) {
  const setting = await noticeTemplate(tx, accountId, 'cod_confirm');
  if (!setting) return null;
  const template = await loadTemplate(tx, accountId, setting.name, setting.language);
  const at = codTemplateButtons(template?.buttons);
  const label = (index: number | undefined) => (index === undefined ? null : template?.buttons?.[index]?.text ?? null);
  return {
    name: setting.name, yes_label: label(at?.yes), no_label: label(at?.no),
    // The number is checked when a message is sent; here the template is compared with its own WhatsApp account.
    ready: at !== null && orderTemplateOutcome(template, { waba_id: template?.waba_id }) === null,
  };
}

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    const cod = wooCodConfirmEnabled();
    const [stores, cod_template] = await withTenant(tenantOf(ctx), async (tx) =>
      [await listWooStores(tx, ctx.accountId), cod ? await codTemplate(tx, ctx.accountId) : null] as const);
    return NextResponse.json(
      {
        stores: stores.map((s) => ({ ...s, delivery_url: wooDeliveryUrl(s.id) })), cart_enabled: wooCartEnabled(),
        cod_confirm_available: cod, cod_template,
      },
      { headers: noStore },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:wooStore:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const { store, webhookSecret } = await withTenant(tenantOf(ctx), (tx) =>
      createWooStore(tx, ctx.accountId, { storeUrl: body?.storeUrl, consentMetaKey: body?.consentMetaKey }));
    return NextResponse.json(
      { store: { ...store, delivery_url: wooDeliveryUrl(store.id) }, webhookSecret },
      { status: 201, headers: noStore },
    );
  } catch (err) {
    if (err instanceof WooStoreInputError) return bad(err.code, err.code === 'store_exists' ? 409 : 400);
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const id = typeof body?.id === 'string' ? body.id : '';
    if (body && 'cod' in body) {
      if (!wooCodConfirmEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
      const limit = await checkRateLimit(`admin:wooStore:${ctx.userId}`, RATE_LIMITS.adminAction);
      if (!limit.success) return rateLimitResponse(limit);
      const settings = parseWooCodSettings(body.cod);
      if (!settings) return bad('cod_invalid');
      const saved = await withTenant(tenantOf(ctx), (tx) => updateWooStoreCod(tx, ctx.accountId, id, settings));
      if (!saved) return NextResponse.json({ error: 'Not found' }, { status: 404 });
      return NextResponse.json({ store: { ...saved, delivery_url: wooDeliveryUrl(saved.id) } }, { headers: noStore });
    }
    const store = await withTenant(tenantOf(ctx), (tx) => updateWooStoreConsentKey(tx, ctx.accountId, id, body?.consentMetaKey));
    if (!store) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ store: { ...store, delivery_url: wooDeliveryUrl(store.id) } }, { headers: noStore });
  } catch (err) {
    if (err instanceof WooStoreInputError) return bad(err.code);
    return toErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const id = new URL(request.url).searchParams.get('id') ?? '';
    const deleted = await withTenant(tenantOf(ctx), (tx) => deleteWooStore(tx, ctx.accountId, id));
    // Runs even when nothing was deleted, so a retry finishes a cleanup that
    // failed after an earlier delete; it does nothing while the store exists.
    if (isUuid(id)) await withTenant({ accountId: ctx.accountId, role: 'owner' }, (tx) => stopWooStore(tx, ctx.accountId, id), getWorkerPrisma());
    return deleted ? NextResponse.json({ deleted: true }) : NextResponse.json({ error: 'Not found' }, { status: 404 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
