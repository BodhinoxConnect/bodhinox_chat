// GET /api/chat-links/print (v1.3-k, admins only): every link in use as a sheet of QR codes, printed (or saved as PDF)
// with the browser's own Print. A page of its own: no script and nothing loaded from anywhere.
import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config';
import { linkError, linkNotFound, noStore } from '@/lib/chat-links/http';
import { trackedUrl } from '@/lib/chat-links/ref';
import { printRows } from '@/lib/chat-links/store';
import { linkOriginTx } from '@/lib/commerce/link-domain';
import { withTenant } from '@/lib/db/tenant';
import { encodeQr, qrSvgMarkup } from '@/lib/qr/encode';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => ESCAPES[c]);

const STYLE = `@page{margin:12mm}body{margin:0;font:14px/1.4 system-ui,-apple-system,sans-serif;color:#000;background:#fff}
main{display:grid;grid-template-columns:repeat(3,1fr);gap:8mm}
section{break-inside:avoid;text-align:center;overflow-wrap:anywhere}
svg{display:block;width:100%;height:auto}h2{margin:0;font-size:14px}p{margin:2px 0 0;font-size:11px}`;

export async function GET() {
  if (!chatSourceTrackingEnabled()) return linkNotFound();
  try {
    const ctx = await requireRole('admin');
    const { links, own } = await withTenant(tenantOf(ctx), async (tx) => ({ links: await printRows(tx, ctx.accountId), own: await linkOriginTx(tx, ctx.accountId) }));
    const cells = links.map(({ name, code }) => {
      const url = trackedUrl(code, own);
      return `<section>${qrSvgMarkup(encodeQr(url))}<h2 dir="auto">${escapeHtml(name)}</h2><p dir="ltr">${escapeHtml(url)}</p></section>`;
    });
    return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>QR</title><style>${STYLE}</style></head><body><main>${cells.join('')}</main></body></html>`, {
      headers: {
        ...noStore,
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline; filename="chat-links-qr.html"',
      },
    });
  } catch (err) {
    return linkError(err);
  }
}
