'use client';

import { Crown, Shield, User, UserCog } from 'lucide-react';
import { useTranslations } from 'next-intl';

import type { AccountRole } from '@/lib/auth/roles';
import { cn } from '@/lib/utils';

// Per-role chip (the account menu, the switcher and /workspaces). One place, so the colours never drift.
const ROLE_CHIP: Record<AccountRole, { icon: typeof Crown; labelKey: string; className: string }> = {
  owner: { icon: Crown, labelKey: 'roleOwner', className: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
  admin: { icon: Shield, labelKey: 'roleAdmin', className: 'bg-primary/10 text-primary' },
  agent: { icon: UserCog, labelKey: 'roleAgent', className: 'bg-muted text-foreground' },
  viewer: { icon: User, labelKey: 'roleViewer', className: 'bg-muted text-muted-foreground' },
};

/** `name`: the member's custom role (v3.2-a), shown in place of the plain role. */
export function RoleChip({ role, name, className }: { role: AccountRole | null | undefined; name?: string | null; className?: string }) {
  const t = useTranslations('Sidebar');
  const chip = role ? ROLE_CHIP[role] : null;
  if (!chip) return null;
  return (
    <span title={name ?? undefined} className={cn('inline-flex max-w-32 shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold', chip.className, className)}>
      <chip.icon className="size-3 shrink-0" />
      <span className="truncate">{name ?? t(chip.labelKey)}</span>
    </span>
  );
}
