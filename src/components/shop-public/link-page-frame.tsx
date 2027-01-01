/**
 * fix-h: the frame of a link page shown without a shop: the theme's colors and fonts and nothing else. No header, menu, cart,
 * footer, beacon or WhatsApp button, since each of those leads into a shop that is not open.
 */
import type { CSSProperties, ReactNode } from 'react';
import type { PublicShop } from '@/lib/commerce/public-shop';
import { themeCssVars } from '@/lib/commerce/shop-templates';
import { themeImageUrl } from '@/lib/commerce/shop-images';
import { OwnFontFace } from './own-font-face';
import { SHOP_FONT_CLASSES } from './shop-fonts';

export function LinkPageFrame({ shop, children }: { shop: Pick<PublicShop, 'handle' | 'theme'>; children: ReactNode }) {
  const style = { ...themeCssVars(shop.theme), fontFamily: 'var(--shop-font-body)' } as CSSProperties;
  return (
    <div style={style} className={`shop-a11y @container min-h-screen bg-[var(--shop-bg)] text-[var(--shop-text)] ${SHOP_FONT_CLASSES}`}>
      <OwnFontFace url={themeImageUrl(shop.handle, shop.theme.ownFont?.file ?? null)} />
      <main className="px-4">{children}</main>
    </div>
  );
}
