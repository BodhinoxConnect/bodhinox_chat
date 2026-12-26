// GET /s/<handle>/preview/<token>  opens a preview link (shop-preview-token.ts): the token becomes this browser's cookie for the shop
// and the visitor lands on the shop's home page, drawn from the draft. GET /s/<handle>/preview/end forgets it again.
// Never cached or indexed, and no address with the token is passed on as a referrer. A link that is wrong, taken back or past its
// end answers with one short page, the same for all three.

import { getTranslations } from 'next-intl/server';
import { burstAllowed, publicError, tooMany } from '@/app/api/public/shop/_lib/public';
import { shopLinker } from '@/lib/commerce/shop-base-url';
import { shopShownHere } from '@/lib/commerce/shop-page-host';
import { previewCookieName } from '@/lib/commerce/shop-preview-token';
import { openPreview } from '@/lib/commerce/shop-preview-visit';
import { isShopHandleFormat } from '@/lib/commerce/public-shop';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' };

const cookie = (handle: string, value: string, seconds: number) =>
  `${previewCookieName(handle)}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Lax${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;

async function ended(): Promise<Response> {
  const t = await getTranslations('ShopPublic.preview');
  const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(t('endedTitle'))}</title>
<body style="margin:0;display:grid;place-items:center;min-height:100vh;font:16px/1.5 system-ui,sans-serif;text-align:center;color-scheme:light dark"><main style="padding:24px;max-width:26rem">
<h1 dir="auto" style="font-size:22px;margin:0 0 8px">${escape(t('endedTitle'))}</h1><p dir="auto" style="margin:0">${escape(t('endedText'))}</p></main>`,
  { status: 404, headers: { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" } });
}

export async function GET(request: Request, { params }: { params: Promise<{ handle: string; token: string }> }) {
  if (!(await burstAllowed('mutate', request))) return tooMany();
  try {
    const { handle, token } = await params;
    if (!isShopHandleFormat(handle) || !(await shopShownHere(handle))) return await ended();
    const leaving = token === 'end';
    const visit = leaving ? null : await openPreview(handle, token);
    if (!leaving && !visit) return await ended();
    const link = await shopLinker(handle);
    const seconds = visit ? Math.max(1, Math.floor((Date.parse(visit.expiresAt) - Date.now()) / 1000)) : 0;
    return new Response(null, { status: 303, headers: { ...HEADERS, Location: link(`/s/${handle}`), 'Set-Cookie': cookie(handle, visit ? token : '', seconds) } });
  } catch (error) {
    return publicError(error, 'store:preview');
  }
}
