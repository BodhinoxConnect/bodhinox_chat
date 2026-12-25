// GET /api/commerce/packing-slips?ids=<id,id>&prices=1 — printable packing slips as HTML (agents and above; at most
//   50 orders, another account's ids are left out, 404 when none is left). No scripts may run; pictures only from here or https.

import { NextResponse } from 'next/server';

import { workspaceTimezone } from '@/lib/analytics/range';
import { loadPackingSlips, parseSlipIds, renderPackingSlipsHtml, type PackingLabels } from '@/lib/commerce/packing-slips';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { staffContext } from '../orders/_lib/http';

const LABEL_KEYS: (keyof PackingLabels)[] = ['title', 'order', 'date', 'shipTo', 'item', 'sku', 'qty', 'price', 'total', 'note'];

function appLocale(): string {
  const env = process.env.NEXT_PUBLIC_APP_LOCALE ?? '';
  return ['en', 'pt', 'es', 'ko'].includes(env) ? env : 'en';
}

export async function GET(request: Request) {
  try {
    const ctx = await staffContext();
    const params = new URL(request.url).searchParams;
    const slips = await loadPackingSlips(ctx, parseSlipIds(params.get('ids')));
    if (!slips.length) return NextResponse.json({ error: 'Order not found', code: 'not_found' }, { status: 404 });
    const t = getT('Commerce.packingSlip');
    const labels = Object.fromEntries(LABEL_KEYS.map((k) => [k, t(k)])) as unknown as PackingLabels;
    const timeZone = await withTenant(ctx, (tx) => workspaceTimezone(tx, ctx.accountId));
    return new NextResponse(renderPackingSlipsHtml(slips, labels, params.get('prices') === '1', appLocale(), timeZone), {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'Content-Security-Policy': "default-src 'none'; img-src 'self' https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
