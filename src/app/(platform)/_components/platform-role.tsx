'use client';

// The signed-in admin's console role, from the server layout, so pages can hide what the role
// cannot do. Display only: every /api/platform/* route checks the role again.

import { createContext, useContext } from 'react';
import Link from 'next/link';
import { Lock } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { buttonVariants } from '@/components/ui/button';
import { ConsoleEmpty } from './console-ui';
import { platformCan, type PlatformPermission, type PlatformRole } from '@/lib/platform/permissions';

const RoleContext = createContext<PlatformRole | null>(null);

export function PlatformRoleProvider({ role, children }: { role: PlatformRole; children: React.ReactNode }) {
  return <RoleContext.Provider value={role}>{children}</RoleContext.Provider>;
}

/** Whether the signed-in admin's role includes the permission. */
export function usePlatformCan(permission: PlatformPermission): boolean {
  return platformCan(useContext(RoleContext), permission);
}

/** Renders the page only for a role that includes the permission; otherwise says so and points back to Overview. */
export function PlatformPermissionGate({ permission, children }: { permission: PlatformPermission; children: React.ReactNode }) {
  const t = useTranslations('Platform');
  if (!usePlatformCan(permission)) {
    return (
      <div data-testid="platform-forbidden">
        <ConsoleEmpty icon={Lock} title={t('forbidden')} body={t('forbiddenHelp')}
          action={<Link href="/platform" className={buttonVariants({ variant: 'secondary' })}>{t('forbiddenBack')}</Link>} />
      </div>
    );
  }
  return <>{children}</>;
}
