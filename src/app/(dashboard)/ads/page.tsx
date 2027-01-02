'use client';

// The Ads page. It asks GET /api/meta-ads/status first. Until ads can report
// (Meta ads off or not configured on this deployment, or Meta not connected)
// the page is Setup (ads-setup-page.tsx): each step with what does it beside it,
// plus the count of conversations started from ads (needs no Meta approval). Once ads report, its views are a list on the left
// from lg (ads-rail.tsx) and a tab row below that: Ads (Khaga's question, each ad's numbers and the ads created
// here), Ads agent (Khaga writes ads, shown as cards to edit and run; admins who can add ads), Campaigns (the campaign tree), Results, Leads (from forms, from chats), Forms (the instant forms),
// Audiences, Rules, Conversions (sent to Meta, and which ones; admins) and Setup. They lead to each other: an ad's
// details open its leads and its line in Campaigns, a form opens its leads, and a form or a ready audience starts
// an ad. On the other views admins see the checklist until every step is done, and on Ads the conversions Meta did
// not confirm while there are any. The ad account and date range show on the views that read them. The last
// view, date range and ad account are kept in this browser; /ads?tab=leads (the new lead alert) opens that
// view. The page has one blue button, for the view it is on (Add ad, Add audience, Add rule, Add form);
// from lg it sits in the app's top bar with the more menu, and Ads itself has no large title there, because
// the bar already says Ads. Admins create ads from "Add ad" once ad management is on and the grant has the
// permissions. Facebook's code loads only when an admin presses Connect in Setup.

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams } from 'next/navigation';
import { ExternalLink, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { MoreMenu, PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { AdsSetupChecklist, setupSteps } from '@/components/ads/ads-setup-checklist';
import { ADS_TABS, AdsRail, type AdsTab } from '@/components/ads/ads-rail';
import { AdsSetupPage, ConversionsSetup } from '@/components/ads/ads-setup-page';
import { AdAskHero } from '@/components/ads/ad-ask';
import { AdWriter, type AdAsk, type AdStart, type AdWriterHandle } from '@/components/ads/ad-writer';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { PillTabs } from '@/components/broadcasts/campaign-ui';
import { AdsReferralCount } from '@/components/ads/ads-referral-count';
import { AdsOverview, AdsPerformance } from '@/components/ads/ads-overview';
import { AdsTable } from '@/components/ads/ads-table';
import { AdsToolbar } from '@/components/ads/ads-toolbar';
import { ExpiredLogins, pageNameOf, troubledLogins, usableAccounts } from '@/components/ads/expired-logins';
import { AdDrafts } from '@/components/ads/ad-drafts';
import { AudiencesPanel } from '@/components/ads/audiences-panel';
import { RulesPanel } from '@/components/ads/rules-panel';
import { CampaignsPanel } from '@/components/ads/campaigns-panel';
import { CreateAdDialog, type AdSeed } from '@/components/ads/create-ad-dialog';
import { LeadsByAd } from '@/components/ads/leads-by-ad';
import { LeadsSwitch, LeadsTable } from '@/components/ads/leads-table';
import { LeadFormsPanel } from '@/components/ads/lead-forms-panel';
import type { LeadsAd } from '@/components/ads/chat-leads-list';
import { ConversionsPanel, ConversionsReview } from '@/components/ads/conversions-panel';
import { customRange, presetRange, type AdsRange } from '@/components/ads/ads-shared';
import { useHeaderActions } from '@/components/layout/header-slot';
import type { MetaAdsLogin } from '@/components/settings/use-meta-connection';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { useAuth } from '@/hooks/use-auth';
import { useFeature } from '@/hooks/use-feature';
import { authFetch } from '@/lib/auth/client';
import { hasMinRole } from '@/lib/auth/roles';
import { cn } from '@/lib/utils';
import type { LinkedAdAccount } from '@/lib/meta-ads/accounts';
import type { MetaAdConnectionDto } from '@/lib/meta-ads/connection';

type Status =
  | { enabled: false; reason: 'flag_off' | 'not_configured' }
  | { enabled: true; connection: MetaAdConnectionDto | null; connections?: MetaAdsLogin[]; manageEnabled?: boolean; leadFollowup?: true; leadDeals?: true; leadSheet?: true };

// Phones and tablets: four tabs in the row, the rest under More (at most four tabs a page).
const MAIN_TABS: readonly AdsTab[] = ['ads', 'campaigns', 'results', 'leads'];
const PREFS_KEY = 'bodhinox.ads.prefs';

interface Prefs { tab?: AdsTab; range?: AdsRange; account?: string | null }

/** A saved or linked tab as today's view. */
function savedTab(tab: unknown): AdsTab | undefined {
  if (ADS_TABS.includes(tab as AdsTab)) return tab as AdsTab;
  if (tab === 'overview') return 'results';
  if (tab === 'automation') return 'rules';
  return undefined;
}

/** The saved choices, checked field by field (storage can hold anything). */
function readPrefs(): Prefs {
  try {
    const raw = JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? '{}') as Record<string, unknown>;
    const prefs: Prefs = {};
    const tab = savedTab(raw.tab);
    if (tab) prefs.tab = tab;
    const range = raw.range as Partial<AdsRange> | undefined;
    if (range && (range.preset === 'last_7d' || range.preset === 'last_30d' || range.preset === 'last_90d')) prefs.range = presetRange(range.preset);
    else if (range?.preset === 'custom' && typeof range.from === 'string' && typeof range.to === 'string') prefs.range = customRange(range.from, range.to);
    if (typeof raw.account === 'string' || raw.account === null) prefs.account = raw.account as string | null;
    return prefs;
  } catch {
    return {};
  }
}

function writePrefs(next: Prefs) {
  try { window.localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch { /* storage blocked: choices last for this view only */ }
}

interface CreateState { manageEnabled: boolean; multiLogin?: true; totalBudget?: true; salesGoal?: true; writtenAds?: true; createMissingScopes: string[]; pageName: string | null }

/** "919876543210" as "+91 98765 43210"; a number Meta already spaced stays as it is. */
const readablePhone = (phone: string) => (/^\d+$/.test(phone) ? `+${phone}`.replace(/^\+91(\d{5})(\d{5})$/, '+91 $1 $2') : phone);

const adsManagerUrl = (account: string) =>
  `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${encodeURIComponent(account)}`;

// useSearchParams (the ?tab= link) needs a Suspense boundary for the production build.
export default function AdsPage() {
  return (
    <Suspense fallback={<PageLoading />}>
      <AdsPageContent />
    </Suspense>
  );
}

function AdsPageContent() {
  const t = useTranslations('Ads');
  // Desktop: the page's buttons sit in the app's top bar (see header-slot.tsx).
  const headerActions = useHeaderActions();
  const { accountRole } = useAuth();
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);
  const [accounts, setAccounts] = useState<LinkedAdAccount[]>([]);
  // Until they are read, "no ad account" is not known to be true.
  const [accountsReady, setAccountsReady] = useState(false);
  const [prefs] = useState<Prefs>(() => (typeof window === 'undefined' ? {} : readPrefs()));
  const [adAccountId, setAdAccountId] = useState<string | null>(prefs.account ?? null);
  const [range, setRange] = useState<AdsRange>(() => prefs.range ?? presetRange('last_30d'));
  const [tab, setTab] = useState<AdsTab>(prefs.tab ?? 'ads');
  const [create, setCreate] = useState<CreateState | null>(null);
  // That request failed: the page says so. A new number asks again.
  const [createFailed, setCreateFailed] = useState(false);
  const [createTry, setCreateTry] = useState(0);
  const [creating, setCreating] = useState(false);
  const [adStart, setAdStart] = useState<AdStart | null>(null);
  /** A new window for each new ad: what the last one said must not go out twice. A half-made ad closed by hand is kept. */
  const [adWindow, setAdWindow] = useState(0);
  const freshAd = useRef(false);
  // The audience or form an ad was started from, for as long as its window is open.
  const [adSeed, setAdSeed] = useState<AdSeed | null>(null);
  // The add window of the open tab: Audiences, Rules or Forms.
  const [adding, setAdding] = useState(false);
  const [draftsKey, setDraftsKey] = useState(0);
  // The Ads view lists every ad of the ad accounts, or the ones made here.
  const [adsFrom, setAdsFrom] = useState<'all' | 'made'>('all');
  /** Ads made here that wait for an admin's answer. */
  const [draftsToCheck, setDraftsToCheck] = useState(0);
  const [conversionsView, setConversionsView] = useState<'log' | 'setup'>('log');
  const writer = useRef<AdWriterHandle>(null);
  // The part that scrolls: another view starts at its top.
  const paneRef = useRef<HTMLDivElement>(null);
  // What Leads and Campaigns were opened for: a form, an ad, or one line of the campaign tree.
  const [leadsOf, setLeadsOf] = useState<{ formId?: string; ad?: LeadsAd }>({});
  const [campaignFocus, setCampaignFocus] = useState<string | null>(null);
  const [leadsFrom, setLeadsFrom] = useState<'forms' | 'chats'>('forms');
  const { numbers, loading: numbersLoading } = useWhatsAppNumbers();

  // A link to a tab wins over the saved one. It is taken out of the address, so the same alert works again later.
  const linkedTab = useSearchParams().get('tab');
  useEffect(() => {
    if (!linkedTab) return;
    const linked = savedTab(linkedTab);
    if (linked) {
      setAdding(false);
      setLeadsOf({});
      setCampaignFocus(null);
      setLeadsFrom('forms');
      setTab(linked);
    }
    window.history.replaceState(null, '', '/ads');
  }, [linkedTab]);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch('/api/meta-ads/status', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setStatus((await res.json()) as Status);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const isAdmin = !!accountRole && hasMinRole(accountRole, 'admin');
  const canExportLeads = useFeature('contacts.export');
  const isAgent = !!accountRole && hasMinRole(accountRole, 'agent');
  // With several logins: one that works, while there is one.
  const connection = status?.enabled ? status.connection : null;
  const logins = status?.enabled ? status.connections : undefined;
  const leadFollowup = !!status?.enabled && !!status.leadFollowup;
  const leadDeals = !!status?.enabled && !!status.leadDeals;
  const leadSheet = !!status?.enabled && !!status.leadSheet;
  const active = connection?.status === 'active';
  const reporting = status?.enabled && (active || connection?.status === 'token_invalid');

  // The linked ad accounts (for the switcher) and whether ads can be created here.
  useEffect(() => {
    if (!reporting) return;
    let live = true;
    setCreateFailed(false);
    authFetch('/api/meta-ads/accounts', { cache: 'no-store' })
      .then(async (res) => { if (!res.ok) throw new Error(); return ((await res.json()) as { accounts: LinkedAdAccount[] }).accounts; })
      .then((list) => { if (live) { setAccounts(list); setAccountsReady(true); } })
      .catch(() => { if (live) setCreateFailed(true); });
    authFetch('/api/meta-ads/manage', { cache: 'no-store' })
      .then(async (res) => { if (!res.ok) throw new Error(); return (await res.json()) as CreateState; })
      .then((view) => { if (live) setCreate({ manageEnabled: view.manageEnabled, multiLogin: view.multiLogin, totalBudget: view.totalBudget, salesGoal: view.salesGoal, writtenAds: view.writtenAds, createMissingScopes: view.createMissingScopes ?? [], pageName: view.pageName ?? null }); })
      .catch(() => { if (live) setCreateFailed(true); });
    return () => { live = false; };
  }, [reporting, createTry]);

  // Audiences need less than ads: a login may be able to make only the former.
  const forAudiences = useMemo(() => usableAccounts(accounts, logins), [accounts, logins]);
  const usable = useMemo(() => usableAccounts(accounts, logins, 'create'), [accounts, logins]);
  const canCreate = isAdmin && active && !!create?.manageEnabled && create.createMissingScopes.length === 0 && usable.length > 0;
  // A saved agent view this member does not have: the Ads view.
  const lostAgent = tab === 'agent' && accountsReady && create !== null && !canCreate;
  useEffect(() => { if (lostAgent) setTab('ads'); }, [lostAgent]);

  // Keep the choices; drop a saved ad account that is no longer linked.
  useEffect(() => {
    writePrefs({ tab, range, account: adAccountId });
  }, [tab, range, adAccountId]);
  useEffect(() => {
    if (adAccountId && accounts.length > 0 && !accounts.some((a) => a.adAccountId === adAccountId)) setAdAccountId(null);
  }, [accounts, adAccountId]);

  const primary = accounts.find((a) => a.isPrimary)?.adAccountId ?? connection?.adAccountId ?? null;
  const managerAccount = adAccountId ?? primary;
  // The agent writes for the ad account on show, or for one an ad can be made in.
  const writesFor = usable.find((a) => a.adAccountId === managerAccount) ?? usable[0];
  // An ad begun from something keeps that one's ad account, also when its login expired: the form then says so.
  const seedAccount = adStart ? adStart.adAccountId : adSeed && 'adAccountId' in adSeed ? adSeed.adAccountId : null;
  // The same list until one of these changes: the form starts afresh with a new one.
  const adAccounts = useMemo(() => accounts.filter((a) => usable.includes(a) || a.adAccountId === seedAccount), [accounts, usable, seedAccount]);
  const steps = setupSteps({
    enabled: !!status?.enabled,
    whatsappNumbers: numbers.filter((n) => !n.removed).length,
    connected: active,
    adAccounts: accounts.length,
    pageId: connection?.pageId ?? null,
    manageEnabled: create?.manageEnabled ?? (status?.enabled ? !!status.manageEnabled : false),
    missingScopes: create?.createMissingScopes ?? [],
  });
  const addAd = () => {
    if (freshAd.current) setAdWindow((n) => n + 1);
    freshAd.current = false;
    setCreating(true);
  };
  const startAd = (seed: AdSeed) => {
    if ('earlierId' in seed) freshAd.current = true;
    setAdSeed(seed);
    addAd();
  };
  // Nothing to report on yet: the checklist is the page.
  const settingUp = !!status && (!status.enabled || (!active && connection?.status !== 'token_invalid'));
  // Setup is the whole page until ads can report; after that its short form is above the other views for admins.
  const setupPage = (
    <AdsSetupPage
      steps={steps}
      canFix={isAdmin}
      disabledReason={status && !status.enabled ? status.reason : undefined}
      numbers={numbers.filter((n) => !n.removed).map((n) => (n.display_phone_number ? readablePhone(n.display_phone_number) : n.display_name ?? n.phone_number_id))}
      // Once connected the page becomes the Ads views: it stays on Setup.
      onChanged={() => { if (settingUp) setTab('setup'); void load(); setCreateTry((n) => n + 1); }}
      onCreateAd={canCreate ? addAd : undefined}
      footer={settingUp ? <AdsReferralCount /> : undefined}
    />
  );
  const checklist = !settingUp && isAdmin && active && create !== null && accountsReady && !numbersLoading && tab !== 'setup'
      ? <AdsSetupChecklist steps={steps} canFix />
      : null;
  const openTab = (next: AdsTab) => {
    setAdding(false);
    setLeadsOf({});
    setCampaignFocus(null);
    setTab(next);
    paneRef.current?.scrollTo(0, 0);
  };
  const openLeads = (from: 'forms' | 'chats', of: { formId?: string; ad?: LeadsAd }) => { openTab('leads'); setLeadsFrom(from); setLeadsOf(of); };
  const askWriter = (ask: AdAsk) => { openTab('agent'); writer.current?.ask(ask); };
  // The conversions log is for admins, the agent for those who can add ads.
  const tabs = ADS_TABS.filter((key) => (key !== 'conversions' || isAdmin) && (key !== 'agent' || canCreate));
  const tabLabel = (key: AdsTab) => ({ value: key, label: t(`tabs.${key}`) });

  // The blue button of the page is the one thing to add on the open tab.
  const canManage = isAdmin && active;
  const canBuild = canManage && !!create?.manageEnabled;
  const add = !reporting ? null
    : tab === 'audiences' && canBuild && forAudiences.length > 0 ? { label: t('audiences.new'), testId: 'new-audience' }
    : tab === 'rules' && canManage ? { label: t('rules.new'), testId: 'new-rule' }
    : tab === 'forms' && canBuild ? { label: t('forms.new'), testId: 'ads-new-form' }
    : null;
  // For which account and dates, only where the view reads them.
  const toolbar = <AdsToolbar accounts={accounts} adAccountId={adAccountId} onAccount={setAdAccountId} range={range} onRange={setRange} dates={tab !== 'campaigns'} />;
  const openManager = managerAccount
    ? () => { window.open(adsManagerUrl(managerAccount), '_blank', 'noopener,noreferrer'); }
    : null;
  // On the agent's view the ads' own Run ad is the blue button; Setup has Add ad in its last step.
  const primaryAction = (tab === 'agent' || tab === 'setup') && reporting ? null : add ? (
    <Button type="button" onClick={() => setAdding(true)} data-testid={add.testId}>
      <Plus className="size-4" /> {add.label}
    </Button>
  ) : canCreate ? (
    <Button type="button" onClick={addAd} data-testid="create-ad">
      <Plus className="size-4" /> {t('createAd')}
    </Button>
  // Not before it is known whether ads can be added here: the button would change in front of the user.
  ) : active && managerAccount && ((create && accountsReady) || createFailed) ? (
    <Button
      render={<a href={adsManagerUrl(managerAccount)} target="_blank" rel="noopener noreferrer" />}
      nativeButton={false}
    >
      {t('createInAdsManager')} <ExternalLink className="size-3.5" />
    </Button>
  ) : null;
  const moreActions = active && openManager && (canCreate || add) ? [
    ...(add && canCreate ? [{ label: t('createAd'), icon: Plus, onSelect: addAd }] : []),
    { label: t('openAdsManager'), icon: ExternalLink, onSelect: openManager },
  ] : null;
  const actions = primaryAction && <>{moreActions && <MoreMenu actions={moreActions} />}{primaryAction}</>;

  return (
    <div data-support-area="ads" className="studio-fill flex min-h-0 min-w-0 flex-1">
      {reporting && <AdsRail value={tab} tabs={tabs} onChange={openTab} />}
      <div ref={paneRef} className="slim-scroll min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[1440px] flex-col gap-6 p-4 sm:p-6 xl:px-9 xl:py-8">
      <div className={cn('flex items-center gap-3', reporting && tab === 'ads' && 'lg:contents')}>
      <PageHeader
        // On Ads the top bar already names the page: from lg the title is only read out.
        className={cn('mb-0! min-w-0 flex-1', reporting && tab === 'ads' && 'lg:sr-only')}
        title={reporting ? t(`tabs.${tab}`) : t('title')}
        primaryAction={actions && <span className={cn('contents', headerActions && 'lg:hidden')}>{actions}</span>}
      />
      {reporting && (tab === 'results' || tab === 'campaigns') && <div className="hidden lg:block">{toolbar}</div>}
      </div>
      {actions && headerActions && createPortal(actions, headerActions)}
      {checklist}
      {settingUp && !numbersLoading && setupPage}

      {(!status || (settingUp && numbersLoading)) && !failed && <PageLoading />}
      {failed && <InlineError message={t('loadFailed')} onRetry={() => void load()} />}
      {reporting && (
        <>
          {tab !== 'setup' && logins && troubledLogins(logins, canBuild).length > 0 && (
            <ExpiredLogins logins={logins} isAdmin={isAdmin} canMake={canBuild} onSetup={() => openTab('setup')} onChanged={() => { void load(); setCreateTry((n) => n + 1); }} />
          )}
          {!logins && connection?.status === 'token_invalid' && tab !== 'setup' && (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-sm">
              <span className="text-amber-800 dark:text-amber-200">{t('tokenInvalid')}</span>
              {isAdmin && <Button type="button" variant="link" size="sm" onClick={() => openTab('setup')}>{t('tabs.setup')}</Button>}
            </div>
          )}
          {/* Never hidden: only an admin can say what happened to these. */}
          {isAdmin && tab === 'ads' && <ConversionsReview folded />}
          {/* Without these two answers there is no Add button; Setup shows the same in its place. */}
          {isAdmin && createFailed && tab !== 'setup' && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
              {t('loadFailed')}
              <Button type="button" variant="outline" size="sm" onClick={() => setCreateTry((n) => n + 1)}>{t('retry')}</Button>
            </div>
          )}
          <div className="flex flex-col gap-6">
            <PillTabs<AdsTab>
              aria-label={t('tabsLabel')}
              className="lg:hidden"
              value={tab}
              onValueChange={openTab}
              options={MAIN_TABS.map(tabLabel)}
              more={tabs.filter((key) => !MAIN_TABS.includes(key)).map(tabLabel)}
            />
            {tab === 'ads' && canCreate && <AdAskHero onAsk={askWriter} />}
            {(tab === 'ads' || tab === 'results' || tab === 'campaigns') && (
              <div className={cn('flex flex-wrap items-center justify-end gap-3 empty:hidden max-sm:justify-start', tab !== 'ads' && 'lg:hidden')}>
                {tab === 'ads' && (
                  <SegmentedControl<'all' | 'made'> aria-label={t('adsFrom.label')} className="me-auto" value={adsFrom} onValueChange={setAdsFrom}
                    options={[{ value: 'all', label: t('adsFrom.all') }, { value: 'made', label: t('adsFrom.made'), count: draftsToCheck || undefined }]} />
                )}
                {/* The ads made here are listed for every account and date. */}
                {!(tab === 'ads' && adsFrom === 'made') && toolbar}
              </div>
            )}
            {tab === 'leads' && <LeadsSwitch value={leadsFrom} onChange={(from) => { setLeadsOf({}); setLeadsFrom(from); }} />}
            {/* Kept while another view is open, so ads Khaga already wrote are still there on return. */}
            {canCreate && (
              <div hidden={tab !== 'agent'}>
                <AdWriter ref={writer} shown={tab === 'agent'} adAccountId={writesFor.adAccountId}
                  accountName={accounts.length > 1 ? writesFor.name : null}
                  currency={writesFor.currency} pageName={pageNameOf(writesFor, logins, create?.pageName ?? null)} canKeep={!!create?.writtenAds}
                  onRun={(start) => { freshAd.current = true; setAdStart(start); addAd(); }} />
              </div>
            )}
            {tab === 'ads' && (
              <div className="space-y-8">
                {adsFrom === 'all' && <AdsPerformance range={range} adAccountId={adAccountId} />}
                {adsFrom === 'all' && <AdsTable canManage={canManage} canSegment={isAgent} range={range} adAccountId={adAccountId}
                  onSeeLeads={(row, from) => openLeads(from, { ad: { id: row.id, name: row.name } })}
                  onOpenCampaigns={(row) => { openTab('campaigns'); setCampaignFocus(row.id); }} />}
                <div hidden={adsFrom !== 'made'}><AdDrafts canManage={canManage} refreshKey={draftsKey} onToCheck={setDraftsToCheck}
                  onTryAgain={canCreate ? (d) => startAd({ earlierId: d.id, adAccountId: d.adAccountId }) : undefined} /></div>
              </div>
            )}
            {/* Leads per ad: "View leads" filters the list below to that ad. */}
            {tab === 'leads' && leadsFrom === 'forms' && leadFollowup && <LeadsByAd canManage={isAdmin && canExportLeads} onViewLeads={(adId) => setLeadsOf({ ad: { id: adId, name: null } })} />}
            {tab === 'leads' && (
              // A fresh list for each form or ad it is opened for.
              <LeadsTable key={`${leadsOf.formId ?? ''}:${leadsOf.ad?.id ?? ''}`} canManage={isAdmin} leadDeals={leadDeals} source={leadsFrom}
                initialFormId={leadsOf.formId} initialAd={leadsOf.ad} onClearAd={() => setLeadsOf({})} />
            )}
            {tab === 'conversions' && (
              <div data-support-area="ads.conversions" className="space-y-4">
                {canManage && (
                  <SegmentedControl<'log' | 'setup'> aria-label={t('tabs.conversions')} value={conversionsView} onValueChange={setConversionsView}
                    options={[{ value: 'log', label: t('conversionsView.log') }, { value: 'setup', label: t('conversionsView.setup') }]} />
                )}
                {canManage && conversionsView === 'setup' ? <ConversionsSetup onChanged={() => void load()} /> : (
                  <>
                    <p className="max-w-prose text-sm text-muted-foreground">{t('conversionsBlurb')}</p>
                    <ConversionsPanel canResolve={isAdmin} />
                  </>
                )}
              </div>
            )}
            {tab === 'setup' && (createFailed ? <InlineError message={t('loadFailed')} onRetry={() => setCreateTry((n) => n + 1)} /> : create === null || !accountsReady || numbersLoading ? <PageLoading /> : setupPage)}
            {tab === 'audiences' && <AudiencesPanel canManage={canBuild} accounts={accounts} addTo={forAudiences} adding={adding} onAddingChange={setAdding}
              onCreateAd={canCreate ? (audience) => startAd({ audienceId: audience.id, adAccountId: audience.adAccountId }) : undefined} />}
            {tab === 'results' && <AdsOverview range={range} adAccountId={adAccountId} onlyAccount={accounts.length > 1 && !adAccountId ? accounts.find((a) => a.adAccountId === primary)?.name ?? primary : null} />}
            {tab === 'campaigns' && <CampaignsPanel key={adAccountId ?? 'all'} canManage={canManage} adAccountId={adAccountId} focusId={campaignFocus} />}
            {tab === 'rules' && <RulesPanel canManage={canManage} canPause={!!create?.manageEnabled} adding={adding} onAddingChange={setAdding} />}
            {tab === 'forms' && (
              <LeadFormsPanel
                canCreate={canBuild}
                followupEnabled={leadFollowup}
                sheetEnabled={leadSheet}
                canManage={isAdmin}
                pageName={create?.pageName}
                multiLogin={!!create?.multiLogin}
                adding={adding}
                onAddingChange={setAdding}
                onViewLeads={(formId) => openLeads('forms', { formId })}
                onCreateAd={canCreate ? (formId) => startAd({ formId }) : undefined}
              />
            )}
          </div>
        </>
      )}
      </div>
      </div>
      {canCreate && (
        <CreateAdDialog
          key={adWindow}
          open={creating}
          onOpenChange={(open) => { setCreating(open); if (!open) { setAdSeed(null); setAdStart(null); if (adStart) freshAd.current = true; } }}
          accounts={adAccounts}
          adAccountId={seedAccount ?? (usable.some((a) => a.adAccountId === adAccountId) ? adAccountId : null)}
          seed={adSeed}
          pageName={create?.pageName ?? null}
          canTotal={!!create?.totalBudget}
          canSales={!!create?.salesGoal}
          start={adStart}
          onCreated={() => { freshAd.current = true; setDraftsKey((k) => k + 1); setAdsFrom('made'); openTab('ads'); }}
        />
      )}
    </div>
  );
}
