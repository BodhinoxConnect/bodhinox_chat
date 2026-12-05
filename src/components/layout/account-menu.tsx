'use client';

/**
 * The account menu in the top bar (the one place it lives): your name and
 * workspace, Available / Away, the workspace switcher, Profile, Settings and
 * Sign out. The avatar carries your availability dot.
 */

import Link from 'next/link';
import { useState } from 'react';
import { Check, LogOut, Settings, User } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/hooks/use-auth';
import { setManualAway, useManualAway } from '@/lib/presence-manual';
import { cn } from '@/lib/utils';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { CreateWorkspaceDialog } from '@/components/workspaces/create-workspace';
import { RoleChip } from '@/components/workspaces/role-chip';
import { WorkspaceSwitcherSection } from '@/components/workspaces/workspace-switcher';
import { useWorkspaces, useWorkspaceSwitch } from '@/components/workspaces/workspaces';

export function AccountMenu() {
  const t = useTranslations('Sidebar');
  const tHeader = useTranslations('Header');
  const { profile, account, accountRole, signOut } = useAuth();
  const away = useManualAway();
  // The workspace list loads each time the menu opens.
  const workspaces = useWorkspaces({ auto: false });
  const switcher = useWorkspaceSwitch();
  const [creating, setCreating] = useState(false);
  const initial = profile?.full_name?.charAt(0)?.toUpperCase() ?? profile?.email?.charAt(0)?.toUpperCase() ?? 'U';

  return (
    <>
      <DropdownMenu onOpenChange={(next) => { if (next) void workspaces.load(); }}>
        <DropdownMenuTrigger
          disabled={!!switcher.switching}
          data-testid="account-menu"
          aria-label={tHeader('openAccountMenu')}
          className="hover:bg-muted/70 focus:bg-muted/70 data-popup-open:bg-muted/70 flex items-center gap-2 rounded-lg px-1 py-1 transition-colors focus:outline-none"
        >
          <span className="relative shrink-0">
            <Avatar className="size-8">
              {profile?.avatar_url ? <AvatarImage src={profile.avatar_url} alt={profile.full_name ?? t('defaultAvatar')} /> : null}
              <AvatarFallback className="bg-primary/10 text-primary text-sm font-medium">{initial}</AvatarFallback>
            </Avatar>
            {/* Your availability: green when new chats can be assigned to you, amber when away. */}
            <span
              data-availability={away ? 'away' : 'available'}
              aria-hidden
              className={cn('ring-card absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2', away ? 'bg-amber-500' : 'bg-emerald-500')}
            />
          </span>
          <span className="text-foreground hidden max-w-32 truncate text-xs font-medium xl:inline">
            {profile?.full_name ?? t('defaultUser')}
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={6} className="bg-popover text-popover-foreground ring-border min-w-60">
          <div className="flex items-center gap-2 px-2 py-1.5">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{profile?.full_name ?? t('defaultUser')}</p>
              <p className="text-muted-foreground truncate text-xs" title={account?.name ?? undefined}>
                {account?.name ?? profile?.email ?? ''}
              </p>
            </div>
            <RoleChip role={accountRole} />
            <Check className="text-primary size-4 shrink-0" aria-hidden />
          </div>
          <DropdownMenuSeparator className="bg-border" />
          {/* Availability: Away keeps new chats from being auto-assigned to you. */}
          <DropdownMenuItem onClick={() => setManualAway(false)} data-availability-option="available">
            <span className="flex size-4 items-center justify-center"><span className="size-2 rounded-full bg-emerald-500" /></span>
            <span className="flex-1">{t('availability.available')}</span>
            {!away && <Check className="text-primary size-4" />}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setManualAway(true)} data-availability-option="away">
            <span className="flex size-4 items-center justify-center"><span className="size-2 rounded-full bg-amber-500" /></span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span>{t('availability.away')}</span>
              <span className="text-muted-foreground text-[11px] leading-tight">{t('availability.awayHint')}</span>
            </span>
            {away && <Check className="text-primary size-4" />}
          </DropdownMenuItem>
          <DropdownMenuSeparator className="bg-border" />
          <WorkspaceSwitcherSection
            workspaces={workspaces.workspaces}
            error={workspaces.error}
            switching={!!switcher.switching}
            onSwitch={(accountId) => void switcher.open(accountId)}
            onCreate={() => setCreating(true)}
          />
          <DropdownMenuItem render={<Link href="/settings?tab=profile" />}>
            <User className="size-4" />
            {t('menuProfile')}
          </DropdownMenuItem>
          <DropdownMenuItem render={<Link href="/settings" />}>
            <Settings className="size-4" />
            {t('menuSettings')}
          </DropdownMenuItem>
          <DropdownMenuSeparator className="bg-border" />
          <DropdownMenuItem onClick={signOut}>
            <LogOut className="size-4" />
            {t('menuSignOut')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateWorkspaceDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}
