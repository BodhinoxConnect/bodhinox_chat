'use client';

/**
 * What the shop's own design changes besides its looks, for the parts of the shop that are drawn in the browser (product page, carts). The
 * frame gives it; it draws nothing itself.
 */
import { createContext, use, type ReactNode } from 'react';

export interface DesignExtras {
  /** The currency's letters after prices. */
  code?: boolean;
  /** Where the button of an empty cart leads. */
  emptyLink?: string;
}
const Extras = createContext<DesignExtras>({});
export const useDesignExtras = (): DesignExtras => use(Extras);

export function DesignExtrasProvider({ code, emptyLink, children }: DesignExtras & { children: ReactNode }) {
  return <Extras value={{ code, emptyLink }}>{children}</Extras>;
}
