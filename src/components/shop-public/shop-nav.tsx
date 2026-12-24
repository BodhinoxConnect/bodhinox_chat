'use client';

/**
 * Links inside the public shop (v1.4-f). Components always build the long form ("/s/<handle>/p/x"); on the shop's own address these
 * helpers turn it into the short one ("/p/x"). Without a provider (the theme editor's preview) or on the app's address they change
 * nothing: Link is next/link.
 */
import { createContext, useCallback, useContext, type ComponentProps, type ReactNode } from 'react';
import NextLink from 'next/link';
import { usePathname } from 'next/navigation';
import { shortShopPath } from '@/lib/commerce/shop-domain-config';

/** The shop's handle while the page is open on the shop's own address, else null. */
const ShopHostContext = createContext<string | null>(null);

export function ShopHostProvider({ handle, custom, children }: { handle: string; custom: boolean; children: ReactNode }) {
  return <ShopHostContext.Provider value={custom ? handle : null}>{children}</ShopHostContext.Provider>;
}

/** Whether the page is open on the shop's own address. */
export const useOnShopHost = (): boolean => useContext(ShopHostContext) !== null;

/** For router.push, form actions and plain anchors: the path as it reads on the current address. */
export function useShopPath(): (path: string) => string {
  const handle = useContext(ShopHostContext);
  return useCallback((path: string) => (handle === null ? path : shortShopPath(path, handle)), [handle]);
}

/** The open page in the long form on either address, to compare with the links components build. */
export function useLongPathname(): string {
  const handle = useContext(ShopHostContext);
  const pathname = usePathname();
  const base = `/s/${handle}`;
  return handle === null || pathname === base || pathname.startsWith(`${base}/`) ? pathname : `${base}${pathname === '/' ? '' : pathname}`;
}

export default function Link({ href, ...rest }: ComponentProps<typeof NextLink>) {
  const shopPath = useShopPath();
  return <NextLink href={typeof href === 'string' ? shopPath(href) : href} {...rest} />;
}
