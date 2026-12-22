'use client';

// The Ads page. It asks GET /api/meta-ads/status first. Until ads can report
// (Meta ads off or not configured on this deployment, or Meta not connected)
// the page is the setup checklist: each step with its status and, for admins,
// a button to where it is done, plus the count of conversations started from
// ads (needs no Meta approval). Once ads report, its views are a list on the left
// from lg (ads-rail.tsx) and a tab row below that: Ads (Khaga's ad writer, each ad's
// numbers and the ads created here), Results, Leads, Forms (instant forms, each
// opening its leads), Audiences, Conversions (sent to Meta), Setup (the checklist),
// and under More: Campaigns (the campaign tree) and Rules. Until every step is done
// admins also see the checklist above the other views. The ad account and date range
// show on the views that read them. The last view, date range and ad account are
// kept in this browser; /ads?tab=leads (the new lead alert) opens that tab. The page has one blue button, for the tab it is on
// (Add ad, Add audience, Add rule, Add form); from lg it sits in the app's top bar with the more menu, and Ads
// itself has no large title there, because the bar already says Ads. Admins create ads from "Add ad" once
// ad management is on and the grant has the permissions. No Facebook code
// loads on this page.

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { ExternalLink, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { MoreMenu, PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { AdsSetupChecklist, setupSteps } from '@/components/ads/ads-setup-checklist';
import { AdsRail } from '@/components/ads/ads-rail';
import { AdWriter, type AdStart } from '@/components/ads/ad-writer';
import { PillTabs } from '@/components/broadcasts/campaign-ui';
import { AdsReferralCount } from '@/components/ads/ads-referral-count';
import { AdsOverview, AdsPerformance } from '@/components/ads/ads-overview';
import { AdsTable } from '@/components/ads/ads-table';
import { AdsToolbar } from '@/components/ads/ads-toolbar';
import { AdDrafts } from '@/components/ads/ad-drafts';
import { AudiencesPanel } from '@/components/ads/audiences-panel';
import { RulesPanel } from '@/components/ads/rules-panel';
import { CampaignsPanel } from '@/components/ads/campaigns-panel';
import { CreateAdDialog } from '@/components/ads/create-ad-dialog';
import { LeadsTable } from '@/components/ads/leads-table';
import { LeadFormsPanel } from '@/components/ads/lead-forms-panel';
import { ConversionsPanel } from '@/components/ads/conversions-panel';
import { customRange, presetRange, type AdsRange } from '@/components/ads/ads-shared';
import { useHeaderActions } from '@/components/layout/header-slot';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { hasMinRole } from '@/lib/auth/roles';
import { cn } from '@/lib/utils';
import type { LinkedAdAccount } from '@/lib/meta-ads/accounts';
import type { MetaAdConnectionDto } from '@/lib/meta-ads/connection';

type Status =
  | { enabled: false; reason: 'flag_off' | 'not_configured' }
  | { enabled: true; connection: MetaAdConnectionDto | null; manageEnabled?: boolean };

// Phones and tablets: four tabs in the row, the rest under More (at most four tabs a page).
const MAIN_TABS = ['ads', 'leads', 'audiences', 'results'] as const;
const MORE_TABS = ['forms', 'conversions', 'setup', 'campaigns', 'rules'] as const;
const TABS = [...MAIN_TABS, ...MORE_TABS] as const;
type Tab = (typeof TABS)[number];
const PREFS_KEY = 'bodhinox.ads.prefs';

interface Prefs { tab?: Tab; range?: AdsRange; account?: string | null }

/** A tab saved before the four-tab row, as today's tab. */
function savedTab(tab: unknown, view: unknown): Tab | undefined {
  if (TABS.includes(tab as Tab)) return tab as Tab;
  if (tab === 'overview') return 'results';
  if (tab === 'automation') return 'rules';
  // The old Campaigns tab had a Performance / Manage switch inside it.
  if (tab === 'campaigns') return view === 'manage' ? 'campaigns' : 'ads';
  return undefined;
}

/** The saved choices, checked field by field (storage can hold anything). */
function readPrefs(): Prefs {
  try {
    const raw = JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? '{}') as Record<string, unknown>;
    const prefs: Prefs = {};
    const tab = savedTab(raw.tab, raw.view);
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

interface CreateState { manageEnabled: boolean; createMissingScopes: string[]; pageName: string | null }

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
  // The page is named after its own tab (Ads), not the section (Campaigns).
  const tSection = useTranslations('Sidebar');
  const { accountRole } = useAuth();
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);
  const [accounts, setAccounts] = useState<LinkedAdAccount[]>([]);
  // Until they are read, "no ad account" is not known to be true.
  const [accountsReady, setAccountsReady] = useState(false);
  const [prefs] = useState<Prefs>(() => (typeof window === 'undefined' ? {} : readPrefs()));
  const [adAccountId, setAdAccountId] = useState<string | null>(prefs.account ?? null);
  const [range, setRange] = useState<AdsRange>(() => prefs.range ?? presetRange('last_30d'));
  const [tab, setTab] = useState<Tab>(prefs.tab ?? 'ads');
  const [create, setCreate] = useState<CreateState | null>(null);
  // That request failed: Setup says so instead of loading forever. A new number asks again.
  const [createFailed, setCreateFailed] = useState(false);
  const [createTry, setCreateTry] = useState(0);
  const [creating, setCreating] = useState(false);
  const [adStart, setAdStart] = useState<AdStart | null>(null);
  // The add window of the open tab: Audiences, Rules or Forms.
  const [adding, setAdding] = useState(false);
  const [draftsKey, setDraftsKey] = useState(0);
  // The part that scrolls: another view starts at its top.
  const paneRef = useRef<HTMLDivElement>(null);
  // Forms > View leads opens Leads filtered to that form (a fresh table per form).
  const [leadsForm, setLeadsForm] = useState<string | undefined>(undefined);
  const { numbers, loading: numbersLoading } = useWhatsAppNumbers();

  // A link to a tab wins over the saved one. It is taken out of the address, so the same alert works again later.
  const linkedTab = useSearchParams().get('tab');
  useEffect(() => {
    if (!linkedTab) return;
    if (TABS.includes(linkedTab as Tab)) {
      setAdding(false);
      setLeadsForm(undefined);
      setTab(linkedTab as Tab);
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
  const isAgent = !!accountRole && hasMinRole(accountRole, 'agent');
  const connection = status?.enabled ? status.connection : null;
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
      .then((view) => { if (live) setCreate({ manageEnabled: view.manageEnabled, createMissingScopes: view.createMissingScopes ?? [], pageName: view.pageName ?? null }); })
      .catch(() => { if (live) setCreateFailed(true); });
    return () => { live = false; };
  }, [reporting, createTry]);

  // Keep the choices; drop a saved ad account that is no longer linked.
  useEffect(() => {
    writePrefs({ tab, range, account: adAccountId });
  }, [tab, range, adAccountId]);
  useEffect(() => {
    if (adAccountId && accounts.length > 0 && !accounts.some((a) => a.adAccountId === adAccountId)) setAdAccountId(null);
  }, [accounts, adAccountId]);

  const canCreate = isAdmin && active && !!create?.manageEnabled && create.createMissingScopes.length === 0 && accounts.length > 0;
  const primary = accounts.find((a) => a.isPrimary)?.adAccountId ?? connection?.adAccountId ?? null;
  const managerAccount = adAccountId ?? primary;
  const steps = setupSteps({
    enabled: !!status?.enabled,
    whatsappNumbers: numbers.filter((n) => !n.removed).length,
    connected: active,
    adAccounts: accounts.length,
    pageId: connection?.pageId ?? null,
    manageEnabled: create?.manageEnabled ?? (status?.enabled ? !!status.manageEnabled : false),
    missingScopes: create?.createMissingScopes ?? [],
  });
  // Nothing to report on yet: the checklist is the page.
  const settingUp = !!status && (!status.enabled || (!active && connection?.status !== 'token_invalid'));
  // One checklist: the whole page while setting up (it cannot be hidden), else above the tabs for admins.
  const checklist = settingUp
    ? (numbersLoading ? null : (
      <AdsSetupChecklist
        steps={steps}
        canFix={isAdmin}
        dismissible={false}
        disabledReason={status && !status.enabled ? status.reason : undefined}
        footer={<AdsReferralCount />}
      />
    ))
    : isAdmin && active && create !== null && accountsReady && !numbersLoading && tab !== 'setup'
      ? <AdsSetupChecklist steps={steps} canFix />
      : null;
  const openTab = (next: Tab) => { setAdding(false); setTab(next); paneRef.current?.scrollTo(0, 0); };
  const tabLabel = (key: Tab) => ({ value: key, label: t(`tabs.${key}`) });

  // The blue button of the page is the one thing to add on the open tab.
  const canManage = isAdmin && active;
  const canBuild = canManage && !!create?.manageEnabled;
  const add = !reporting ? null
    : tab === 'audiences' && canBuild && accounts.length > 0 ? { label: t('audiences.new'), testId: 'new-audience' }
    : tab === 'rules' && canManage ? { label: t('rules.new'), testId: 'new-rule' }
    : tab === 'forms' && canBuild ? { label: t('forms.new'), testId: 'ads-new-form' }
    : null;
  // For which account and dates, only where the view reads them.
  const toolbar = <AdsToolbar accounts={accounts} adAccountId={adAccountId} onAccount={setAdAccountId} range={range} onRange={setRange} dates={tab !== 'campaigns'} />;
  const openManager = managerAccount
    ? () => { window.open(adsManagerUrl(managerAccount), '_blank', 'noopener,noreferrer'); }
    : null;
  const primaryAction = add ? (
    <Button type="button" onClick={() => setAdding(true)} data-testid={add.testId}>
      <Plus className="size-4" /> {add.label}
    </Button>
  ) : canCreate ? (
    <Button type="button" onClick={() => setCreating(true)} data-testid="create-ad">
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
    ...(add && canCreate ? [{ label: t('createAd'), icon: Plus, onSelect: () => setCreating(true) }] : []),
    { label: t('openAdsManager'), icon: ExternalLink, onSelect: openManager },
  ] : null;
  const actions = primaryAction && <>{moreActions && <MoreMenu actions={moreActions} />}{primaryAction}</>;

  return (
    <div data-support-area="ads" className="studio-fill flex min-h-0 min-w-0 flex-1">
      {reporting && <AdsRail value={tab} onChange={openTab} />}
      <div ref={paneRef} className="slim-scroll min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[1440px] flex-col gap-6 p-4 sm:p-6 xl:px-9 xl:py-8">
      <PageHeader
        // On Ads the top bar already names the page: from lg the title is only read out.
        className={cn('mb-0!', reporting && tab === 'ads' && 'lg:sr-only')}
        title={reporting ? t(`tabs.${tab}`) : tSection('ads')}
        primaryAction={actions && <span className={cn('contents', headerActions && 'lg:hidden')}>{actions}</span>}
      />
      {actions && headerActions && createPortal(actions, headerActions)}
      {checklist}

      {(!status || (settingUp && numbersLoading)) && !failed && <PageLoading />}
      {failed && <InlineError message={t('loadFailed')} onRetry={() => void load()} />}
      {reporting && (
        <>
          {connection?.status === 'token_invalid' && (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-sm">
              <span className="text-amber-800 dark:text-amber-200">{t('tokenInvalid')}</span>
              {isAdmin && <Link href="/settings?tab=ads" className="font-medium text-primary hover:underline">{t('openSettings')}</Link>}
            </div>
          )}
          {/* Without these two answers there is no Add button; Setup shows the same in its place. */}
          {isAdmin && createFailed && tab !== 'setup' && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
              {t('loadFailed')}
              <Button type="button" variant="outline" size="sm" onClick={() => setCreateTry((n) => n + 1)}>{t('retry')}</Button>
            </div>
          )}
          <div className="flex flex-col gap-6">
            <PillTabs<Tab>
              aria-label={t('tabsLabel')}
              className="lg:hidden"
              value={tab}
              onValueChange={openTab}
              options={MAIN_TABS.map(tabLabel)}
              more={MORE_TABS.map(tabLabel)}
            />
            {/* Kept while another view is open, so ads Khaga already wrote are still there on return. */}
            {canCreate && (
              <div hidden={tab !== 'ads'}>
                <AdWriter onUse={(start) => { setAdStart(start); setCreating(true); }} />
              </div>
            )}
            {(tab === 'results' || tab === 'campaigns') && (
              <div className="flex justify-end empty:hidden max-sm:justify-start">{toolbar}</div>
            )}
            {tab === 'ads' && (
              <div className="space-y-8">
                <AdsPerformance range={range} adAccountId={adAccountId} controls={toolbar} />
                <AdsTable canManage={canManage} canSegment={isAgent} range={range} adAccountId={adAccountId} />
                <AdDrafts canManage={canManage} refreshKey={draftsKey} />
              </div>
            )}
            {tab === 'leads' && <LeadsTable key={leadsForm ?? ''} canManage={isAdmin} initialFormId={leadsForm} />}
            {tab === 'conversions' && (
              <div data-support-area="ads.conversions" className="space-y-4">
                <p className="max-w-prose text-sm text-muted-foreground">{t('conversionsBlurb')}</p>
                <ConversionsPanel canResolve={isAdmin} />
              </div>
            )}
            {tab === 'setup' && (createFailed ? <InlineError message={t('loadFailed')} onRetry={() => setCreateTry((n) => n + 1)} /> : create === null || !accountsReady || numbersLoading ? <PageLoading /> : (
              <AdsSetupChecklist steps={steps} canFix={isAdmin} dismissible={false}
                footer={isAdmin ? <Link href="/settings?tab=ads" className="text-sm font-medium text-primary hover:underline">{t('openSettings')}</Link> : undefined} />
            ))}
            {tab === 'audiences' && <AudiencesPanel canManage={canBuild} accounts={accounts} adding={adding} onAddingChange={setAdding} />}
            {tab === 'results' && <AdsOverview range={range} adAccountId={adAccountId} onlyAccount={accounts.length > 1 && !adAccountId ? accounts.find((a) => a.adAccountId === primary)?.name ?? primary : null} />}
            {tab === 'campaigns' && <CampaignsPanel key={adAccountId ?? 'all'} canManage={canManage} adAccountId={adAccountId} />}
            {tab === 'rules' && <RulesPanel canManage={canManage} canPause={!!create?.manageEnabled} adding={adding} onAddingChange={setAdding} />}
            {tab === 'forms' && (
              <LeadFormsPanel
                canCreate={canBuild}
                pageName={create?.pageName}
                adding={adding}
                onAddingChange={setAdding}
                onViewLeads={(formId) => { setLeadsForm(formId); openTab('leads'); }}
              />
            )}
          </div>
        </>
      )}
      </div>
      </div>
      {canCreate && (
        <CreateAdDialog
          open={creating}
          onOpenChange={setCreating}
          accounts={accounts}
          adAccountId={adAccountId}
          pageName={create?.pageName ?? null}
          start={adStart}
          onCreated={() => setDraftsKey((k) => k + 1)}
        />
      )}
    </div>
  );
}
