'use client';

import type { ReactNode } from 'react';

import { useAuth } from '@/hooks/use-auth';
import { roleIn } from '@/lib/auth/member-access';
import { areasOfPage, type PageArea } from '@/lib/auth/page-areas';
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
    /** May the member open this page? */
    isOpen: (href: string) => !auth.access || areasOfPage(href).every((area) => roleFor(area) !== null),
  };
}

/**
 * The part of the screen that belongs to an area: inside it useAuth, useCan and RequireRole answer with the member's
 * level of that area. Without access to the area it shows `fallback` (nothing by default).
 */
export function AreaScope({ area, fallback = null, children }: { area: PageArea; fallback?: ReactNode; children: ReactNode }) {
  const { limited, roleFor } = useAreaAccess();
  if (limited && roleFor(area) === null) return <>{fallback}</>;
  return <AreaContext.Provider value={area}>{children}</AreaContext.Provider>;
}
