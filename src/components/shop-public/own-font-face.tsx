import { OWN_FONT_FAMILY } from '@/lib/commerce/shop-templates';

/** Only what our own address builders make: themeImageUrl (handle and id) and, in the builder, mediaObjectUrl. */
const OUR_ADDRESS = /^\/api\/[\w/.?=&%-]+$/;

/** Loads the shop's own font (backlog 297) under our one family name; the chosen font is drawn until it is there (swap). Nothing without an address. */
export function OwnFontFace({ url }: { url: string | null }) {
  if (!url || !OUR_ADDRESS.test(url)) return null;
  return <style>{`@font-face{font-family:${OWN_FONT_FAMILY};src:url("${url}") format("woff2");font-display:swap}`}</style>;
}
