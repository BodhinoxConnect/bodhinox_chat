// wa.me chat links and a copy-paste website button for a business's own
// WhatsApp number. Pure and client-safe; nothing is stored or sent anywhere.

export const CHAT_LINK_MESSAGE_MAX = 1000;

/** Digits for wa.me (7-15 digits, no '+', no leading zeros), or null. */
export function waMeDigits(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '').replace(/^0+/, '');
  return digits.length >= 7 && digits.length <= 15 ? digits : null;
}

/** https://wa.me/<digits>[?text=<encoded>] */
export function waMeLink(digits: string, message?: string): string {
  const text = Array.from((message ?? '').replace(/\r\n?/g, '\n').trim())
    .slice(0, CHAT_LINK_MESSAGE_MAX)
    .join('')
    // A lone surrogate would make encodeURIComponent throw.
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
  const base = `https://wa.me/${digits}`;
  if (!text) return base;
  const encoded = encodeURIComponent(text).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
  return `${base}?text=${encoded}`;
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

const TRACKED_URL = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/c\/[A-HJKMNP-Z2-9]{7}$/;

/**
 * A self-contained <a> button for any website. `trackPage` (tracked links only): the click also names the page's path,
 * and the browser may name the site. Where a site's policy blocks the inline handler, the plain link still works.
 */
export function chatButtonSnippet(url: string, label: string, { trackPage = false } = {}): string {
  const track = trackPage && TRACKED_URL.test(url);
  const rel = track ? 'noopener' : 'noopener noreferrer';
  const onclick = track ? ` onclick="${escapeHtml(`this.href='${url}?p='+encodeURIComponent(location.pathname)`)}"` : '';
  return `<a href="${escapeHtml(url)}" target="_blank" rel="${rel}"${onclick} style="display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:999px;background:#25D366;color:#fff;font:600 15px/1.2 system-ui,-apple-system,sans-serif;text-decoration:none">${escapeHtml(label)}</a>`;
}
