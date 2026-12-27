// A06 (130): the code in a link to an Instagram post. Pure and client-safe; the address itself is never opened.
const POST_LINK = /^(?:https?:\/\/)?(?:www\.)?instagram\.com\/(?:p|reel|tv)\/([A-Za-z0-9_-]{5,64})\/?(?:[?#].*)?$/;
/** Longer than any link Instagram shares, with its tracking data. */
export const POST_LINK_MAX = 500;

/** The post's code for instagram.com/p/…, /reel/… or /tv/…, with or without what follows a "?"; null for anything else. */
export function postLinkCode(text: string | null | undefined): string | null {
  const link = (text ?? '').trim();
  return link.length <= POST_LINK_MAX ? POST_LINK.exec(link)?.[1] ?? null : null;
}
