// The web address a tracked link can open (backlog 299). Checked when it is saved and again before every redirect. Nothing here
// (or anywhere else) opens the address from the server.
import { isAppHost, isShopHostname } from '@/lib/commerce/shop-domain-config';

/** Also the database's limit (chat_links_web_url_check). */
export const WEB_URL_MAX = 2048;

/** Spaces, control and invisible characters (text direction marks too), and "\", which browsers read as "/". */
const UNSAFE = /[\s\p{Z}\p{Cc}\p{Cf}\p{Cs}\\]/u;
/** The two joiners Indian scripts are written with. Fine after the host, where `new URL` writes them as %E2%80%8D. */
const JOINERS = /(?<=^https:\/\/[^/?#]+[/?#].*)[\u200c\u200d]/gi;
/** Names that only mean something inside a network. */
const LOCAL = /\.(?:localhost|local|internal|localdomain|home\.arpa)$/;

/** Whether our own links answer on this host: the app's names and the optional short one. */
function isLinkHost(host: string): boolean {
  try {
    return isAppHost(host) || host === new URL(process.env.CHAT_LINK_BASE_URL ?? '').hostname;
  } catch {
    return false;
  }
}

/** One of our own addresses that only send on (/c/, /r/ and a link page's /links/go/), however its path is written: it could send a visitor round in a circle. */
function isOwnLink(url: URL): boolean {
  if (!isLinkHost(url.hostname)) return false;
  try {
    return /^\/+(?:[cr]|s\/+[^/]+\/+links\/+go)\//i.test(decodeURIComponent(url.pathname));
  } catch {
    return true;
  }
}

/** The address in its normal form (the same again when checked again), or null when a link may not open it. */
export function webLinkUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > WEB_URL_MAX || UNSAFE.test(value.replace(JOINERS, '')) || !/^https:\/\/[^/]/i.test(value)) return null;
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
