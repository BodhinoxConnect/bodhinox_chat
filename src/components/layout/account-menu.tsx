'use client';

/**
 * The account menu in the top bar (the one place it lives): your name and
 * workspace, Available / Away, the workspace switcher, Profile, Settings and
 * Sign out. The avatar carries your availability dot.
 */

import Link from 'next/link';
import { useState } from 'react';
import { LogOut, Moon, Settings, Sun, User } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/hooks/use-auth';
import { useTheme } from '@/hooks/use-theme';
import { setManualAway, useManualAway } from '@/lib/presence-manual';
import { cn } from '@/lib/utils';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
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
  const tMode = useTranslations('ModeToggle');
  const { mode, toggleMode } = useTheme();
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
          className="hover:bg-muted/70 focus:bg-muted/70 data-popup-open:bg-muted/70 flex items-center gap-2 rounded-lg px-1 py-1 transition-colors outline-none mobile-bar-circle max-lg:rounded-full max-lg:p-0.5 focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <span className="relative shrink-0">
            <Avatar className="size-8 max-lg:size-10">
              {profile?.avatar_url ? <AvatarImage src={profile.avatar_url} alt={profile.full_name ?? t('defaultAvatar')} /> : null}
              <AvatarFallback className="bg-primary/10 text-[color-mix(in_srgb,var(--primary)_70%,black)] dark:text-primary text-sm font-medium">{initial}</AvatarFallback>
            </Avatar>
            {/* Your availability: green when new chats can be assigned to you, amber when away. */}
            <span
              data-availability={away ? 'away' : 'available'}
              aria-hidden
              className={cn('ring-card absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full ring-2', away ? 'bg-amber-500' : 'bg-emerald-500')}
            />
          </span>
          <span className="header-word text-foreground hidden max-w-32 truncate text-xs font-medium xl:inline">
            {profile?.full_name ?? t('defaultUser')}
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={8} className="min-w-64">
          {/* You: a profile card with your photo and status dot, name, workspace and role. */}
          <div className="bg-muted/60 flex items-center gap-2.5 rounded-[10px] p-2.5">
            <span className="relative shrink-0">
              <Avatar className="size-10">
                {profile?.avatar_url ? <AvatarImage src={profile.avatar_url} alt="" /> : null}
                <AvatarFallback className="bg-primary/10 text-[color-mix(in_srgb,var(--primary)_70%,black)] dark:text-primary text-[15px] font-semibold">{initial}</AvatarFallback>
              </Avatar>
              <span aria-hidden className={cn('ring-card absolute -end-0.5 -bottom-0.5 size-3 rounded-full ring-2', away ? 'bg-amber-500' : 'bg-emerald-500')} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13px] leading-5 font-semibold">{profile?.full_name ?? t('defaultUser')}</p>
              <p className="text-muted-foreground truncate text-[11px] leading-4" title={account?.name ?? undefined}>
                {account?.name ?? profile?.email ?? ''}
              </p>
            </div>
            <RoleChip role={accountRole} />
          </div>
          {/* Availability: two tiles side by side; Away keeps new chats from being auto-assigned to you. */}
          <DropdownMenuGroup className="mt-1.5 grid grid-cols-2 gap-1">
            {([false, true] as const).map((isAway) => (
              <DropdownMenuItem
                key={String(isAway)}
                onClick={() => void setManualAway(isAway)}
                data-availability-option={isAway ? 'away' : 'available'}
                aria-current={away === isAway ? 'true' : undefined}
                className={cn(
                  'justify-center gap-1.5 rounded-lg ring-1 ring-inset',
                  away === isAway ? 'bg-card ring-border shadow-sm' : 'ring-transparent'
                )}
              >
                <span aria-hidden className={cn('size-2 rounded-full', isAway ? 'bg-amber-500' : 'bg-emerald-500')} />
                {isAway ? t('availability.away') : t('availability.available')}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          {away && <p className="text-muted-foreground px-2.5 pt-1 pb-0.5 text-[11px] leading-4">{t('availability.awayHint')}</p>}
          <DropdownMenuSeparator />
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
          {/* The top bar has this button on desktop. */}
          <DropdownMenuItem className="lg:hidden" onClick={toggleMode}>
            {mode === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
            {tMode('switchMode', { mode: mode === 'dark' ? 'light' : 'dark' })}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={signOut}>
            <LogOut className="size-4 rtl:-scale-x-100" />
            {t('menuSignOut')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateWorkspaceDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}
