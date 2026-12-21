'use client';

// The Ads page. It asks GET /api/meta-ads/status first. Until ads can report
// (Meta ads off or not configured on this deployment, or Meta not connected)
// the page is the setup checklist: each step with its status and, for admins,
// a button to where it is done, plus the count of conversations started from
// ads (needs no Meta approval). Once ads report it shows the checklist above
// the tabs (admins, until every step is done), the shared controls (ad
// account, date range) and four tabs plus More: Ads (each ad's numbers and the
// ads created here), Leads (with the conversions sent to Meta), Audiences and
// Results; under More: Campaigns (the campaign tree), Rules and Forms (instant
// forms, each opening its leads). The last tab, date range and ad account are
// kept in this browser. Admins create ads from "Create ad" once
// ad management is on and the grant has the permissions. No Facebook code
// loads on this page.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ExternalLink, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InfoHint } from '@/components/ui/info-hint';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { AdsSetupChecklist, setupSteps } from '@/components/ads/ads-setup-checklist';
import { PillTabs } from '@/components/broadcasts/campaign-ui';
import { AdsReferralCount } from '@/components/ads/ads-referral-count';
import { AdsOverview } from '@/components/ads/ads-overview';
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
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import { hasMinRole } from '@/lib/auth/roles';
import type { LinkedAdAccount } from '@/lib/meta-ads/accounts';
import type { MetaAdConnectionDto } from '@/lib/meta-ads/connection';

type Status =
  | { enabled: false; reason: 'flag_off' | 'not_configured' }
  | { enabled: true; connection: MetaAdConnectionDto | null; manageEnabled?: boolean };

// Four tabs in the row, the rest under More (at most four tabs a page).
const MAIN_TABS = ['ads', 'leads', 'audiences', 'results'] as const;
const MORE_TABS = ['campaigns', 'rules', 'forms'] as const;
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

export default function AdsPage() {
  const t = useTranslations('Ads');
  // The page is named after its own tab (Ads), not the section (Campaigns).
  const tSection = useTranslations('Sidebar');
  const { accountRole } = useAuth();
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);
  const [accounts, setAccounts] = useState<LinkedAdAccount[]>([]);
  const [prefs] = useState<Prefs>(() => (typeof window === 'undefined' ? {} : readPrefs()));
  const [adAccountId, setAdAccountId] = useState<string | null>(prefs.account ?? null);
  const [range, setRange] = useState<AdsRange>(() => prefs.range ?? presetRange('last_30d'));
  const [tab, setTab] = useState<Tab>(prefs.tab ?? 'results');
  const [create, setCreate] = useState<CreateState | null>(null);
  const [creating, setCreating] = useState(false);
  const [draftsKey, setDraftsKey] = useState(0);
  // Forms > View leads opens Leads filtered to that form (a fresh table per form).
  const [leadsForm, setLeadsForm] = useState<string | undefined>(undefined);
  const { numbers, loading: numbersLoading } = useWhatsAppNumbers();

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
    authFetch('/api/meta-ads/accounts', { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as { accounts: LinkedAdAccount[] }).accounts : []))
      .then((list) => { if (live) setAccounts(list); })
      .catch(() => {});
    authFetch('/api/meta-ads/manage', { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as CreateState) : null))
      .then((view) => { if (live && view) setCreate({ manageEnabled: view.manageEnabled, createMissingScopes: view.createMissingScopes ?? [], pageName: view.pageName ?? null }); })
      .catch(() => {});
    return () => { live = false; };
  }, [reporting]);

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
    : isAdmin && active && create !== null && !numbersLoading
      ? <AdsSetupChecklist steps={steps} canFix />
      : null;
  const tabLabel = (key: Tab) => ({ value: key, label: t(`tabs.${key}`) });

  return (
    <div data-support-area="ads" className="flex flex-col gap-6">
      <PageHeader
        className="mb-0!"
        title={tSection('ads')}
        primaryAction={canCreate ? (
          <Button type="button" onClick={() => setCreating(true)} data-testid="create-ad">
            <Plus className="size-4" /> {t('createAd')}
          </Button>
        ) : active && managerAccount ? (
          <Button
            render={<a href={adsManagerUrl(managerAccount)} target="_blank" rel="noopener noreferrer" />}
            nativeButton={false}
          >
            {t('createInAdsManager')} <ExternalLink className="size-3.5" />
          </Button>
        ) : undefined}
        moreActions={active && managerAccount && canCreate ? [{
          label: t('openAdsManager'),
          icon: ExternalLink,
          onSelect: () => { window.open(adsManagerUrl(managerAccount), '_blank', 'noopener,noreferrer'); },
        }] : undefined}
      />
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
          <div className="flex flex-col gap-6">
            {/* What to look at on the left, for which account and dates on the right. */}
            <div className="flex flex-wrap items-center justify-between gap-3">
            <PillTabs<Tab>
              aria-label={t('tabsLabel')}
              value={tab}
              onValueChange={setTab}
              options={MAIN_TABS.map(tabLabel)}
              more={MORE_TABS.map(tabLabel)}
            />
            <AdsToolbar accounts={accounts} adAccountId={adAccountId} onAccount={setAdAccountId} range={range} onRange={setRange} />
            </div>
            {tab === 'ads' && (
              <div className="space-y-4">
                <AdsTable canManage={isAdmin && active} canSegment={isAgent} range={range} adAccountId={adAccountId} />
                <AdDrafts canManage={isAdmin && active} refreshKey={draftsKey} />
              </div>
            )}
            {tab === 'leads' && (
              <div className="space-y-8">
                <LeadsTable key={leadsForm ?? ''} canManage={isAdmin} initialFormId={leadsForm} />
                <section data-support-area="ads.leads.conversions" className="space-y-3" aria-labelledby="ads-conversions-title">
                  <div className="flex items-center gap-0.5">
                    <h2 id="ads-conversions-title" className="text-sm font-semibold text-foreground">{t('conversionsTitle')}</h2>
                    <InfoHint text={t('conversionsBlurb')} />
                  </div>
                  <ConversionsPanel canResolve={isAdmin} />
                </section>
              </div>
            )}
            {tab === 'audiences' && <AudiencesPanel canManage={isAdmin && active && !!create?.manageEnabled} accounts={accounts} />}
            {tab === 'results' && <AdsOverview range={range} adAccountId={adAccountId} />}
            {tab === 'campaigns' && <CampaignsPanel canManage={isAdmin && active} adAccountId={adAccountId} />}
            {tab === 'rules' && <RulesPanel canManage={isAdmin && active} canPause={!!create?.manageEnabled} />}
            {tab === 'forms' && (
              <LeadFormsPanel
                canCreate={isAdmin && active && !!create?.manageEnabled}
                onViewLeads={(formId) => { setLeadsForm(formId); setTab('leads'); }}
              />
            )}
          </div>
        </>
      )}
      {canCreate && (
        <CreateAdDialog
          open={creating}
          onOpenChange={setCreating}
          accounts={accounts}
          adAccountId={adAccountId}
          pageName={create?.pageName ?? null}
          onCreated={() => setDraftsKey((k) => k + 1)}
        />
      )}
    </div>
  );
}
