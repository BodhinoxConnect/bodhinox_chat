'use client';

/**
 * Settings › Team members as a Members | Groups | Permissions tab strip
 * with counts and "N of M seats used". Each tab keeps the app's own
 * card (roster with invites and roles, teams editor, editable permission
 * matrix). Permissions shows to those who can change them, as before (the
 * restriction rows are admin-only). With custom roles on, that table is on Settings › Roles and the tab is gone.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Plus } from 'lucide-react';

import { RequireRole } from '@/components/auth/require-role';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { MembersTab } from './members-tab';
import { PresenceRecordingCard } from './presence-recording';
import { SettingsPanelHead } from './settings-panel-head';
import { PermissionsMatrix } from './roles/permissions-matrix';
import { TeamsCard } from './teams/teams-card';

type Tab = 'members' | 'groups' | 'permissions';

interface Counts {
  members: number | null;
  groups: number | null;
  seats: number | null;
  plan: string | null;
}

export function TeamSection({ customRolesOn = false }: { customRolesOn?: boolean }) {
  const t = useTranslations('SettingsRedesign.team');
  const { accountId, canManageMembers } = useAuth();
  const tm = useTranslations('Settings.members');
  const [tab, setTab] = useState<Tab>('members');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [counts, setCounts] = useState<Counts>({ members: null, groups: null, seats: null, plan: null });

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    const json = (url: string) => authFetch(url, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    void Promise.all([json('/api/account/members'), canManageMembers ? json('/api/teams') : null, json('/api/account/plan')])
      .then(([members, teams, plan]) => {
        if (!live) return;
        setCounts({
          members: Array.isArray(members?.members) ? members.members.length : null,
          groups: Array.isArray(teams?.teams) ? teams.teams.length : null,
          seats: typeof plan?.limits?.seats === 'number' ? plan.limits.seats : null,
          plan: typeof plan?.planName === 'string' ? plan.planName : null,
        });
      });
    return () => { live = false; };
  }, [accountId, canManageMembers, tab]);

  const showPermissions = canManageMembers && !customRolesOn;
  const tabs: { id: Tab; label: string; count: number | null }[] = [
    { id: 'members', label: t('members'), count: counts.members },
    { id: 'groups', label: t('groups'), count: counts.groups },
    ...(showPermissions ? [{ id: 'permissions' as const, label: t('permissions'), count: null }] : []),
  ];

  let panel: ReactNode;
  if (tab === 'groups') panel = <TeamsCard canEdit={canManageMembers} />;
  else if (tab === 'permissions' && showPermissions) panel = <PermissionsMatrix canEdit={canManageMembers} />;
  else panel = <MembersTab customRolesOn={customRolesOn} inviteOpen={inviteOpen} onInviteOpenChange={setInviteOpen} />;

  return (
    <div data-support-area="settings.team" key={accountId} className="space-y-6">
      {/* The page title sits above the tabs so it shows on every tab; Add member opens the invite on Members. */}
      <SettingsPanelHead
        title={tm('title')}
        description={tm('description')}
        action={
          <RequireRole min="admin">
            <Button onClick={() => { setTab('members'); setInviteOpen(true); }}>
              <Plus className="size-4" />
              {tm('inviteMember')}
            </Button>
          </RequireRole>
        }
      />
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* The grey pill tabs used everywhere else in the app (Call history and the section tabs). */}
        <Tabs value={tab === 'permissions' && !showPermissions ? 'members' : tab} onValueChange={(v) => setTab(v as Tab)} className="no-scrollbar max-w-full overflow-x-auto">
          <TabsList aria-label={t('tabs')}>
            {tabs.map((item) => (
              <TabsTrigger key={item.id} value={item.id} className="px-3">
                {item.label}
                {item.count != null ? <span className="text-muted-foreground tabular-nums">{item.count}</span> : null}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {counts.members !== null && counts.seats !== null && (
          <p className="text-xs text-muted-foreground tabular-nums">
            {counts.plan ? t('seatsOnPlan', { used: counts.members, total: counts.seats, plan: counts.plan }) : t('seats', { used: counts.members, total: counts.seats })}
          </p>
        )}
      </div>
      <div id="team-tab-panel">{panel}</div>
      {tab === 'members' && canManageMembers && <PresenceRecordingCard />}
    </div>
  );
}
