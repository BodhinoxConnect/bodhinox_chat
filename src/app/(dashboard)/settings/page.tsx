'use client';

import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { AreaScope, useAreaAccess } from '@/hooks/use-area';
import { useFeature } from '@/hooks/use-feature';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { NoAccess } from '@/components/auth/no-access';
import { atLeast, billingOnly } from '@/lib/auth/member-access';
import { areaOfPage, settingsArea } from '@/lib/auth/page-areas';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { CircleAlert } from 'lucide-react';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { SettingsBlock, SettingsGroup, SettingsLoading } from '@/components/settings/settings-row';
import { SettingsPanelHead } from '@/components/settings/settings-panel-head';
import { SettingsList, SettingsRail, type RailExtraItem } from '@/components/settings/settings-rail';
import { SettingsOverview } from '@/components/settings/settings-overview';
import { ProfileForm } from '@/components/settings/profile-form';
import { SecurityPanel } from '@/components/settings/security-panel';
import { QuickRepliesManager } from '@/components/settings/quick-replies-manager';
import { InboxAssignmentPanel, InboxHoursPanel } from '@/components/settings/inbox-settings';
import { ConversionEventsSettings } from '@/components/settings/conversion-events-settings';
import { MediaLibraryCard } from '@/components/settings/media-library-card';
import { NotificationPreferences } from '@/components/settings/notification-preferences';
import { TeamSection } from '@/components/settings/team-section';
import { RolesSection } from '@/components/settings/roles/roles-section';
import { useCustomRolesOn } from '@/components/settings/roles/use-custom-roles-on';
import { AuditLogTable } from '@/components/settings/audit-log/audit-log-table';
import { WorkspaceSection } from '@/components/settings/workspace-section';
import { ChannelsSection } from '@/components/settings/channels-section';
import { useSmsRights } from '@/components/settings/sms/sms-client';
import { SmsSection } from '@/components/settings/sms/sms-section';
import { IntegrationsSection } from '@/components/settings/integrations-section';
import { APP_PARAMS, appFromParams } from '@/components/settings/app-list';
import { PaymentsSection } from '@/components/settings/payments-section';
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
import { WorkspaceAttributesSettings } from '@/components/settings/workspace-attributes-settings';
import { StoreSettingsPanel } from '@/components/commerce/settings/store-settings-panel';
import { NeedsReviewPanel } from '@/components/settings/needs-review-panel';
import { authFetch } from '@/lib/auth/client';
import { HelpLink } from '@/components/help/help-link';
import { SettingsSearch } from '@/components/settings/settings-search';
import { SettingsSectionProvider } from '@/components/settings/settings-tile';
import { useSendGuard } from '@/hooks/use-send-guard';
import { readInboxSettings } from '@/components/settings/inbox/save-inbox-setting';
import { SETTINGS_INDEX, type SettingsIndexEntry } from '@/lib/settings/settings-index';
import {
  hiddenSections,
  messengerHidden,
  railSection,
  SHOP_SECTIONS,
  resolveSection,
  SECTION_META,
  smsHidden,
  SETTINGS_SECTIONS,
  visibleSection,
  webchatHidden,
  type SettingsSection,
} from '@/components/settings/settings-sections';

/** Admins' and owners' list of sends whose outcome is uncertain (`?tab=needs-review`). */
const REVIEW_SECTION = 'needs-review';
type ExtraSection = typeof REVIEW_SECTION;
/** Cards that moved from the old Inbox page to Chat assignment (their element ids). */
const ASSIGNMENT_ANCHORS = ['assignment', 'routing', 'visibility', 'automation-pause', 'handoff-reminder', 'read-receipts', 'deleted-messages',
  'after-resolve', 'spam-protection'];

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
  const { accountId, profileLoading, access, canEditSettings, canManageMembers } = useAuth();
  // v3.2-a: with a custom role each section follows its own area; without one these three are the two above.
  const { isOpen, roleFor } = useAreaAccess();
  const adminOf = { chats: useCan('manage-members', 'chats'), ai: useCan('edit-settings', 'ai'), billing: useCan('manage-members', 'billing') };
  // As in the card itself: members who cannot answer customers have no name for them.
  const hasCustomerName = useCan('send-messages', 'chats');
  const canReview = access ? adminOf.chats : canManageMembers;
  const mayAiSettings = useFeature('ai.settings');
  const canEditAi = access ? adminOf.ai && mayAiSettings : canEditSettings;
  const canBill = access ? adminOf.billing : canManageMembers;
  const canUseSms = Object.values(useSmsRights()).some(Boolean);
  // v3.2-b: Roles, for owners and full admins while the server offers custom roles. Its own address (and the
  // old Permissions one) waits for the answer, and says so when it cannot be read.
  const rawTab = searchParams.get('tab');
  const { on: customRolesOn, failed: rolesUnknown, retry: askRolesAgain } = useCustomRolesOn(canManageMembers);
  const rolesPending = (rawTab === 'roles' || rawTab === 'permissions') && customRolesOn === null && !rolesUnknown;
  const rolesFailed = rawTab === 'roles' && rolesUnknown;
  // The panes are keyed by workspace. Drawn before the workspace is known, a pane would mount a second time when it
  // arrives and drop what the person had already typed or clicked.
  const ready = (Boolean(accountId) || !profileLoading) && !rolesPending;
  const plan = usePlan();
  const unsavedSections = useUnsavedSections();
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
  const showReview = rawTab === REVIEW_SECTION && canReview;
  // The rail's count of sends to review: read once here, then kept current by the panel.
  const [reviewCount, setReviewCount] = useState<number | null>(null);
  useEffect(() => {
    if (!canReview) return;
    let live = true;
    void authFetch('/api/needs-review?count=1', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { total?: number } | null) => { if (live && typeof data?.total === 'number') setReviewCount(data.total); })
      .catch(() => {});
    return () => { live = false; };
  }, [canReview, accountId]);
  // A channel the workspace does not use hides its extra tabs (WhatsApp's
  // templates); its own page stays, with the switch that turns it back on.
  // Until the channel state loads nothing is hidden.
  const { data: channels, refresh: refreshChannels } = useWorkspaceChannels();
  // The audit log is for admins and owners only (the API refuses everyone else).
  const webchatState = channels?.webchat;
  const messengerState = channels?.messenger;
  const hidden = useMemo(() => {
    const set = new Set(hiddenSections(channels?.enabled ?? null));
    if (!canManageMembers) set.add('audit-log');
    if (!customRolesOn && !rolesFailed) set.add('roles');
    if (!canBill) {
      // Invoices and the billing profile are for owners and admins (the server checks billing access too).
      set.add('invoices');
      set.add('billing-details');
    }
    // AI behaviour and AI usage are for admins and owners; everyone may read AI setup and AI channels.
    if (!canEditAi) {
      set.add('ai');
      set.add('ai-usage');
    }
    // Website chat (WEBCHAT_ENABLED): shown only when the channel state carries it, so it stays
    // hidden while the switch is off and while the state is unknown (fail closed).
    if (webchatHidden({ webchat: webchatState })) set.add('webchat');
    if (messengerHidden({ messenger: messengerState })) set.add('messenger');
    if (smsHidden(canUseSms)) set.add('sms');
    return set as ReadonlySet<SettingsSection>;
  }, [channels?.enabled, webchatState, messengerState, canManageMembers, canBill, canEditAi, canUseSms, customRolesOn, rolesFailed]);
  // Settings opens on General; a custom role without the workspace settings starts on its own profile, the billing admin on
  // Plan & billing.
  const section = !rawTab && !isOpen('/settings?tab=workspace') ? (billingOnly(access) ? 'plan' : 'profile')
    : visibleSection(resolveSection(rawTab, customRolesOn === true), hidden);
  // v3.2-a: a section without access leaves the list and the search; its own address says why (below).
  const listHidden: ReadonlySet<SettingsSection> = access
    ? new Set([...hidden, ...SETTINGS_SECTIONS.filter((id) => !isOpen(`/settings?tab=${id}`))]) : hidden;
  const sendGuardOn = useSendGuard() !== null;
  // A04 and A03: which of the cards of the closing tools, the inbox rules, the holding reply and the team tools the server offers; unknown counts as none.
  const [inboxCards, setInboxCards] = useState<readonly string[]>([]);
  useEffect(() => {
    let live = true;
    readInboxSettings()
      .then((answer) => {
        if (live) setInboxCards([...(answer.close_tools_available ? ['close-reasons'] : []), ...(answer.inbox_rules_available ? ['inbox-rules', 'quiet-messages'] : []),
          ...(answer.team_tools_available ? ['route-to-owner', 'agent-name', 'customer-name'] : []), ...(answer.wait_reply_available ? ['wait-reply'] : [])]);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [accountId]);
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
    if (section !== 'inbox' || !ready) return;
    const anchor = window.location.hash.slice(1);
    if (!ASSIGNMENT_ANCHORS.includes(anchor)) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', 'assignment');
    router.replace(`/settings?${params.toString()}#${anchor}`, { scroll: false });
    window.setTimeout(() => document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 150);
  }, [section, searchParams, router, ready]);
  // Connecting or removing a number or account here changes a channel's
  // state; reload it when leaving a section so the nav and banners agree.
  useEffect(() => () => { void refreshChannels(); }, [section, refreshChannels]);
  const extraItems: RailExtraItem[] = [
    ...(canReview ? [{ id: REVIEW_SECTION, label: tReview('railLabel'), group: 'inbox' as const, icon: CircleAlert, tone: 'orange' as const,
      badge: reviewCount ? reviewCount : undefined }] : []),
  ];
  const extra: ExtraSection | null = showReview ? REVIEW_SECTION : null;
  const paneKey = extra ?? section;
  // The dot in the list goes on the entry that shows the section.
  const unsaved = useMemo(() => new Set([...unsavedSections].map((s) => (s in SECTION_META ? railSection(s as SettingsSection) : s))), [unsavedSections]);
  // Each pane opens at its top, like System Settings (a link to a card scrolls to it a moment later).
  // From lg the pane scrolls beside the list; on a phone the whole page scrolls.
  const openedApp = appFromParams(searchParams);
  const paneRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    paneRef.current?.scrollTo({ top: 0 });
    paneRef.current?.closest('main')?.scrollTo({ top: 0 });
  }, [paneKey, openedApp]);
  // A link to a card (#webhooks): the browser looked for it before the pane was there.
  useEffect(() => {
    if (ready) document.getElementById(window.location.hash.slice(1))?.scrollIntoView({ block: 'start' });
  }, [ready]);

  /** Leaving with unsaved changes drops them: ask first. */
  const mayLeave = async () => (unsavedSections.size === 0 && !shopDirty)
    || confirm({ title: tLeave('leaveConfirm'), confirmLabel: tLeave('leave'), destructive: true });
  /** Opens an app's page inside Integrations or Payment providers; Back returns to the list. */
  const openApp = (tab: 'integrations' | 'payments') => (app: string) => {
    window.history.pushState(null, '', `/settings?tab=${tab}&app=${app}`);
  };
  /** Opens a section. Resolves false when the person chose to stay (unsaved changes). `saved`: the page was just saved, so do not ask. */
  const go = async (next: SettingsSection | ExtraSection, saved = false): Promise<boolean> => {
    const current = extra ?? section;
    if (!saved && (next !== current || openedApp) && !(await mayLeave())) return false;
    // A section that lives on its own page (Templates) opens that page.
    const href = next === REVIEW_SECTION ? undefined : SECTION_META[next].href;
    if (href) { router.push(href); return true; }
    const params = new URLSearchParams(searchParams.toString());
    params.set('tab', next);
    // A store section picked in one Shop group does not carry over to another page.
    params.delete('section');
    for (const param of APP_PARAMS) params.delete(param);
    // Each section is a step, as in System Settings: the back arrow returns to the one before.
    // The page is drawn in the browser, so only the address changes; asking the server again kept people waiting.
    window.history[next !== current || openedApp || !rawTab ? 'pushState' : 'replaceState'](null, '', `/settings?${params.toString()}`);
    return true;
  };
  const select = (next: SettingsSection | ExtraSection) => { void go(next); };
  // Subscribing needs the billing details first: after saving them, go back to the plans.
  const backToPlans = useRef(false);

  // Search results: a settings entry opens its section (and
  // scrolls to its card); an AI page entry opens that page.
  const canOpen = (entry: SettingsIndexEntry) => {
    if (access) {
      // An entry of a section is judged by that section's area, one that opens a page by the page's.
      const area = entry.section ? settingsArea(entry.section) : areaOfPage(entry.href);
      if (roleFor(area) === null || !isOpen(entry.href) || (entry.requires && !atLeast(roleFor(area), 'admin'))) return false;
    } else {
      if (entry.requires === 'edit-settings' && !canEditSettings) return false;
      if (entry.requires === 'manage-members' && !canManageMembers) return false;
    }
    if (!entry.section || entry.section === REVIEW_SECTION) return true;
    // ie-a: no search result for a card that is not shown (its switch is off).
    if (entry.id === 'send-guard' && !sendGuardOn) return false;
    if (['close-reasons', 'inbox-rules', 'quiet-messages', 'route-to-owner', 'agent-name', 'customer-name', 'wait-reply'].includes(entry.id) && !inboxCards.includes(entry.id)) return false;
    if (entry.id === 'customer-name' && !hasCustomerName) return false;
    return !listHidden.has(entry.section);
  };
  const searchable = useMemo(
    () => SETTINGS_INDEX.filter(canOpen),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hidden, access, canEditSettings, canManageMembers, sendGuardOn, inboxCards, hasCustomerName],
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

  const withAi = (pane: ReactNode) => (planAllows(plan, 'ai_assistant') ? pane : <FeatureLocked feature="ai_assistant" />);
  const panel: Record<SettingsSection, ReactNode> = {
    overview: <SettingsOverview onSelect={select} hidden={listHidden} />,
    profile: <ProfileForm />,
    security: <SecurityPanel />,
    notifications: <NotificationPreferences key={accountId} />,
    privacy: <PrivacySection key={accountId} />,
    workspace: <WorkspaceSection key={accountId} />,
    whatsapp: <ChannelsSection active="whatsapp" />,
    instagram: <ChannelsSection active="instagram" />,
    webchat: <ChannelsSection active="webchat" />,
    messenger: <ChannelsSection active="messenger" />,
    sms: <SmsSection key={accountId} />,
    // Campaigns > Templates is the one templates screen (next.config.ts redirects ?tab=templates).
    templates: null,
    'quick-replies': <QuickRepliesManager />,
    // Fields & tags moved to Contacts; the effect above opens it there.
    fields: null,
    // Currency is a group of General.
    deals: <WorkspaceSection key={accountId} focus="currency" />,
    // Inbox › Working hours: hours, the away reply and the reply-time target.
    inbox: <InboxHoursPanel key={accountId} />,
    // Inbox › Chat assignment: assignment mode, routing, agent visibility and the automation pause.
    assignment: <InboxAssignmentPanel key={accountId} />,
    // Settings › Khaga AI: the set-once pages that used to be under More on the Khaga AI page.
    // Locked with the Khaga AI page itself when the plan has no AI (dashboard-shell.tsx).
    'ai-setup': withAi(<AiSetupSection key={accountId} canEdit={canEditAi} />),
    ai: withAi(<AiBehaviourSection key={accountId} onOpenSetup={() => select('ai-setup')} />),
    'ai-channels': withAi(<AiChannelsSection key={accountId} onOpenSetup={() => select('ai-setup')} />),
    'ai-usage': withAi(<AiUsageSection key={accountId} />),
    'conversion-events': <ConversionEventsSettings key={accountId} canEdit={canEditSettings} />,
    media: <div key={accountId}><SettingsPanelHead title={t('sections.media')} description={tMedia('settingsDescription')} /><MediaLibraryCard /></div>,
    // Not known yet counts as off here: the Permissions tab stays as it always was, and only leaves once custom roles are on.
    members: <TeamSection key={accountId} customRolesOn={customRolesOn === true} />,
    roles: rolesFailed ? (
      <section>
        <SettingsPanelHead title={t('sections.roles')} />
        <SettingsGroup><SettingsBlock><InlineError message={t('customRoles.loadFailed')} onRetry={askRolesAgain} /></SettingsBlock></SettingsGroup>
      </section>
    ) : <RolesSection key={accountId} />,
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
    integrations: <IntegrationsSection onOpenSection={select} onOpenApp={openApp('integrations')} />,
    // Connections › Payment providers: Razorpay and the other payment links providers.
    payments: <PaymentsSection key={accountId} onOpenApp={openApp('payments')} />,
    connections: <IntegrationsSection focus="connections" onOpenSection={select} onOpenApp={openApp('integrations')} />,
    'audit-log': planAllows(plan, 'audit_log') ? <AuditLogTable key={accountId} canView={canManageMembers} /> : <FeatureLocked feature="audit_log" />,
    // The Meta ad account is one of the Integrations; ?tab=ads opens its page.
    ads: <IntegrationsSection focus="ads" onOpenSection={select} onOpenApp={openApp('integrations')} />,
    // Billing, like ManyChat's: Plan & usage (Your plan, usage, what's included), Invoices, Billing details.
    plan: (
      <div data-support-area="settings.plan" className="space-y-8" key={accountId}>
        <div>
          <SettingsPanelHead title={t('sections.plan')} action={<HelpLink section="billing" />} />
          <BillingSection view="plan" onOpenDetails={() => { backToPlans.current = true; select('billing-details'); }} />
        </div>
        {!listHidden.has('invoices') && (
          <SettingsGroup>
            <GroupedListRow title={t('sections.invoices')} chevron onClick={() => select('invoices')} />
            <GroupedListRow title={t('sections.billing-details')} chevron onClick={() => select('billing-details')} />
          </SettingsGroup>
        )}
        <PlanPanel />
        <AreaScope area="reports"><RateCardEditor /></AreaScope>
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
          // The form still counts as changed until its next render.
          void go('plan', true);
        }} />
      </div>
    ),
    ...shopPanels(),
  };

  function shopPanels(): Record<keyof typeof SHOP_SECTIONS, ReactNode> {
    const panel = (id: keyof typeof SHOP_SECTIONS) => (
      <div key={`${accountId}-${id}`} data-support-area="settings.shop">
        <SettingsPanelHead title={t(`sections.${id}`)} dirty={shopDirty} />
        <StoreSettingsPanel embedded={{ group: SHOP_SECTIONS[id], onDirtyChange: setShopDirty, onOpenGeneral: () => select('shop-store') }} />
      </div>
    );
    return { 'shop-store': panel('shop-store'), 'shop-selling': panel('shop-selling'), 'shop-customers': panel('shop-customers'), 'shop-other': panel('shop-other') };
  }

  const listProps = {
    active: extra ?? railSection(section), onSelect: select, extraItems, onSelectExtra: () => select(REVIEW_SECTION), hidden: listHidden, unsaved,
  };

  return (
    // Phones, like the iPhone's Settings: first the list, then the chosen pane on its own (mobile.css).
    // From lg the side list runs flush to the edge and the pane scrolls beside it (globals.css, .settings-page).
    <div data-settings-view={rawTab ? 'pane' : 'list'} className="settings-page min-w-0 lg:flex">
      <h1 className="sr-only">{t('pageTitle')}</h1>
      <SettingsRail {...listProps} search={<SettingsSearch entries={searchable} onOpen={openEntry} />} />
      <div data-title={t('pageTitle')} className="settings-sidebar min-w-0 lg:hidden">
        <div className="space-y-5">
          <SettingsSearch entries={searchable} onOpen={openEntry} />
          <SettingsList {...listProps} />
        </div>
      </div>
      <div ref={paneRef} data-wide="" className="settings-mac slim-scroll min-w-0 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:px-8">
        <div className="mx-auto w-full max-w-[760px] pb-16">
          <SettingsSectionProvider section={paneKey}>
          {/* Keyed by section so each new pane fades up into place. */}
          <div key={paneKey} className="settings-pane">
          {!ready ? <SettingsLoading rows={4} /> : (
            <AreaScope area={settingsArea(paneKey)} href={`/settings?tab=${paneKey}`} fallback={<NoAccess heading="h2" />}>
              {showReview ? <NeedsReviewPanel key={accountId} onCountChange={setReviewCount} /> : panel[section]}
            </AreaScope>
          )}
          </div>
          </SettingsSectionProvider>
          <SettingsSaveBar />
        </div>
      </div>
    </div>
  );
}
