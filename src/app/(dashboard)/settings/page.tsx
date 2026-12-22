'use client';

import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { CircleAlert } from 'lucide-react';
import { SettingsPanelHead } from '@/components/settings/settings-panel-head';
import { SettingsRail, type RailExtraItem } from '@/components/settings/settings-rail';
import { SettingsOverview } from '@/components/settings/settings-overview';
import { ProfileForm } from '@/components/settings/profile-form';
import { SecurityPanel } from '@/components/settings/security-panel';
import { QuickRepliesManager } from '@/components/settings/quick-replies-manager';
import { DealsSettings } from '@/components/settings/deals-settings';
import { InboxAssignmentPanel, InboxHoursPanel } from '@/components/settings/inbox-settings';
import { ConversionEventsSettings } from '@/components/settings/conversion-events-settings';
import { MediaLibraryCard } from '@/components/settings/media-library-card';
import { NotificationPreferences } from '@/components/settings/notification-preferences';
import { TeamSection } from '@/components/settings/team-section';
import { AuditLogTable } from '@/components/settings/audit-log/audit-log-table';
import { WorkspaceSection } from '@/components/settings/workspace-section';
import { ChannelsSection } from '@/components/settings/channels-section';
import { IntegrationsSection } from '@/components/settings/integrations-section';
import { WhatsAppPayCard } from '@/components/settings/whatsapp-pay-card';
import { PayuCard } from '@/components/settings/payu-card';
import { whatsappPayUiEnabled } from '@/lib/payments/whatsapp-pay/enabled';
import { SettingsDraftProvider, SettingsSaveBar, useUnsavedSections } from '@/components/settings/settings-draft';
import { ApiKeysSettings } from '@/components/settings/api-keys-settings';
import { WebhooksSettings } from '@/components/settings/webhooks-settings';
import { PlanPanel } from '@/components/settings/plan-panel';
import { BillingSection } from '@/components/settings/billing/billing-section';
import { FeatureLocked } from '@/components/billing/feature-locked';
import { planAllows, usePlan } from '@/lib/billing/client';
import { RateCardEditor } from '@/components/settings/rate-card-editor';
import { AiBehaviourSection, AiChannelsSection, AiSetupSection, AiUsageSection } from '@/components/settings/ai-sections';
import { PrivacySection } from '@/components/settings/privacy/privacy-section';
import { PaymentsCard } from '@/components/settings/payments-card';
import { WorkspaceAttributesSettings } from '@/components/settings/workspace-attributes-settings';
import { StoreSettingsPanel } from '@/components/commerce/settings/store-settings-panel';
import { NeedsReviewPanel } from '@/components/settings/needs-review-panel';
import { authFetch } from '@/lib/auth/client';
import { HelpLink } from '@/components/help/help-link';
import { SettingsSearch } from '@/components/settings/settings-search';
import { SettingsSectionProvider } from '@/components/settings/settings-tile';
import { SETTINGS_INDEX, type SettingsIndexEntry } from '@/lib/settings/settings-index';
import {
  hiddenSections,
  railSection,
  SHOP_SECTIONS,
  resolveSection,
  SECTION_META,
  visibleSection,
  webchatHidden,
  type SettingsSection,
} from '@/components/settings/settings-sections';

/** Admins' and owners' list of sends whose outcome is uncertain (`?tab=needs-review`). */
const REVIEW_SECTION = 'needs-review';
type ExtraSection = typeof REVIEW_SECTION;
/** Cards that moved from the old Inbox page to Chat assignment (their element ids). */
const ASSIGNMENT_ANCHORS = ['assignment', 'routing', 'visibility', 'automation-pause'];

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
  const t = useTranslations('Settings');
  const tBilling = useTranslations('Billing');
  const tReview = useTranslations('NeedsReview');
  const tMedia = useTranslations('MediaLibrary');

  // The URL (`?tab=`) is the single source of truth for the active
  // section — deep-linkable, and it keeps the existing links in the
  // app sidebar/header working. Legacy tab values (tags, custom-fields)
  // resolve onto their new home; unknown/empty → the Overview landing.
  // `?tab=needs-review` (admins only) is handled here, outside the shared
  // section list.
  const rawTab = searchParams.get('tab');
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
  // A channel the workspace does not use hides its extra tabs (WhatsApp's
  // templates); its own page stays, with the switch that turns it back on.
  // Until the channel state loads nothing is hidden.
  const { data: channels, refresh: refreshChannels } = useWorkspaceChannels();
  // The audit log is for admins and owners only (the API refuses everyone else).
  const webchatState = channels?.webchat;
  const hidden = useMemo(() => {
    const set = new Set(hiddenSections(channels?.enabled ?? null));
    if (!canManageMembers) {
      set.add('audit-log');
      // Invoices and the billing profile are for owners and admins (the server checks billing access too).
      set.add('invoices');
      set.add('billing-details');
    }
    // AI behaviour and AI usage are for admins and owners; everyone may read AI setup and AI channels.
    if (!canEditSettings) {
      set.add('ai');
      set.add('ai-usage');
    }
    // Website chat (WEBCHAT_ENABLED): shown only when the channel state carries it, so it stays
    // hidden while the switch is off and while the state is unknown (fail closed).
    if (webchatHidden({ webchat: webchatState })) set.add('webchat');
    return set as ReadonlySet<SettingsSection>;
  }, [channels?.enabled, webchatState, canManageMembers, canEditSettings]);
  const section = visibleSection(resolveSection(rawTab), hidden);
  // Sections that moved out of Settings (Templates, Fields & tags) open their own page; an old
  // ?tab=custom-fields link opens Contacts › Custom fields.
  const movedTo = rawTab === 'custom-fields' ? '/contacts/fields' : SECTION_META[section].href;
  useEffect(() => {
    if (movedTo) router.replace(movedTo);
  }, [movedTo, router]);
  // Settings › Shop: the store's own forms report unsaved edits here, so the rail can ask before leaving.
  const [shopDirty, setShopDirty] = useState(false);
  // An old link to a chat-assignment card (?tab=inbox#automation-pause) opens Chat assignment,
  // which holds those cards now; the hash is kept so the card scrolls into view.
  useEffect(() => {
    if (section !== 'inbox') return;
    const anchor = window.location.hash.slice(1);
    if (!ASSIGNMENT_ANCHORS.includes(anchor)) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', 'assignment');
    router.replace(`/settings?${params.toString()}#${anchor}`, { scroll: false });
    window.setTimeout(() => document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
  }, [section, searchParams, router]);
  // Connecting or removing a number or account here changes a channel's
  // state; reload it when leaving a section so the nav and banners agree.
  useEffect(() => () => { void refreshChannels(); }, [section, refreshChannels]);
  const extraItems: RailExtraItem[] = [
    ...(canManageMembers ? [{ id: REVIEW_SECTION, label: tReview('railLabel'), group: 'inbox' as const, icon: CircleAlert, tone: 'orange' as const,
      badge: reviewCount ? reviewCount : undefined }] : []),
  ];
  const extra: ExtraSection | null = showReview ? REVIEW_SECTION : null;
  const paneKey = extra ?? section;
  // Each pane opens at its top, like System Settings (a link to a card scrolls to it a moment later).
  const paneRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    paneRef.current?.closest('main')?.scrollTo({ top: 0 });
  }, [paneKey]);

  /** Opens a section. Resolves false when the person chose to stay (unsaved changes). */
  const go = async (next: SettingsSection | ExtraSection): Promise<boolean> => {
    // Leaving a section with unsaved changes drops them; ask first.
    const current = extra ?? section;
    if (next !== current && (unsaved.size > 0 || shopDirty)
      && !(await confirm({ title: tLeave('leaveConfirm'), confirmLabel: tLeave('leave'), destructive: true }))) return false;
    // A section that lives on its own page (Templates) opens that page.
    const href = next === REVIEW_SECTION ? undefined : SECTION_META[next].href;
    if (href) { router.push(href); return true; }
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', next);
    // A store section picked in one Shop group does not carry over to another page.
    params.delete('section');
    // From the list a pane is a step deeper (Back returns to the list); from pane to pane it takes its place.
    router[rawTab ? 'replace' : 'push'](`/settings?${params.toString()}`, { scroll: false });
    return true;
  };
  const select = (next: SettingsSection | ExtraSection) => { void go(next); };
  // Subscribing needs the billing details first: after saving them, go back to the plans.
  const backToPlans = useRef(false);

  // Search results: a settings entry opens its section (and
  // scrolls to its card); an AI page entry opens that page.
  const canOpen = (entry: SettingsIndexEntry) => {
    if (entry.requires === 'edit-settings' && !canEditSettings) return false;
    if (entry.requires === 'manage-members' && !canManageMembers) return false;
    if (!entry.section || entry.section === REVIEW_SECTION) return true;
    return !hidden.has(entry.section);
  };
  const searchable = useMemo(
    () => SETTINGS_INDEX.filter(canOpen),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hidden, canEditSettings, canManageMembers],
  );
  const openEntry = (entry: SettingsIndexEntry) => {
    if (!entry.section) {
      router.push(entry.href);
      return;
    }
    const anchor = entry.anchor;
    void go(entry.section).then((opened) => {
      if (opened && anchor) {
        // The card can take a moment to load: wait for it (up to 4 s), then a page with its own tabs
        // (WhatsApp) opens the tab that holds it, and it scrolls into view.
        let tries = 0;
        const reveal = () => {
          if (!document.getElementById(anchor) && ++tries < 40) { window.setTimeout(reveal, 100); return; }
          window.dispatchEvent(new CustomEvent('settings:reveal', { detail: anchor }));
          window.setTimeout(() => document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
        };
        window.setTimeout(reveal, 150);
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
  // full live status/counts; the rail just surfaces what is already in context.
  const hints: Partial<Record<SettingsSection, ReactNode>> = useMemo(
    () => ({ deals: defaultCurrency }),
    [defaultCurrency]
  );

  const withAi = (pane: ReactNode) => (planAllows(plan, 'ai_assistant') ? pane : <FeatureLocked feature="ai_assistant" />);
  const panel: Record<SettingsSection, ReactNode> = {
    overview: <SettingsOverview onSelect={select} hidden={hidden} />,
    profile: <ProfileForm />,
    security: <SecurityPanel />,
    notifications: <NotificationPreferences key={accountId} />,
    privacy: <PrivacySection key={accountId} />,
    workspace: <WorkspaceSection key={accountId} />,
    whatsapp: <ChannelsSection active="whatsapp" />,
    instagram: <ChannelsSection active="instagram" />,
    webchat: <ChannelsSection active="webchat" />,
    // Campaigns > Templates is the one templates screen (next.config.ts redirects ?tab=templates).
    templates: null,
    'quick-replies': <QuickRepliesManager />,
    // Fields & tags moved to Contacts; the effect above opens it there.
    fields: null,
    deals: <DealsSettings />,
    // Inbox › Working hours: hours, the away reply and the reply-time target.
    inbox: <InboxHoursPanel key={accountId} />,
    // Inbox › Chat assignment: assignment mode, routing, agent visibility and the automation pause.
    assignment: <InboxAssignmentPanel key={accountId} />,
    // Settings › Khaga AI: the set-once pages that used to be under More on the Khaga AI page.
    // Locked with the Khaga AI page itself when the plan has no AI (dashboard-shell.tsx).
    'ai-setup': withAi(<AiSetupSection key={accountId} canEdit={canEditSettings} />),
    ai: withAi(<AiBehaviourSection key={accountId} onOpenSetup={() => select('ai-setup')} />),
    'ai-channels': withAi(<AiChannelsSection key={accountId} onOpenSetup={() => select('ai-setup')} />),
    'ai-usage': withAi(<AiUsageSection key={accountId} />),
    'conversion-events': <ConversionEventsSettings key={accountId} canEdit={canEditSettings} />,
    media: <div key={accountId}><SettingsPanelHead title={t('sections.media')} description={tMedia('settingsDescription')} /><MediaLibraryCard /></div>,
    members: <TeamSection key={accountId} />,
    // Locked API and ads tabs keep their content below the notice: existing keys can still be
    // revoked and the ad account disconnected (the server refuses only new work).
    api: (
      <div data-support-area="settings.api" className="space-y-10">
        {/* One page title; API keys and Webhooks are its two cards. */}
        <SettingsPanelHead title={t('sections.api')} />
        {!planAllows(plan, 'api_access') && <FeatureLocked feature="api_access" />}
        <ApiKeysSettings />
        <div id="webhooks" className="scroll-mt-4" data-support-area="settings.api.webhooks"><WebhooksSettings /></div>
        {/* Workspace attributes ({{workspace.key}} in automation text and webhooks), which lived in Fields & tags. */}
        {canEditSettings ? <div id="workspace-attributes" className="scroll-mt-4"><WorkspaceAttributesSettings /></div> : null}
      </div>
    ),
    // One Integrations card grid; old Payments and Meetings & shipping links land on their card.
    integrations: <IntegrationsSection onOpenApi={openWebhooks} onOpenSection={select} />,
    // Connections › Payment providers: Razorpay and the other payment links providers.
    payments: (
      <div data-support-area="settings.payments" key={accountId}>
        <SettingsPanelHead title={t('sections.payments')} description={t('paymentsDescription')} />
        <PaymentsCard />
        <div id="integration-payu" tabIndex={-1} className="mt-10 scroll-mt-4 outline-none"><PayuCard /></div>
        {whatsappPayUiEnabled() && <div id="integration-whatsapp-pay" className="mt-10 scroll-mt-4"><WhatsAppPayCard /></div>}
      </div>
    ),
    connections: <IntegrationsSection focus="connections" onOpenApi={openWebhooks} onOpenSection={select} />,
    'audit-log': planAllows(plan, 'audit_log') ? <AuditLogTable key={accountId} canView={canManageMembers} /> : <FeatureLocked feature="audit_log" />,
    // The Meta ad account is one of the Integrations; ?tab=ads opens Integrations at its card.
    ads: <IntegrationsSection focus="ads" onOpenApi={openWebhooks} onOpenSection={select} />,
    // Billing, like ManyChat's: Plan & usage (Your plan, usage, what's included), Invoices, Billing details.
    plan: (
      <div data-support-area="settings.plan" className="space-y-10" key={accountId}>
        <div className="space-y-4">
          <SettingsPanelHead title={t('sections.plan')} description={t('plan.description')} />
          <BillingSection view="plan" onOpenDetails={() => { backToPlans.current = true; select('billing-details'); }} />
        </div>
        <PlanPanel />
        <RateCardEditor />
        <HelpLink section="billing" />
      </div>
    ),
    invoices: (
      <div className="space-y-4" key={accountId}>
        <SettingsPanelHead title={t('sections.invoices')} />
        <BillingSection view="invoices" />
      </div>
    ),
    'billing-details': (
      <div className="space-y-4" key={accountId}>
        <SettingsPanelHead title={t('sections.billing-details')} description={tBilling('profile.description')} note />
        <BillingSection view="details" onDetailsSaved={() => {
          if (!backToPlans.current) return;
          backToPlans.current = false;
          select('plan');
        }} />
      </div>
    ),
    ...shopPanels(),
  };

  function shopPanels(): Record<keyof typeof SHOP_SECTIONS, ReactNode> {
    const panel = (id: keyof typeof SHOP_SECTIONS) => (
      <div key={`${accountId}-${id}`} data-support-area="settings.shop">
        <SettingsPanelHead title={t(`sections.${id}`)} />
        <StoreSettingsPanel embedded={{ group: SHOP_SECTIONS[id], onDirtyChange: setShopDirty, onOpenGeneral: () => select('shop-store') }} />
      </div>
    );
    return { 'shop-store': panel('shop-store'), 'shop-selling': panel('shop-selling'), 'shop-customers': panel('shop-customers'), 'shop-other': panel('shop-other') };
  }

  return (
    // Phones, like the iPhone's Settings: first the list, then the chosen pane on its own (mobile.css).
    <div data-settings-view={rawTab ? 'pane' : 'list'}>
      {/* macOS System Settings (27 Golden Gate): the window's name is not shown; the sidebar runs flush to the edge,
          with search at its top. */}
      <h1 className="sr-only">{t('pageTitle')}</h1>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[260px_minmax(0,1fr)] lg:items-start lg:gap-10">
        <div data-title={t('pageTitle')} className="settings-sidebar min-w-0 lg:-my-6 lg:-ms-6 lg:min-h-[calc(100dvh-5rem)] lg:self-stretch lg:border-e lg:border-separator">
          <div className="settings-scroll space-y-3 lg:sticky lg:top-0 lg:max-h-[calc(100dvh-5rem)] lg:overflow-y-auto lg:px-3 lg:pt-4 lg:pb-6">
          <SettingsSearch entries={searchable} onOpen={openEntry} />
          <SettingsRail active={extra ?? railSection(section)} onSelect={select} hints={hints}
            extraItems={extraItems} onSelectExtra={() => select(REVIEW_SECTION)}
            hidden={hidden} unsaved={unsaved} />
          </div>
        </div>
        <div className="settings-mac mx-auto w-full min-w-0 max-w-[760px] pb-16">
          <SettingsSectionProvider section={paneKey}>
          {/* Keyed by section so each new pane fades up into place. */}
          <div key={paneKey} ref={paneRef} className="settings-pane">
          {showReview ? (
            <NeedsReviewPanel key={accountId} onCountChange={setReviewCount} />
          ) : panel[section]}
          </div>
          </SettingsSectionProvider>
          <SettingsSaveBar />
        </div>
      </div>
    </div>
  );
}
