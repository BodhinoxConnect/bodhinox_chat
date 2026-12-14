'use client';
import { authFetch } from "@/lib/auth/client";

import { useEffect, useState, type ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { createClient } from '@/lib/data/client';
import { useAuth } from '@/hooks/use-auth';
import { useTheme } from '@/hooks/use-theme';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { THEMES } from '@/lib/themes';
import { CURRENCIES } from '@/lib/currency';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';

import { SECTION_META, type SettingsSection } from './settings-sections';
import { SettingsChip, StatusDot } from './settings-chip';
import { ROLE_META } from './role-meta';
import { SettingsGroup, SettingsPanel } from './settings-row';
import { SettingsPanelHead } from './settings-panel-head';
import { GroupedListRow } from '@/components/ui/grouped-list';
import type { IntegrationHealthRow } from '@/lib/platform/health';

/** The Overview's groups, in order: each status row sits under one short heading. */
type TileGroup = 'channels' | 'workspace' | 'account' | 'you';
const TILE_GROUPS: readonly TileGroup[] = ['channels', 'workspace', 'account', 'you'];

/** Connected tools and those needing attention, not counting the channels (they have their own rows). Pure. */
export function integrationCounts(rows: IntegrationHealthRow[] | null): { connected: number; attention: number } | null {
  if (!rows) return null;
  const tools = rows.filter((row) => row.kind !== 'whatsapp' && row.kind !== 'instagram');
  return {
    connected: tools.filter((row) => row.state === 'ok').length,
    attention: tools.filter((row) => row.state === 'attention').length,
  };
}

interface OverviewCounts {
  members: number | null;
  pendingInvites: number | null;
  templates: number | null;
  templatesPending: number | null;
  tags: number | null;
  customFields: number | null;
}

interface WhatsAppStatus {
  configured: boolean;
  connected: boolean;
}

export function SettingsOverview({
  onSelect,
  hidden,
}: {
  onSelect: (section: SettingsSection) => void;
  /** Sections the rail hides (a channel the workspace does not use): their tiles are hidden too. */
  hidden?: ReadonlySet<SettingsSection>;
}) {
  const { user, profile, accountId, accountRole, defaultCurrency, canManageMembers } =
    useAuth();
  const { mode, theme } = useTheme();
  const t = useTranslations('Settings.overview');
  const tRoles = useTranslations('Settings.roles');
  const tSections = useTranslations('Settings.sections');
  const tSettings = useTranslations('Settings');
  const tChannels = useTranslations('Channels.settings');
  // The Instagram tile reads the shared channel state (no extra request).
  const { data: channels, loading: channelsLoading } = useWorkspaceChannels();
  const instagram = channels?.channels.instagram ?? null;

  const [counts, setCounts] = useState<OverviewCounts | null>(null);
  const [countsLoading, setCountsLoading] = useState(true);
  // WhatsApp status is tracked separately: its health check decrypts the
  // token and pings Meta, which is far slower than the cheap count
  // queries. Gating it independently keeps a slow/flaky Meta round-trip
  // from blanking the rest of the landing.
  const [whatsapp, setWhatsapp] = useState<WhatsAppStatus | null>(null);
  const [whatsappLoading, setWhatsappLoading] = useState(true);
  // Connected tools for the Integrations row (the same health list Integrations reads).
  const [integrations, setIntegrations] = useState<IntegrationHealthRow[] | null>(null);
  const [integrationsLoading, setIntegrationsLoading] = useState(true);

  useEffect(() => {
    if (!user || !accountId) return;
    let cancelled = false;
    const db = createClient();
    const userId = user.id;
    const acctId = accountId;

    // Cheap counts — resolve fast, render immediately.
    (async () => {
      setCountsLoading(true);
      const [membersRes, invitesRes, templatesTotal, templatesPending, tagsRes, fieldsRes] =
        await Promise.allSettled([
          authFetch('/api/account/members', { cache: 'no-store' }).then((r) => r.json()),
          canManageMembers
            ? authFetch('/api/account/invitations', { cache: 'no-store' }).then((r) =>
                r.json(),
              )
            : Promise.resolve(null),
          db
            .from('message_templates')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', userId),
          db
            .from('message_templates')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', userId)
            .eq('status', 'PENDING'),
          db
            .from('tags')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', userId),
          db.from('custom_fields').select('id', { count: 'exact', head: true }),
        ]);

      if (cancelled) return;

      const members =
        membersRes.status === 'fulfilled' && Array.isArray(membersRes.value?.members)
          ? membersRes.value.members.length
          : null;
      const pendingInvites =
        invitesRes.status === 'fulfilled' &&
        invitesRes.value &&
        Array.isArray(invitesRes.value.invitations)
          ? invitesRes.value.invitations.length
          : null;

      setCounts({
        members,
        pendingInvites,
        templates:
          templatesTotal.status === 'fulfilled'
            ? templatesTotal.value.count ?? null
            : null,
        templatesPending:
          templatesPending.status === 'fulfilled'
            ? templatesPending.value.count ?? null
            : null,
        tags: tagsRes.status === 'fulfilled' ? tagsRes.value.count ?? null : null,
        customFields:
          fieldsRes.status === 'fulfilled' ? fieldsRes.value.count ?? null : null,
      });
      setCountsLoading(false);
    })();

    // WhatsApp connection status — slower, independent.
    (async () => {
      setWhatsappLoading(true);
      const [row, health] = await Promise.allSettled([
        // A workspace can connect several numbers; any one counts as set up.
        db
          .from('whatsapp_config')
          .select('phone_number_id')
          .eq('account_id', acctId)
          .limit(1),
        // Health of the default number.
        authFetch('/api/whatsapp/config', { cache: 'no-store' }).then((r) => r.json()),
      ]);
      if (cancelled) return;
      setWhatsapp({
        configured:
          row.status === 'fulfilled' &&
          !!(row.value.data as { phone_number_id?: string }[] | null)?.[0]?.phone_number_id,
        connected: health.status === 'fulfilled' && !!health.value?.connected,
      });
      setWhatsappLoading(false);
    })();

    // Integration health — independent too, so a slow check never blanks the other rows.
    (async () => {
      setIntegrationsLoading(true);
      const list = await authFetch('/api/integrations/health', { cache: 'no-store' })
        .then(async (r) => (r.ok ? ((await r.json()).integrations as IntegrationHealthRow[]) : null))
        .catch(() => null);
      if (cancelled) return;
      setIntegrations(list);
      setIntegrationsLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [user?.id, accountId, canManageMembers]);

  const displayName = profile?.full_name || profile?.email || t('yourAccount');
  const initial = (profile?.full_name || profile?.email || 'U').charAt(0).toUpperCase();
  const roleMeta = accountRole ? ROLE_META[accountRole] : null;
  const RoleIcon = roleMeta?.icon;

  const currencyLabel =
    CURRENCIES.find((c) => c.code === defaultCurrency)?.label ?? defaultCurrency;
  const themeName = THEMES.find((t) => t.id === theme)?.name ?? theme;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

  // Per-tile loading + subtitle. `null` counts render as a graceful
  // fallback so a single failed query never blanks a tile.
  const tools = integrationCounts(integrations);
  const tiles: {
    section: SettingsSection;
    group: TileGroup;
    loading: boolean;
    subtitle: ReactNode;
  }[] = [
    {
      section: 'whatsapp',
      group: 'channels',
      loading: whatsappLoading,
      subtitle: !whatsapp?.configured ? (
        t('notSetup')
      ) : whatsapp.connected ? (
        <>
          <StatusDot tone="ok" /> {t('connected')}
        </>
      ) : (
        <>
          <StatusDot tone="muted" /> {t('needsReconnecting')}
        </>
      ),
    },
    {
      section: 'instagram',
      group: 'channels',
      loading: !instagram && channelsLoading,
      subtitle: instagram?.state === 'live' ? (
        <>
          <StatusDot tone="ok" /> {t('connected')}
        </>
      ) : instagram?.state === 'attention' ? (
        <>
          <StatusDot tone="muted" /> {t('needsReconnecting')}
        </>
      ) : (
        t('notSetup')
      ),
    },
    {
      section: 'members',
      group: 'workspace',
      loading: countsLoading,
      subtitle:
        counts?.members == null
          ? t('viewTeamMembers')
          : `${t('membersCount', { count: counts.members })}${
              counts.pendingInvites
                ? ` · ${t('pendingInvites', { count: counts.pendingInvites })}`
                : ''
            }`,
    },
    {
      section: 'templates',
      group: 'workspace',
      loading: countsLoading,
      subtitle:
        counts?.templates == null
          ? t('manageTemplates')
          : `${t('templatesCount', { count: counts.templates })}${
              counts.templatesPending
                ? ` · ${t('pendingReview', { count: counts.templatesPending })}`
                : ''
            }`,
    },
    {
      section: 'deals',
      group: 'workspace',
      loading: false,
      subtitle: `${defaultCurrency} — ${currencyLabel}`,
    },
    {
      section: 'fields',
      group: 'workspace',
      loading: countsLoading,
      subtitle:
        counts?.tags == null && counts?.customFields == null
          ? t('tagsAndFields')
          : `${t('tagsCount', { count: counts?.tags ?? 0 })} · ${t('fieldsCount', {
              count: counts?.customFields ?? 0,
            })}`,
    },
    {
      section: 'integrations',
      group: 'account',
      loading: integrationsLoading,
      subtitle: !tools ? (
        t('integrationsHint')
      ) : tools.connected === 0 && tools.attention === 0 ? (
        t('noIntegrations')
      ) : (
        <>
          <StatusDot tone={tools.attention ? 'muted' : 'ok'} />{' '}
          {t('integrationsConnected', { count: tools.connected })}
          {tools.attention ? ` · ${t('integrationsAttention', { count: tools.attention })}` : ''}
        </>
      ),
    },
    {
      section: 'appearance',
      group: 'you',
      loading: false,
      subtitle: t('appearance', { mode: cap(mode), theme: themeName }),
    },
  ];

  return (
    <section className="animate-in fade-in-50 duration-200">
      <SettingsPanelHead title={tSections('overview')} />
      {/* Identity */}
      <SettingsPanel className="flex min-h-11 items-center gap-4 px-4 py-4">
        <Avatar size="lg" className="size-14">
          {profile?.avatar_url ? (
            <AvatarImage src={profile.avatar_url} alt={displayName} />
          ) : null}
          <AvatarFallback className="bg-primary/10 text-xl text-primary">
            {initial}
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1">
          <div className="truncate text-base font-semibold text-foreground">
            {displayName}
          </div>
          {profile?.email ? (
            <div className="truncate text-sm text-muted-foreground">
              {profile.email}
            </div>
          ) : null}
        </div>
        {roleMeta && RoleIcon ? (
          <SettingsChip variant={roleMeta.variant}>
            <RoleIcon />
            {tRoles(accountRole!)}
          </SettingsChip>
        ) : null}
      </SettingsPanel>

      {/* Status rows, one short group each: channels, workspace, account tools, you. */}
      {TILE_GROUPS.map((group) => {
        const rows = tiles.filter((tile) => tile.group === group && !hidden?.has(tile.section)
          // Instagram's row shows once its channel state says it is in use.
          && (tile.section !== 'instagram' || instagram?.enabled === true));
        if (rows.length === 0) return null;
        const heading = group === 'channels' ? tChannels('title')
          : group === 'you' ? tSettings('members.you')
          : tSettings(`groups.${group}`);
        return (
          <SettingsGroup key={group} className="mt-6" title={heading}>
            {rows.map(({ section, loading, subtitle }) => {
              const meta = SECTION_META[section];
              const Icon = meta.icon;
              return (
                <GroupedListRow
                  key={section}
                  onClick={() => onSelect(section)}
                  chevron
                  leading={
                    <span className="flex size-7 items-center justify-center rounded-[8px] bg-muted text-muted-foreground">
                      <Icon className="size-4" />
                    </span>
                  }
                  title={tSections(section)}
                  subtitle={loading ? (
                    <span className="inline-flex items-center gap-1.5">
                      <Loader2 className="size-3 animate-spin" /> {t('loading')}
                    </span>
                  ) : subtitle}
                />
              );
            })}
          </SettingsGroup>
        );
      })}
    </section>
  );
}
