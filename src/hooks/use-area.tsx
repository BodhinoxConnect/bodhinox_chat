'use client';

import type { ReactNode } from 'react';

import { useAuth } from '@/hooks/use-auth';
import { billingOnly, hasFeature, roleIn } from '@/lib/auth/member-access';
import { areasOfPage, featuresOfPage, type PageArea } from '@/lib/auth/page-areas';
import { AreaContext } from '@/hooks/area-context';

/**
 * The role per area, for code that shows links or parts of several areas (the menu, search, Home). `limited`: the
 * member has a custom role; without one every page is open and every area has the member's own role.
 */
export function useAreaAccess() {
  const auth = useAuth();
  const roleFor = (area: PageArea) => roleIn(auth, area);
  return {
    limited: !!auth.access,
    roleFor,
    /** Has the member's custom role no access to this area? Never for anyone else. */
    isClosed: (area: PageArea) => !!auth.access && roleFor(area) === null,
    /** May the member open this page? Home has nothing for a role with only Plan & billing: it is not in their menu. */
    isOpen: (href: string) => !auth.access || (areasOfPage(href).every((area) => roleFor(area) !== null) && featuresOfPage(href).every((feature) => hasFeature(auth, feature)) && !(href === '/dashboard' && billingOnly(auth.access))),
  };
}

/**
 * The part of the screen that belongs to an area: inside it useAuth, useCan and RequireRole answer with the member's
 * level of that area. Without access to the area, or to the feature the page `href` is for, it shows `fallback` (nothing by default).
 */
export function AreaScope({ area, href, fallback = null, children }: { area: PageArea; href?: string; fallback?: ReactNode; children: ReactNode }) {
  const auth = useAuth();
  if (auth.access && (roleIn(auth, area) === null || (href && !featuresOfPage(href).every((feature) => hasFeature(auth, feature))))) return <>{fallback}</>;
  return <AreaContext.Provider value={area}>{children}</AreaContext.Provider>;
}
