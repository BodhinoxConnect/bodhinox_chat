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
export function chatButtonSnippet(url: string, label: string, { trackPage = false, style = 'pill' }: { trackPage?: boolean; style?: ChatButtonStyle } = {}): string {
  const track = trackPage && TRACKED_URL.test(url);
  const rel = track ? 'noopener' : 'noopener noreferrer';
  const onclick = track ? ` onclick="${escapeHtml(`this.href='${url}?p='+encodeURIComponent(location.pathname)`)}"` : '';
  const look = BUTTON_LOOKS[style] ?? BUTTON_LOOKS.pill;
  // The round floating button shows only the logo, so its name moves to aria-label and title.
  const named = look.iconOnly ? ` aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}"` : '';
  const icon = look.icon ? waIcon(look.icon === true ? null : look.icon, look.iconOnly ? 28 : 18) : '';
  const text = look.iconOnly ? '' : escapeHtml(label);
  return `<a href="${escapeHtml(url)}" target="_blank" rel="${rel}"${onclick}${named} style="${look.css}">${icon}${text}</a>`;
}

/** The website button's looks, picked in Settings. `pill` is the original button and stays byte-for-byte the same. */
export const CHAT_BUTTON_STYLES = ['pill', 'icon', 'rounded', 'dark', 'outline', 'light', 'floating', 'floatingLabel'] as const;
export type ChatButtonStyle = (typeof CHAT_BUTTON_STYLES)[number];

const FONT = 'font:600 15px/1.2 system-ui,-apple-system,sans-serif;text-decoration:none';
const FLOAT = 'position:fixed;right:20px;bottom:20px;z-index:2147483000;box-shadow:0 6px 20px rgba(0,0,0,.22)';
const BUTTON_LOOKS: Record<ChatButtonStyle, { css: string; icon?: true | string; iconOnly?: boolean }> = {
  pill: { css: `display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:999px;background:#25D366;color:#fff;${FONT}` },
  icon: { css: `display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:999px;background:#25D366;color:#fff;${FONT}`, icon: true },
  rounded: { css: `display:inline-flex;align-items:center;gap:8px;padding:12px 20px;border-radius:10px;background:#25D366;color:#fff;${FONT}`, icon: true },
  dark: { css: `display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:999px;background:#111;color:#fff;${FONT}`, icon: '#25D366' },
  outline: { css: `display:inline-flex;align-items:center;gap:8px;padding:9px 17px;border-radius:999px;border:1.5px solid #25D366;background:transparent;color:#128C7E;${FONT}`, icon: true },
  light: { css: `display:inline-flex;align-items:center;gap:8px;padding:10px 18px;border-radius:999px;background:#fff;color:#111;box-shadow:0 2px 10px rgba(0,0,0,.14);${FONT}`, icon: '#25D366' },
  floating: { css: `display:inline-flex;align-items:center;justify-content:center;width:58px;height:58px;border-radius:50%;background:#25D366;color:#fff;${FLOAT};text-decoration:none`, icon: true, iconOnly: true },
  floatingLabel: { css: `display:inline-flex;align-items:center;gap:8px;padding:12px 20px;border-radius:999px;background:#25D366;color:#fff;${FLOAT};${FONT}`, icon: true },
};

/** The WhatsApp mark as inline SVG, in the text colour or in `color`. */
function waIcon(color: string | null, size: number): string {
  const tint = color ? ` style="color:${color};flex:none"` : ' style="flex:none"';
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" aria-hidden="true"${tint}><path d="M12 3.2a8.8 8.8 0 0 0-7.55 13.3L3.3 20.7l4.35-1.12A8.8 8.8 0 1 0 12 3.2Z" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/><path d="M9.1 7.9c.2-.4.45-.42.68-.42h.5c.18 0 .4.02.52.36l.68 1.62c.08.2.04.42-.1.6l-.5.6c-.12.14-.14.32-.04.5a6.6 6.6 0 0 0 2.4 2.36c.18.1.38.08.5-.04l.62-.62c.18-.18.4-.22.6-.12l1.6.7c.28.12.4.3.4.52v.42c0 .3-.12.6-.4.8-.6.42-1.42.62-2.24.42-1.72-.42-3.58-2-4.6-3.6-.62-1-.82-2.2-.42-3.12Z" fill="currentColor"/></svg>`;
}
