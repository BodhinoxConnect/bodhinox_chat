'use client';

/**
 * What the shop's own design changes besides its looks, for the parts of the shop that are drawn in the browser (product page, carts). The
 * frame gives it; it draws nothing itself.
 */
import { createContext, use, type ReactNode } from 'react';
import type { DesignOf } from '@/lib/commerce/shop-design';
import type { ShopModule } from '@/lib/commerce/shop-sections';

export interface DesignExtras {
  /** The currency's letters after prices, and what else stands at them. */
  prices?: DesignOf<'prices'>;
  /** Where the button of an empty cart leads. */
  emptyLink?: string;
  /** Options as a dropdown list, on the product page and in the window of a card. */
  optionLook?: DesignOf<'options'>['look'];
  /** The bar that stays in view on the product page. */
  buyBar?: DesignOf<'buyBar'>;
  /** The stars at the price leave out the number of reviews. */
  starCount?: DesignOf<'stars'>['count'];
  /** The discount code box of the cart page. */
  coupon?: DesignOf<'cart'>['coupon'];
  /** What the cart is called, whether the number of items stands beside that, and what adding does where there is a side cart. */
  cart?: Pick<DesignOf<'cart'>, 'title' | 'itemCount' | 'added'>;
  /** How the photos of the product page are shown. */
  photos?: DesignOf<'photos'>;
  /** The color circles, where options are chosen in a window too. */
  circles?: ShopModule;
  /** The product page leaves out how many are in stock, so the window of a card does too. */
  stockOff?: boolean;
}
const Extras = createContext<DesignExtras>({});
export const useDesignExtras = (): DesignExtras => use(Extras);

export function DesignExtrasProvider({ children, ...extras }: DesignExtras & { children: ReactNode }) {
  return <Extras value={extras}>{children}</Extras>;
}
