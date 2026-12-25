/**
 * Packing slips (Orders): one printable page per order with the delivery name and address, the items with SKU, quantity
 * and picture, and the buyer's note. Prices only when asked for. Printed the way receipts are: plain HTML, every value
 * escaped, served with a CSP that allows no scripts. The phone number is left out, as on documents.
 */
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { formatMoney } from '@/lib/format/money';
import { mediaObjectUrl } from '@/lib/storage/client';
import { readBuyerExtras } from './checkout-extras';
import { documentAddress, escapeHtml } from './documents';
import { minorFromDb } from './money';
import { orderRef } from './order-state';
import { isUuid, StoreError } from './store-settings';

export const PACKING_SLIPS_MAX = 50;

export interface PackingSlip {
  ref: string;
  created_at: string;
  customer: string | null;
  address: Record<string, string> | null;
  /** The buyer's own note and gift message. */
  notes: string[];
  currency: string;
  total_minor: number;
  items: { name: string; sku: string | null; quantity: number; unit_price_minor: number; image: string | null }[];
}

export interface PackingLabels {
  title: string; order: string; date: string; shipTo: string; item: string; sku: string; qty: string; price: string; total: string; note: string;
}

export function parseSlipIds(value: string | null): string[] {
  const ids = [...new Set((value ?? '').split(',').filter(Boolean))];
  if (!ids.length || ids.length > PACKING_SLIPS_MAX || !ids.every(isUuid)) throw new StoreError('invalid', { field: 'ids' });
  return ids;
}

/** The orders of this workspace among `ids`, in the order asked; an id it does not own is simply not there. */
export async function loadPackingSlips(ctx: TenantContext, ids: string[]): Promise<PackingSlip[]> {
  return withTenant(ctx, async (tx) => {
    const orders = await tx.$queryRaw<{ id: string; external_id: string | null; source: string; external_number: string | null; created_at: Date;
      currency: string; total: bigint; customer_note: string | null; buyer_extras: unknown; shipping_address: unknown; contact_name: string | null }[]>`
      SELECT o.id::text AS id, o.external_id, o.source, o.external_number, o.created_at, o.currency,
        COALESCE(o.total_minor, o.subtotal_minor) AS total, o.customer_note, o.buyer_extras, o.shipping_address, c.name AS contact_name
      FROM orders o LEFT JOIN contacts c ON c.account_id=o.account_id AND c.id=o.contact_id
      WHERE o.account_id=${ctx.accountId}::uuid AND o.id = ANY(${ids}::uuid[])`;
    if (!orders.length) return [];
    const items = await tx.$queryRaw<{ order_id: string; name: string | null; sku: string | null; quantity: number; unit_price_minor: bigint;
      url: string | null; bucket: string | null; object_key: string | null }[]>`
      SELECT i.order_id::text AS order_id, i.name, i.sku, i.quantity, i.unit_price_minor, img.url, img.bucket, img.object_key
      FROM order_items i
      LEFT JOIN shop_variants v ON v.account_id=i.account_id AND v.id=i.variant_id
      LEFT JOIN LATERAL (
        SELECT p.url, m.bucket, m.object_key FROM shop_product_images p
        LEFT JOIN media_objects m ON m.account_id=p.account_id AND m.id=p.media_id AND m.deleted_at IS NULL
        WHERE p.account_id=i.account_id AND p.product_id=v.product_id ORDER BY (p.id = v.image_id) DESC NULLS LAST, p.position LIMIT 1
      ) img ON true
      WHERE i.account_id=${ctx.accountId}::uuid AND i.order_id = ANY(${ids}::uuid[])
      ORDER BY i.id`;
    const byId = new Map(orders.map((o) => [o.id, o]));
    return ids.flatMap((id) => {
      const o = byId.get(id);
      if (!o) return [];
      const address = documentAddress(o.shipping_address);
      const extras = readBuyerExtras(o.buyer_extras);
      return [{
        ref: orderRef(o), created_at: o.created_at.toISOString(), customer: address?.name ?? o.contact_name, address,
        notes: [o.customer_note, extras?.note, extras?.gift_message].filter((n): n is string => Boolean(n)),
        currency: o.currency, total_minor: minorFromDb(o.total) ?? 0,
        items: items.filter((i) => i.order_id === id).map((i) => ({
          name: i.name ?? '', sku: i.sku, quantity: i.quantity, unit_price_minor: minorFromDb(i.unit_price_minor) ?? 0,
          image: i.url ?? (i.bucket && i.object_key ? mediaObjectUrl(i.bucket, i.object_key) : null),
        })),
      }];
    });
  });
}

export function renderPackingSlipsHtml(slips: PackingSlip[], labels: PackingLabels, prices: boolean, locale = 'en', timeZone = 'UTC'): string {
  const e = escapeHtml;
  const day = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone });
  const pages = slips.map((s) => {
    const money = (minor: number) => e(formatMoney(minor, s.currency, { locale }));
    const address = s.address ? ['line1', 'line2', 'city', 'state', 'postal_code', 'country'].map((k) => s.address![k]).filter(Boolean) : [];
    const rows = s.items.map((i) => `<tr><td class="pic">${i.image ? `<img src="${e(i.image)}" alt="">` : ''}</td><td>${e(i.name)}</td>
<td>${e(i.sku ?? '')}</td><td class="num">${e(i.quantity)}</td>${prices ? `<td class="num">${money(i.unit_price_minor)}</td>` : ''}</tr>`).join('\n');
    return `<section><h1>${e(labels.title)}</h1><div class="muted">${e(labels.order)}: ${e(s.ref)} · ${e(labels.date)}: ${e(day.format(new Date(s.created_at)))}</div>
<div class="to"><strong>${e(labels.shipTo)}</strong><div>${e(s.customer ?? '')}</div>${address.map((l) => `<div>${e(l)}</div>`).join('')}</div>
<table><thead><tr><th></th><th>${e(labels.item)}</th><th>${e(labels.sku)}</th><th class="num">${e(labels.qty)}</th>${prices ? `<th class="num">${e(labels.price)}</th>` : ''}</tr></thead><tbody>${rows}</tbody></table>
${prices ? `<p class="total">${e(labels.total)}: ${money(s.total_minor)}</p>` : ''}
${s.notes.length ? `<div class="note"><strong>${e(labels.note)}</strong>${s.notes.map((n) => `<div>${e(n)}</div>`).join('')}</div>` : ''}</section>`;
  }).join('\n');
  return `<!doctype html><html lang="${e(locale)}" dir="auto"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${e(labels.title)}</title>
<style>body{font:14px/1.45 system-ui,sans-serif;color:#111;background:#fff;margin:0;padding:24px}section{max-width:800px;margin:0 auto 48px;break-after:page}
section:last-child{break-after:auto}h1{font-size:22px;margin:0 0 4px}.muted{color:#555;font-size:12px}.to{margin:20px 0;overflow-wrap:anywhere}
table{width:100%;border-collapse:collapse}th,td{padding:6px 8px;border-bottom:1px solid #ddd;text-align:start;vertical-align:middle;overflow-wrap:anywhere}
.pic{width:56px}.pic img{width:48px;height:48px;object-fit:cover;border-radius:6px}.num{text-align:end;white-space:nowrap}.total{text-align:end;font-weight:600}
.note{margin-top:16px;overflow-wrap:anywhere}@media print{body{padding:0}section{margin-bottom:0}}</style></head><body>
${pages}
</body></html>`;
}
