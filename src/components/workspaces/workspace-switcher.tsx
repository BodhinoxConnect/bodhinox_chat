'use client';

// The workspace switcher: the first section of the sidebar's account menu (expanded sidebar, icon
// rail and phone drawer alike). The other workspaces (up to SWITCHER_MAX), "All workspaces" and
// "Create workspace". Rendered inside DropdownMenuContent, so keyboard and screen-reader support
// is the dropdown menu's own.

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { LayoutGrid, Loader2, Plus } from 'lucide-react';

import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { channelSummary, switcherRows, type WorkspaceItem } from './workspaces';

/** The muted line under a workspace's name: its channel names, "+N more", or "No channels yet". */
export function useChannelLine() {
  const t = useTranslations('Workspaces');
  return (w: WorkspaceItem, empty = t('noChannelsShort')) => {
    const { names, extra } = channelSummary(w);
    if (names.length === 0 && extra === 0) return empty;
    if (names.length === 0) {
      return [
        w.whatsappNumbers ? t('whatsappCount', { count: w.whatsappNumbers }) : null,
        w.instagramAccounts ? t('instagramCount', { count: w.instagramAccounts }) : null,
      ].filter(Boolean).join(' · ');
    }
    return [...names, ...(extra ? [t('more', { count: extra })] : [])].join(' · ');
  };
}

export function WorkspaceInitial({ name }: { name: string }) {
  return (
    <Avatar size="sm" className="shrink-0">
      <AvatarFallback className="bg-primary/12 text-primary text-xs font-semibold">{name.trim().charAt(0).toUpperCase() || '?'}</AvatarFallback>
    </Avatar>
  );
}

export function WorkspaceSwitcherSection({
  workspaces,
  error,
  switching,
  onSwitch,
  onCreate,
  onNavigate,
}: {
  /** Null while loading. */
  workspaces: WorkspaceItem[] | null;
  error: boolean;
  switching: boolean;
  onSwitch: (accountId: string) => void;
  onCreate: () => void;
  onNavigate?: () => void;
}) {
  const t = useTranslations('Workspaces');
  const channelLine = useChannelLine();
  const rows = workspaces ? switcherRows(workspaces) : null;

  return (
    <>
      {rows === null && !error ? (
        <div className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-xs" role="status">
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
          {t('loading')}
        </div>
      ) : null}
      {error ? <p className="text-muted-foreground px-2 py-1.5 text-xs" role="alert">{t('loadFailed')}</p> : null}
      {rows && rows.others.length > 0 ? (
        <DropdownMenuGroup data-testid="workspace-switcher">
          <DropdownMenuLabel>{t('switchTitle')}</DropdownMenuLabel>
          {rows.others.map((w) => (
            <DropdownMenuItem key={w.accountId} disabled={switching} data-workspace-id={w.accountId} onClick={() => onSwitch(w.accountId)}>
              <WorkspaceInitial name={w.name} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm">{w.name}</span>
                <span className="text-muted-foreground block truncate text-[11px]">{channelLine(w)}</span>
              </span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      ) : null}
      <DropdownMenuItem disabled={switching} render={<Link href="/workspaces" onClick={onNavigate} />}>
        <LayoutGrid className="size-4" />
        <span className="flex-1">{t('all')}</span>
        {rows?.more ? <span className="text-muted-foreground text-xs tabular-nums">{t('more', { count: rows.more })}</span> : null}
      </DropdownMenuItem>
      <DropdownMenuItem disabled={switching} onClick={onCreate}>
        <Plus className="size-4" />
        {t('create')}
      </DropdownMenuItem>
      <DropdownMenuSeparator className="bg-border" />
    </>
  );
}
