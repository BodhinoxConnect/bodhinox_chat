// Platform console shell (Phase 14). Rendered only for a signed-in user whose
// verified email is in PLATFORM_ADMIN_EMAILS or who is active platform staff
// (the nav shows what their role may use), who has a verified MFA factor
// and a recent MFA confirmation on this session, and only when
// PLATFORM_DATABASE_URL is set. Everyone else gets notFound(). Pages hold no
// data of their own: they load it from /api/platform/*, which repeats the
// same checks on every call. Not linked from the tenant navigation.

import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { cookieNames } from '@/lib/auth/cookies';
import { shopCustomDomainEnabled } from '@/lib/commerce/shop-domain-config';
import { platformDatabaseConfigured } from '@/lib/db/prisma';
import { getPlatformPageAccess } from '@/lib/platform/auth';
import { statusPageMode } from '@/lib/status/config';
import { platformCan, type PlatformPermission } from '@/lib/platform/permissions';
import { ConsoleShell, type ConsoleNavKey } from './_components/console-shell';
import { PlatformGate } from './_components/platform-gate';
import { PlatformRoleProvider } from './_components/platform-role';
import { PlatformSessionRefresh } from './_components/platform-session-refresh';
import { PlatformStepUp } from './_components/platform-step-up';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Platform',
  robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false } },
};

/** The permissions a console page needs (one of them is enough); the shell shows only the items the role may use. */
const NAV: [ConsoleNavKey, ...PlatformPermission[]][] = [
  ['overview', 'read'],
  ['tenants', 'read'],
  ['plans', 'plans'],
  ['billing', 'billing'],
  ['aiUsage', 'ai_usage'],
  ['aiPrices', 'ai_usage'],
  ['health', 'health'],
  ['whatsapp', 'health'],
  // ca3-a: health for the checks, billing for the price and the usage.
  ['voice', 'health', 'billing'],
  ['shopDomains', 'health'],
  ['tickets', 'support'],
  ['support', 'support'],
  ['audit', 'read'],
  ['team', 'team'],
  ['announcements', 'announcements'],
  ['status', 'announcements'],
  ['ai', 'ai_settings'],
  ['demo', 'demo'],
];

export default async function PlatformLayout({ children }: { children: React.ReactNode }) {
  const access = await getPlatformPageAccess();
  if (!access) {
    // An expired access cookie with a live refresh cookie: refresh on the client, then re-check.
    const jar = await cookies();
    if (platformDatabaseConfigured() && !jar.get(cookieNames().access) && jar.get(cookieNames().refresh)) return <PlatformSessionRefresh />;
    notFound();
  }
  if (access.kind !== 'ok') return <PlatformGate kind={access.kind} />;
  const allowed = NAV.filter(([, ...permissions]) => permissions.some((permission) => platformCan(access.admin.role, permission))).map(([key]) => key)
    // v1.4-f: hidden while shops cannot have their own web address.
    .filter((key) => key !== 'shopDomains' || shopCustomDomainEnabled())
    // v1.4-n: hidden unless the status page is served in the app.
    .filter((key) => key !== 'status' || statusPageMode() === 'in_app');
  return (
    <ConsoleShell allowed={allowed} email={access.admin.email} role={access.admin.role}>
      <PlatformRoleProvider role={access.admin.role}>{children}</PlatformRoleProvider>
      {/* Asks for a code when the session's MFA confirmation ages out mid-visit, then retries the call. */}
      <PlatformStepUp />
    </ConsoleShell>
  );
}
