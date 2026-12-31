// The web address a tracked link can open (backlog 299). Checked when it is saved and again before every redirect. Nothing here
// (or anywhere else) opens the address from the server.
import { appHosts, isShopHostname } from '@/lib/commerce/shop-domain-config';

/** Also the database's limit (chat_links_web_url_check). */
export const WEB_URL_MAX = 2048;

/** Spaces, control and invisible characters (text direction marks too), and "\", which browsers read as "/". */
const UNSAFE = /[\s\p{Z}\p{Cc}\p{Cf}\p{Cs}\\]/u;
/** Names that only mean something inside a network. */
const LOCAL = /\.(?:localhost|local|internal|localdomain|home\.arpa)$/;

/** The host names our own /c/ links answer on: the app's and the optional short one. */
function linkHosts(): string[] {
  try {
    return [...appHosts(), new URL(process.env.CHAT_LINK_BASE_URL ?? '').hostname];
  } catch {
    return appHosts();
  }
}

/** One of our own /c/ links, however its path is written: it could send a visitor round in a circle. */
function isOwnLink(url: URL): boolean {
  if (!linkHosts().includes(url.hostname)) return false;
  try {
    return /^\/+c\//i.test(decodeURIComponent(url.pathname));
  } catch {
    return true;
  }
}

/** The address in its normal form (the same again when checked again), or null when a link may not open it. */
export function webLinkUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > WEB_URL_MAX || UNSAFE.test(value) || !/^https:\/\/[^/]/i.test(value)) return null;
  try {
    const url = new URL(value);
    // `new URL` has already turned every way to write an IPv4 address into digits and dots, and an IPv6 address keeps its brackets:
    // a name of two labels or more whose last one starts with a letter is no IP address.
    if (url.protocol !== 'https:' || url.username || url.password || !isShopHostname(url.hostname) || LOCAL.test(url.hostname)) return null;
    return url.href.length <= WEB_URL_MAX && !isOwnLink(url) ? url.href : null;
  } catch {
    return null;
  }
}
