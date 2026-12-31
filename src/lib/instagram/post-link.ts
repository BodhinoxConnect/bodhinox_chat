// A06 (130): the code in a link to an Instagram post. Pure and client-safe; the address itself is never opened.
// Backlog 270: also m., /reels/ and the account's name before it. /share/… carries another code, /stories/… is no post, and
// /reels/audio/ is a sound: none of them is a post link.
const POST_LINK = /^(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/(?:(?!(?:share|stories)\/)[A-Za-z0-9._]{1,30}\/)?(?:p|reels?|tv)\/(?!audio\/?(?:[?#]|$))([A-Za-z0-9_-]{5,64})\/?(?:[?#].*)?$/;
/** Longer than any link Instagram shares, with its tracking data. */
export const POST_LINK_MAX = 500;

/** The post's code for instagram.com/p/…, /reel/…, /reels/… or /tv/…, also after an account's name, with or without what follows a "?"; null for anything else. */
export function postLinkCode(text: string | null | undefined): string | null {
  const link = (text ?? '').trim();
  return link.length <= POST_LINK_MAX ? POST_LINK.exec(link)?.[1] ?? null : null;
}
