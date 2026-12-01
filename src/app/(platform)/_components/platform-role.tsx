'use client';

// The signed-in admin's console role, from the server layout, so pages can hide what the role
// cannot do. Display only: every /api/platform/* route checks the role again.

import { createContext, useContext } from 'react';
import { useTranslations } from 'next-intl';
import { platformCan, type PlatformPermission, type PlatformRole } from '@/lib/platform/permissions';

const RoleContext = createContext<PlatformRole | null>(null);

export function PlatformRoleProvider({ role, children }: { role: PlatformRole; children: React.ReactNode }) {
  return <RoleContext.Provider value={role}>{children}</RoleContext.Provider>;
}

/** Whether the signed-in admin's role includes the permission. */
export function usePlatformCan(permission: PlatformPermission): boolean {
  return platformCan(useContext(RoleContext), permission);
}

/** Renders the page only for a role that includes the permission. */
export function PlatformPermissionGate({ permission, children }: { permission: PlatformPermission; children: React.ReactNode }) {
  const t = useTranslations('Platform');
  if (!usePlatformCan(permission)) return <p className="text-muted-foreground text-sm">{t('forbidden')}</p>;
  return <>{children}</>;
}
