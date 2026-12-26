'use client';

/**
 * The account menu in the top bar (the one place it lives): your name and
 * workspace, Available / Away (and Busy, v3.0-d), the workspace switcher, Profile, Settings and
 * Sign out. The avatar carries your availability dot.
 */

import Link from 'next/link';
import { useState } from 'react';
import { LogOut, Moon, Settings, Sun, User } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/hooks/use-auth';
import { useTheme } from '@/hooks/use-theme';
import type { ManualStatus } from '@/lib/presence';
import { setManualAway, setManualStatus, useManualStatus, useOnShift, useStatusV2Available } from '@/lib/presence-manual';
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

const STATUS_DOT: Record<ManualStatus, string> = { available: 'bg-emerald-500', busy: 'bg-red-500', away: 'bg-amber-500' };

export function AccountMenu() {
  const t = useTranslations('Sidebar');
  const tHeader = useTranslations('Header');
  const { profile, account, accountRole, access, signOut } = useAuth();
  const status = useManualStatus();
  // v3.0-d: Busy is offered, and the end of a shift told, only while the server has the status route.
  const statusV2 = useStatusV2Available();
  const onShift = useOnShift();
  const tMode = useTranslations('ModeToggle');
  const { mode, toggleMode } = useTheme();
  // The workspace list loads each time the menu opens.
  const workspaces = useWorkspaces({ auto: false });
  const switcher = useWorkspaceSwitch();
  const [creating, setCreating] = useState(false);
  const initial = profile?.full_name?.charAt(0)?.toUpperCase() ?? profile?.email?.charAt(0)?.toUpperCase() ?? '';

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
            {/* Your availability: green when new chats can be assigned to you, red when busy, amber when away. */}
            <span
              data-availability={status}
              aria-hidden
              className={cn('ring-card absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full ring-2', STATUS_DOT[status])}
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
              <span aria-hidden className={cn('ring-card absolute -end-0.5 -bottom-0.5 size-3 rounded-full ring-2', STATUS_DOT[status])} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[13px] leading-5 font-semibold">{profile?.full_name ?? t('defaultUser')}</p>
              <p className="text-muted-foreground truncate text-[11px] leading-4" title={account?.name ?? undefined}>
                {account?.name ?? profile?.email ?? ''}
              </p>
            </div>
            <RoleChip role={accountRole} name={access?.name} />
          </div>
          {/* Availability: tiles side by side; Busy and Away keep new chats from being auto-assigned to you. */}
          <DropdownMenuGroup className={cn('mt-1.5 grid gap-1', statusV2 ? 'grid-cols-3' : 'grid-cols-2')}>
            {(statusV2 ? (['available', 'busy', 'away'] as const) : (['available', 'away'] as const)).map((option) => (
              <DropdownMenuItem
                key={option}
                onClick={() => void (statusV2 ? setManualStatus(option) : setManualAway(option === 'away'))}
                data-availability-option={option}
                aria-current={status === option ? 'true' : undefined}
                className={cn(
                  'justify-center gap-1.5 rounded-lg ring-1 ring-inset',
                  status === option ? 'bg-card ring-border shadow-sm' : 'ring-transparent'
                )}
              >
                <span aria-hidden className={cn('size-2 rounded-full', STATUS_DOT[option])} />
                {t(`availability.${option}`)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
          {status !== 'available' && (
            <p className="text-muted-foreground px-2.5 pt-1 pb-0.5 text-[11px] leading-4">
              {status === 'busy' ? t('availability.busyHint') : t('availability.awayHint')}
            </p>
          )}
          {statusV2 && !onShift && (
            <p className="text-muted-foreground px-2.5 pt-1 pb-0.5 text-[11px] leading-4">{t('availability.offShift')}</p>
          )}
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
