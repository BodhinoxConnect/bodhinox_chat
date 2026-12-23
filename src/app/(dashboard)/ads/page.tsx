'use client';

// The Ads page. It asks GET /api/meta-ads/status first. Until ads can report
// (Meta ads off or not configured on this deployment, or Meta not connected)
// the page is the setup checklist: each step with its status and, for admins,
// a button to where it is done, plus the count of conversations started from
// ads (needs no Meta approval). Once ads report there are four pages, a list on the left
// from lg (ads-rail.tsx) and a tab row below that: Ads (Overview: Khaga's ad writer, each ad's
// numbers and the ads created here; Results; Manage: the campaign tree), Leads (from forms, from
// chats, and the instant forms themselves), Audiences and Rules. Setup and the conversions log are in
// Settings > Ads; here admins see the checklist until every step is done, and the conversions Meta did not
// confirm while there are any. The ad account and date range show on the views that read them. The last
// view, date range and ad account are kept in this browser; /ads?tab=leads (the new lead alert) opens that
// view. The page has one blue button, for the view it is on (Add ad, Add audience, Add rule, Add form);
// from lg it sits in the app's top bar with the more menu, and Ads itself has no large title there, because
// the bar already says Ads. Admins create ads from "Add ad" once ad management is on and the grant has the
// permissions. No Facebook code loads on this page.

import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ExternalLink, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { MoreMenu, PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { AdsSetupChecklist, setupSteps } from '@/components/ads/ads-setup-checklist';
import { ADS_TABS, AdsRail, type AdsTab } from '@/components/ads/ads-rail';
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
import { LeadsSwitch, LeadsTable } from '@/components/ads/leads-table';
import { LeadFormsPanel } from '@/components/ads/lead-forms-panel';
import { ConversionsReview } from '@/components/ads/conversions-panel';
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

// Ads and Leads hold three views each; the other two pages are one view.
const AD_VIEWS = ['ads', 'results', 'campaigns'] as const;
const VIEWS = [...AD_VIEWS, 'leads', 'forms', 'audiences', 'rules'] as const;
type View = (typeof VIEWS)[number];
const pageOf = (view: View): AdsTab => (view === 'results' || view === 'campaigns' ? 'ads' : view === 'forms' ? 'leads' : view);
/** Views that moved to Settings > Ads. */
const IN_SETTINGS = ['setup', 'conversions'];
const PREFS_KEY = 'bodhinox.ads.prefs';

interface Prefs { tab?: View; range?: AdsRange; account?: string | null }

/** A saved or linked tab as today's view. */
function savedTab(tab: unknown): View | undefined {
  if (VIEWS.includes(tab as View)) return tab as View;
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
  const router = useRouter();
  const { accountRole } = useAuth();
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);
  const [accounts, setAccounts] = useState<LinkedAdAccount[]>([]);
  // Until they are read, "no ad account" is not known to be true.
  const [accountsReady, setAccountsReady] = useState(false);
  const [prefs] = useState<Prefs>(() => (typeof window === 'undefined' ? {} : readPrefs()));
  const [adAccountId, setAdAccountId] = useState<string | null>(prefs.account ?? null);
  const [range, setRange] = useState<AdsRange>(() => prefs.range ?? presetRange('last_30d'));
  const [tab, setTab] = useState<View>(prefs.tab ?? 'ads');
  const [create, setCreate] = useState<CreateState | null>(null);
  // That request failed: the page says so. A new number asks again.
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
  const [leadsFrom, setLeadsFrom] = useState<'forms' | 'chats'>('forms');
  const { numbers, loading: numbersLoading } = useWhatsAppNumbers();

  // A link to a tab wins over the saved one. It is taken out of the address, so the same alert works again later.
  const linkedTab = useSearchParams().get('tab');
  useEffect(() => {
    if (!linkedTab) return;
    if (IN_SETTINGS.includes(linkedTab)) {
      router.replace('/settings?tab=ads');
      return;
    }
    const linked = savedTab(linkedTab);
    if (linked) {
      setAdding(false);
      setLeadsForm(undefined);
      setLeadsFrom('forms');
      setTab(linked);
    }
    window.history.replaceState(null, '', '/ads');
  }, [linkedTab, router]);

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
    : isAdmin && active && create !== null && accountsReady && !numbersLoading
      ? <AdsSetupChecklist steps={steps} canFix />
      : null;
  const openTab = (next: View) => { setAdding(false); setTab(next); paneRef.current?.scrollTo(0, 0); };
  const page = pageOf(tab);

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
      {reporting && <AdsRail value={page} onChange={openTab} />}
      <div ref={paneRef} className="slim-scroll min-h-0 min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[1440px] flex-col gap-6 p-4 sm:p-6 xl:px-9 xl:py-8">
      <PageHeader
        // On Ads the top bar already names the page: from lg the title is only read out.
        className={cn('mb-0!', reporting && page === 'ads' && 'lg:sr-only')}
        title={reporting ? t(`tabs.${page}`) : tSection('ads')}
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
          {/* Never hidden: only an admin can say what happened to these. */}
          {isAdmin && page === 'ads' && <ConversionsReview folded />}
          {/* Without these two answers there is no Add button. */}
          {isAdmin && createFailed && (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
              {t('loadFailed')}
              <Button type="button" variant="outline" size="sm" onClick={() => setCreateTry((n) => n + 1)}>{t('retry')}</Button>
            </div>
          )}
          <div className="flex flex-col gap-6">
            <PillTabs<AdsTab>
              aria-label={t('tabsLabel')}
              className="lg:hidden"
              value={page}
              onValueChange={openTab}
              options={ADS_TABS.map((key) => ({ value: key, label: t(`tabs.${key}`) }))}
            />
            {page === 'ads' && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <SegmentedControl<(typeof AD_VIEWS)[number]>
                  aria-label={t('viewsLabel')}
                  value={tab as (typeof AD_VIEWS)[number]}
                  onValueChange={openTab}
                  options={[
                    { value: 'ads', label: t('tabs.overview') },
                    { value: 'results', label: t('tabs.results') },
                    { value: 'campaigns', label: t('tabs.manage') },
                  ]}
                />
                {toolbar}
              </div>
            )}
            {page === 'leads' && (
              <LeadsSwitch
                value={tab === 'forms' ? 'list' : leadsFrom}
                onChange={(view) => {
                  if (view === 'list') { openTab('forms'); return; }
                  setLeadsFrom(view);
                  openTab('leads');
                }}
              />
            )}
            {/* Kept while another view is open, so ads Khaga already wrote are still there on return. */}
            {canCreate && (
              <div hidden={tab !== 'ads'}>
                <AdWriter onUse={(start) => { setAdStart(start); setCreating(true); }} />
              </div>
            )}
            {tab === 'ads' && (
              <div className="space-y-8">
                <AdsPerformance range={range} adAccountId={adAccountId} />
                <AdsTable canManage={canManage} canSegment={isAgent} range={range} adAccountId={adAccountId} />
                <AdDrafts canManage={canManage} refreshKey={draftsKey} />
              </div>
            )}
            {tab === 'leads' && <LeadsTable key={leadsForm ?? ''} canManage={isAdmin} initialFormId={leadsForm} source={leadsFrom} />}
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
                onViewLeads={(formId) => { setLeadsForm(formId); setLeadsFrom('forms'); openTab('leads'); }}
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
