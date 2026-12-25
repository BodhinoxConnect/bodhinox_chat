'use client';

/**
 * v2.4-e2: a link page anchor through the click redirect (/s/<handle>/links/go/<key>). A plain <a>, not next/link, so
 * nothing is prefetched (or counted) by accident; on the shop's own address the path is shortened. `external` opens a new
 * tab (a saved link, an Instagram post); a shop page opens in the same tab.
 */
import type { ReactNode } from 'react';
import { useShopPath } from './shop-nav';

export function LinkPageAnchor({ href, external = false, className, children, ...rest }: {
  href: string; external?: boolean; className?: string; children: ReactNode; 'aria-label'?: string;
}) {
  const shopPath = useShopPath();
  return (
    <a href={shopPath(href)} className={className} rel="noopener noreferrer nofollow" {...(external ? { target: '_blank' } : {})} {...rest}>
      {children}
    </a>
  );
}
