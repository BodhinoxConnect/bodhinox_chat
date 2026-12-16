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
  /** How the photos of the product page are shown. */
  photos?: DesignOf<'photos'>;
  /** The color circles, where options are chosen in a window too. */
  circles?: ShopModule;
  /** The product page leaves out how many are in stock, so the window of a card does too. */
  stockOff?: boolean;
}
const Extras = createContext<DesignExtras>({});
export const useDesignExtras = (): DesignExtras => use(Extras);

export function DesignExtrasProvider({ prices, emptyLink, photos, circles, stockOff, children }: DesignExtras & { children: ReactNode }) {
  return <Extras value={{ prices, emptyLink, photos, circles, stockOff }}>{children}</Extras>;
}
