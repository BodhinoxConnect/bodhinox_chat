'use client';

import { Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ClipboardCheck, Sparkles } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { useTheme } from '@/hooks/use-theme';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { PageHeader } from '@/components/ui/page-header';
import { SettingsRail, type RailExtraItem } from '@/components/settings/settings-rail';
import { SettingsOverview } from '@/components/settings/settings-overview';
import { ProfileForm } from '@/components/settings/profile-form';
import { SecurityPanel } from '@/components/settings/security-panel';
import { AppearancePanel } from '@/components/settings/appearance-panel';
import { QuickRepliesManager } from '@/components/settings/quick-replies-manager';
import { FieldsAndTagsPanel } from '@/components/settings/fields-and-tags-panel';
import { DealsSettings } from '@/components/settings/deals-settings';
import { InboxPanelHead, InboxSettings } from '@/components/settings/inbox-settings';
import { WorkingHoursCard } from '@/components/settings/inbox/working-hours-card';
import { HoursExceptionsCard } from '@/components/settings/inbox/hours-exceptions-card';
import { RoutingRulesCard } from '@/components/settings/inbox/routing-rules-card';
import { AutomationPauseCard } from '@/components/settings/inbox/automation-pause-card';
import { HandoffReminderCard } from '@/components/settings/inbox/handoff-reminder-card';
import { DeletedMessagesCard } from '@/components/settings/inbox/deleted-messages-card';
import { ResolveCard } from '@/components/settings/inbox/resolve-card';
import { ReadReceiptsCard } from '@/components/settings/inbox/read-receipts-card';
import { SpamProtectionCard } from '@/components/settings/inbox/spam-protection-card';
import { AssignmentModeCard } from '@/components/settings/inbox/assignment-mode-card';
import { VisibilityCard } from '@/components/settings/inbox/visibility-card';
import { ConversionEventsSettings } from '@/components/settings/conversion-events-settings';
import { MediaLibraryCard } from '@/components/settings/media-library-card';
import { NotificationPreferences } from '@/components/settings/notification-preferences';
import { TeamSection } from '@/components/settings/team-section';
import { AuditLogTable } from '@/components/settings/audit-log/audit-log-table';
import { VoiceSettings } from '@/components/voice/voice-settings';
import { WorkspaceSection } from '@/components/settings/workspace-section';
import { ChannelsSection } from '@/components/settings/channels-section';
import { IntegrationsSection } from '@/components/settings/integrations-section';
import { SettingsDraftProvider, SettingsSaveBar, useUnsavedSections } from '@/components/settings/settings-draft';
import { ApiKeysSettings } from '@/components/settings/api-keys-settings';
import { WebhooksSettings } from '@/components/settings/webhooks-settings';
import { PlanPanel } from '@/components/settings/plan-panel';
import { BillingSection } from '@/components/settings/billing/billing-section';
import { MetaAdsCard } from '@/components/settings/meta-ads-card';
import { FeatureLocked } from '@/components/billing/feature-locked';
import { planAllows, usePlan } from '@/lib/billing/client';
import { RateCardEditor } from '@/components/settings/rate-card-editor';
import { AiAssistantSettings } from '@/components/settings/ai-assistant-settings';
import { AiQuality } from '@/components/settings/ai-quality';
import { PrivacySection } from '@/components/settings/privacy/privacy-section';
import { NeedsReviewPanel } from '@/components/settings/needs-review-panel';
import { authFetch } from '@/lib/auth/client';
import { HelpLink } from '@/components/help/help-link';
import { RelatedSettings, SettingsSearch } from '@/components/settings/settings-search';
import { useSendGuard } from '@/hooks/use-send-guard';
import { SETTINGS_INDEX, type SettingsIndexEntry } from '@/lib/settings/settings-index';
import {
  hiddenSections,
  railSection,
  resolveSection,
  SECTION_META,
  visibleSection,
  voiceHidden,
  webchatHidden,
  type SettingsSection,
} from '@/components/settings/settings-sections';

/** The admin-only AI assistant section (`?tab=ai`). */
const AI_SECTION = 'ai';
/** Admins' and owners' list of sends whose outcome is uncertain (`?tab=needs-review`). */
const REVIEW_SECTION = 'needs-review';
type ExtraSection = typeof AI_SECTION | typeof REVIEW_SECTION;

// `useSearchParams` opts this page out of static prerendering unless it
// sits under a Suspense boundary. Without one, the production build hits
// the "missing Suspense with CSR bailout" error and the whole page bails
// to client-side rendering — shipping a settings screen whose rail never
// wires up its click handlers. You land on the section the URL carried
// (the account-menu Settings link points at `?tab=whatsapp`) and can't
// navigate away. Mirror the login/signup split: a thin wrapper supplies
// the boundary; the inner component reads the query string.
export default function SettingsPage() {
  return (
    <Suspense fallback={null}>
      <SettingsDraftProvider>
        <SettingsPageInner />
      </SettingsDraftProvider>
    </Suspense>
  );
}

function SettingsPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { accountId, defaultCurrency, canEditSettings, canManageMembers } = useAuth();
  const plan = usePlan();
  const unsaved = useUnsavedSections();
  const tLeave = useTranslations('SettingsRedesign.saveBar');
  const confirm = useConfirm();
  const { mode } = useTheme();
  const t = useTranslations('Settings');
  const tAi = useTranslations('AiAssistantSettings');
  const tReview = useTranslations('NeedsReview');

  // The URL (`?tab=`) is the single source of truth for the active
  // section — deep-linkable, and it keeps the existing links in the
  // app sidebar/header working. Legacy tab values (tags, custom-fields)
  // resolve onto their new home; unknown/empty → the Overview landing.
  // `?tab=ai` (the AI assistant, admins only) is handled here, outside
  // the shared section list.
  const rawTab = searchParams.get('tab');
  const showAi = rawTab === AI_SECTION && canEditSettings;
  const showReview = rawTab === REVIEW_SECTION && canManageMembers;
  // The rail's count of sends to review: read once here, then kept current by the panel.
  const [reviewCount, setReviewCount] = useState<number | null>(null);
  useEffect(() => {
    if (!canManageMembers) return;
    let live = true;
    void authFetch('/api/needs-review?count=1', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { total?: number } | null) => { if (live && typeof data?.total === 'number') setReviewCount(data.total); })
      .catch(() => {});
    return () => { live = false; };
  }, [canManageMembers, accountId]);
  // A channel the workspace does not use has no tabs here (its connection,
  // and WhatsApp's templates); an old link to one opens Settings › Channels,
  // where it is turned on. Until the channel state loads nothing is hidden.
  const { data: channels, refresh: refreshChannels } = useWorkspaceChannels();
  // The audit log is for admins and owners only (the API refuses everyone else).
  const webchatState = channels?.webchat;
  const voiceState = channels?.voice;
  const hidden = useMemo(() => {
    const set = new Set(hiddenSections(channels?.enabled ?? null));
    if (!canManageMembers) set.add('audit-log');
    // Website chat (WEBCHAT_ENABLED): shown only when the channel state carries it, so it stays
    // hidden while the switch is off and while the state is unknown (fail closed).
    if (webchatHidden({ webchat: webchatState })) set.add('webchat');
    // ca1-e AI phone calls: the same rule, and for admins and owners only.
    if (!canEditSettings || voiceHidden({ voice: voiceState })) set.add('voice');
    return set as ReadonlySet<SettingsSection>;
  }, [channels?.enabled, webchatState, voiceState, canEditSettings, canManageMembers]);
  const section = visibleSection(resolveSection(rawTab), hidden);
  const sendGuardOn = useSendGuard() !== null;
  // Connecting or removing a number or account here changes a channel's
  // state; reload it when leaving a section so the nav and banners agree.
  useEffect(() => () => { void refreshChannels(); }, [section, refreshChannels]);
  const extraItems: RailExtraItem[] = [
    ...(canEditSettings ? [{ id: AI_SECTION, label: tAi('railLabel'), icon: Sparkles, group: 'workspace' as const }] : []),
    ...(canManageMembers ? [{ id: REVIEW_SECTION, label: tReview('railLabel'), icon: ClipboardCheck, group: 'billing' as const,
      badge: reviewCount ? reviewCount : undefined }] : []),
  ];
  const extra: ExtraSection | null = showAi ? AI_SECTION : showReview ? REVIEW_SECTION : null;

  /** Opens a section. Resolves false when the person chose to stay (unsaved changes). */
  const go = async (next: SettingsSection | ExtraSection): Promise<boolean> => {
    // Leaving a section with unsaved changes drops them; ask first.
    const current = extra ?? section;
    if (next !== current && unsaved.size > 0
      && !(await confirm({ title: tLeave('leaveConfirm'), confirmLabel: tLeave('discard'), destructive: true }))) return false;
    // A section that lives on its own page (Templates) opens that page.
    const href = next === AI_SECTION || next === REVIEW_SECTION ? undefined : SECTION_META[next].href;
    if (href) { router.push(href); return true; }
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', next);
    router.replace(`/settings?${params.toString()}`, { scroll: false });
    return true;
  };
  const select = (next: SettingsSection | ExtraSection) => { void go(next); };

  // Search results and "Related" links: a settings entry opens its section (and
  // scrolls to its card); an AI page entry opens that page.
  const canOpen = (entry: SettingsIndexEntry) => {
    if (entry.requires === 'edit-settings' && !canEditSettings) return false;
    if (entry.requires === 'manage-members' && !canManageMembers) return false;
    if (!entry.section || entry.section === AI_SECTION || entry.section === REVIEW_SECTION) return true;
    // ie-a: no search result for a card that is not shown (its switch is off).
    if (entry.id === 'send-guard' && !sendGuardOn) return false;
    return !hidden.has(entry.section);
  };
  const searchable = useMemo(
    () => SETTINGS_INDEX.filter(canOpen),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hidden, canEditSettings, canManageMembers, sendGuardOn],
  );
  const openEntry = (entry: SettingsIndexEntry) => {
    if (!entry.section) {
      router.push(entry.href);
      return;
    }
    const anchor = entry.anchor;
    void go(entry.section).then((opened) => {
      if (opened && anchor) {
        window.setTimeout(() => document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
      }
    });
  };

  // The Integrations grid's Webhooks card opens API & webhooks at the webhooks list.
  const openWebhooks = () => {
    void go('api').then((opened) => {
      if (opened) window.setTimeout(() => document.getElementById('webhooks')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
    });
  };

  // Cheap, fetch-free rail hints. The Overview landing carries the
  // full live status/counts; the rail just surfaces the two that are
  // already in context.
  const hints: Partial<Record<SettingsSection, ReactNode>> = useMemo(
    () => ({
      appearance: mode.charAt(0).toUpperCase() + mode.slice(1),
      deals: defaultCurrency,
    }),
    [mode, defaultCurrency]
  );

  const panel: Record<SettingsSection, ReactNode> = {
    overview: <SettingsOverview onSelect={select} hidden={hidden} />,
    profile: <ProfileForm />,
    security: <SecurityPanel />,
    appearance: <AppearancePanel />,
    notifications: <NotificationPreferences key={accountId} />,
    privacy: <PrivacySection key={accountId} />,
    workspace: <WorkspaceSection key={accountId} />,
    channels: <ChannelsSection active="channels" hidden={hidden} onSelect={select} />,
    whatsapp: <ChannelsSection active="whatsapp" hidden={hidden} onSelect={select} />,
    instagram: <ChannelsSection active="instagram" hidden={hidden} onSelect={select} />,
    webchat: <ChannelsSection active="webchat" hidden={hidden} onSelect={select} />,
    // Campaigns > Templates is the one templates screen (next.config.ts redirects ?tab=templates).
    templates: null,
    'quick-replies': <QuickRepliesManager />,
    fields: <FieldsAndTagsPanel />,
    deals: <DealsSettings />,
    inbox: (
      <div key={accountId} className="space-y-10" data-support-area="settings.inbox">
        {/* Hours and the away reply, then the reply-time target, then who gets each chat. */}
        <InboxPanelHead />
        {/* Ids are the settings search's anchors (settings-index.ts) and the head's jump links. */}
        <div id="working-hours" className="scroll-mt-4" data-support-area="settings.inbox.working-hours"><WorkingHoursCard canEdit={canEditSettings} /></div>
        {/* v3.0-c: renders nothing (its own #holidays wrapper included) while WORKING_HOURS_V2_ENABLED is off. */}
        <HoursExceptionsCard canEdit={canEditSettings} />
        <div id="reply-target" className="scroll-mt-4"><InboxSettings /></div>
        <div id="routing" className="scroll-mt-4" data-support-area="settings.inbox.routing"><RoutingRulesCard canEdit={canEditSettings} /></div>
        {/* Stage 5: automation pause (5D), assignment mode and agent visibility (5E). */}
        <div id="automation-pause" className="scroll-mt-4"><AutomationPauseCard canEdit={canEditSettings} /></div>
        <div id="handoff-reminder" className="scroll-mt-4"><HandoffReminderCard canEdit={canEditSettings} /></div>
        {/* v1.3-q: renders nothing (its own #read-receipts wrapper included) while READ_RECEIPTS_ENABLED is off. */}
        <ReadReceiptsCard canEdit={canEditSettings} />
        {/* left-c: the same, while WHATSAPP_MESSAGE_DELETE_ENABLED is off. */}
        <DeletedMessagesCard canEdit={canEditSettings} />
        {/* v3.0-a: renders nothing while RESOLVE_HANDBACK_ENABLED and RESOLVE_SUMMARY_ENABLED are both off. */}
        <ResolveCard canEdit={canEditSettings} />
        {/* spam-a: renders nothing for agents, and for everyone while WHATSAPP_SPAM_PROTECTION_ENABLED is off. */}
        {canEditSettings && <SpamProtectionCard />}
        <div id="assignment" className="scroll-mt-4"><AssignmentModeCard canEdit={canEditSettings} /></div>
        <div id="visibility" className="scroll-mt-4"><VisibilityCard canEdit={canEditSettings} /></div>
      </div>
    ),
    voice: <VoiceSettings key={accountId} onOpenWorkspace={() => select('workspace')} />,
    'conversion-events': <ConversionEventsSettings key={accountId} canEdit={canEditSettings} />,
    media: <MediaLibraryCard key={accountId} />,
    members: <TeamSection key={accountId} />,
    // Locked API and ads tabs keep their content below the notice: existing keys can still be
    // revoked and the ad account disconnected (the server refuses only new work).
    api: (
      <div className="space-y-10" data-support-area="settings.api">
        {!planAllows(plan, 'api_access') && <FeatureLocked feature="api_access" />}
        <ApiKeysSettings />
        <div id="webhooks" className="scroll-mt-4" data-support-area="settings.api.webhooks"><WebhooksSettings /></div>
      </div>
    ),
    // One Integrations card grid; old Payments and Meetings & shipping links land on their card.
    integrations: <IntegrationsSection onOpenApi={openWebhooks} onOpenSection={select} />,
    payments: <IntegrationsSection focus="payments" onOpenApi={openWebhooks} onOpenSection={select} />,
    connections: <IntegrationsSection focus="connections" onOpenApi={openWebhooks} onOpenSection={select} />,
    'audit-log': planAllows(plan, 'audit_log') ? <AuditLogTable key={accountId} canView={canManageMembers} /> : <FeatureLocked feature="audit_log" />,
    ads: (
      <div className="space-y-10" data-support-area="settings.ads">
        {!planAllows(plan, 'meta_ads') && <FeatureLocked feature="meta_ads" />}
        <MetaAdsCard key={accountId} />
      </div>
    ),
    plan: (
      <div className="space-y-10" data-support-area="settings.plan">
        <PlanPanel />
        <BillingSection key={accountId} />
        <RateCardEditor />
        <HelpLink section="billing" />
      </div>
    ),
  };

  return (
    <div>
      <PageHeader title={t('pageTitle')} subtitle={t('pageDesc')} className="mb-0">
        <SettingsSearch entries={searchable} onOpen={openEntry} />
      </PageHeader>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[224px_minmax(0,1fr)] lg:items-start lg:gap-8 xl:grid-cols-[232px_minmax(0,1fr)]">
        <div className="min-w-0 lg:sticky lg:top-0 lg:self-start lg:border-e lg:border-border lg:pe-3">
          <SettingsRail active={extra ?? railSection(section)} onSelect={select} hints={hints}
            extraItems={extraItems} onSelectExtra={(id) => select(id === REVIEW_SECTION ? REVIEW_SECTION : AI_SECTION)}
            hidden={hidden} unsaved={unsaved} />
        </div>
        <div className="mx-auto w-full min-w-0 max-w-[880px] pb-16">
          <RelatedSettings section={extra ?? section} canOpen={canOpen} onOpen={openEntry} />
          {showAi ? (
            <div key={accountId} className="space-y-10" data-support-area="settings.ai">
              <AiAssistantSettings />
              <AiQuality />
            </div>
          ) : showReview ? (
            <NeedsReviewPanel key={accountId} onCountChange={setReviewCount} />
          ) : panel[section]}
          <SettingsSaveBar />
        </div>
      </div>
    </div>
  );
}
