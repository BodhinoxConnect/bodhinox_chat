'use client';

// Console: one workspace, in tabs kept in the URL (?tab=). Overview: subscription (with manual
// change and one-click trial extension), owner, members by role, payment method and trial, and private staff notes. Plan and features: the plan, admin
// overrides and the effective result (plan-tab.tsx), and the calling balance for billing staff
// (voice-wallet-card.tsx). Channels, Usage and Team load their own data (channels-tab.tsx, usage-tab.tsx, team-tab.tsx). Controls: suspend / reactivate / block manual
// replies (reason required, both audit trails, tenant notified), ask the workspace for diagnostics
// access, delete. No customer content is shown or reachable from here.

import { SlidingPill } from '@/components/ui/sliding-pill';
import { Suspense, use, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Building2, ChevronLeft, ChevronRight, Lock, ScrollText } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { buttonVariants, Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { PlatformTenantDetail } from '@/types/platform';
import { platformApi, PlatformApiError, useErrorText } from '../../../_components/platform-api';
import { ipAllowlistUiEnabled } from '@/lib/auth/ip-allowlist-config';
import { cn } from '@/lib/utils';
import { usePlatformCan } from '../../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleSection, Facts, grantTone, Initials, lifecycleTone,
  NoticeMessage, StatusPill, Tag, type Notice,
} from '../../../_components/console-ui';
import { parseTab, WORKSPACE_TABS, type WorkspaceTab } from '../../../_components/console-model';
import { ChannelsTab } from './channels-tab';
import { DeleteWorkspaceCard } from './delete-workspace-card';
import { IpAllowlistCard } from './ip-allowlist-card';
import { NotesCard } from './notes-card';
import { PlanTab } from './plan-tab';
import { SubscriptionCard } from './subscription-card';
import { TeamTab } from './team-tab';
import { canExtendTrial, TrialExtension } from './trial-extension';
import { UsageTab } from './usage-tab';
import { VoiceWalletCard } from './voice-wallet-card';

const LIFECYCLE_ERRORS = ['invalid', 'reason_required', 'unknown_account', 'lifecycle_closing', 'invalid_lifecycle_status'] as const;
/** Admin-suspended, or a closing workspace an admin holds (the suspend fields set). */
const held = (tenant: PlatformTenantDetail) => tenant.lifecycle.status === 'admin_suspended'
  || (tenant.lifecycle.status === 'closing' && tenant.lifecycle.suspend_reason !== null);

const SUPPORT_ERRORS = ['invalid', 'reason_required', 'unknown_account', 'invalid_duration', 'support_request_open'] as const;
const REASON_MIN = 10;

/** Under a reason field until it is long enough: how many characters are still needed. */
function ReasonHint({ id, value }: { id: string; value: string }) {
  const t = useTranslations('Platform.tenant');
  const missing = REASON_MIN - value.trim().length;
  if (missing <= 0) return null;
  return <p id={id} className="text-footnote text-muted-foreground">{t('reasonMore', { count: missing })}</p>;
}

function BackLink() {
  const t = useTranslations('Platform.tenant');
  return (
    <Link href="/platform/tenants" className="text-subhead text-muted-foreground hover:text-foreground inline-flex min-h-8 w-fit items-center gap-1 rounded-md">
      <ChevronLeft className="size-4" aria-hidden />
      {t('back')}
    </Link>
  );
}

/** The tabs as links (each its own URL), in the look of the app's section tabs. */
function WorkspaceTabs({ id, current, tabs }: { id: string; current: WorkspaceTab; tabs: readonly WorkspaceTab[] }) {
  const t = useTranslations('Platform.workspace');
  return (
    <nav aria-label={t('tabsLabel')} data-testid="workspace-tabs" className="-mx-1 overflow-x-auto px-1 [scrollbar-width:none]" data-support-area="platform.tenants.detail.tabs">
      <ul className="bg-muted relative inline-flex min-w-max gap-0.5 rounded-xl p-[3px]">
        <SlidingPill as="li" />
        {tabs.map((tab) => (
          <li key={tab}>
            <Link href={tab === 'overview' ? `/platform/tenants/${id}` : `/platform/tenants/${id}?tab=${tab}`} replace scroll={false}
              aria-current={tab === current ? 'page' : undefined}
              className={cn('flex h-8 items-center rounded-[9px] px-3.5 text-[13px] font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 focus-visible:outline-2 focus-visible:outline-primary pointer-coarse:h-11',
                tab === current ? 'bg-card text-foreground shadow-[0_1px_3px_rgb(0_0_0/0.12)] dark:bg-[#3a3a3e]' : 'text-muted-foreground hover:text-foreground')}>
              {t(`tabs.${tab}`)}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export default function PlatformTenantPage({ params }: { params: Promise<{ id: string }> }) {
  return (
    <Suspense>
      <TenantPage params={params} />
    </Suspense>
  );
}

function TenantPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const t = useTranslations('Platform.tenant');
  const tw = useTranslations('Platform.workspace');
  const to = useTranslations('Platform.owners');
  const search = useSearchParams();
  const format = useFormatter();
  const [tenant, setTenant] = useState<PlatformTenantDetail | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'failed'>('loading');
  const [message, setMessage] = useState<Notice>(null);
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [lifecycleReason, setLifecycleReason] = useState('');
  const [blockManual, setBlockManual] = useState(false);
  const [supportReason, setSupportReason] = useState('');
  const [supportMinutes, setSupportMinutes] = useState('60');
  const canSubscriptions = usePlatformCan('subscriptions');
  const canLifecycle = usePlatformCan('lifecycle');
  const canSupport = usePlatformCan('support');
  const canDelete = usePlatformCan('delete_workspace');
  const canEntitlements = usePlatformCan('entitlements');
  const canBilling = usePlatformCan('billing');
  // The Controls tab only for a role that can use one of its controls.
  const tabs = WORKSPACE_TABS.filter((x) => x !== 'controls' || canLifecycle || canSupport || canDelete);
  const requested = parseTab(search.get('tab'));
  const tab = tabs.includes(requested) ? requested : 'overview';
  // An action's message belongs to the tab it was taken on.
  const [messageTab, setMessageTab] = useState(tab);
  if (messageTab !== tab) {
    setMessageTab(tab);
    setMessage(null);
  }

  const load = useCallback(async () => {
    try {
      const { tenant: detail } = await platformApi<{ tenant: PlatformTenantDetail }>(`/api/platform/tenants/${encodeURIComponent(id)}`);
      setTenant(detail);
      setBlockManual(detail.lifecycle.block_manual);
      setState('ready');
    } catch (error) {
      setState(error instanceof PlatformApiError && error.status === 404 ? 'missing' : 'failed');
    }
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  async function setLifecycle(status: 'active' | 'admin_suspended') {
    setBusy(true);
    setMessage(null);
    try {
      await platformApi('/api/platform/lifecycle', {
        // The checkbox is sent as is: suspending never turns the manual block on by itself.
        body: { accountId: id, status, blockManual, reason: lifecycleReason.trim() },
      });
      setLifecycleReason('');
      setMessage({ text: t('lifecycleSaved') });
      await load();
    } catch (error) {
      setMessage({ text: errorText(error, LIFECYCLE_ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function saveManualBlock() {
    if (!tenant) return;
    setBusy(true);
    setMessage(null);
    try {
      await platformApi('/api/platform/lifecycle', {
        body: { accountId: id, status: held(tenant) ? 'admin_suspended' : 'active', blockManual, reason: lifecycleReason.trim() },
      });
      setLifecycleReason('');
      setMessage({ text: t('lifecycleSaved') });
      await load();
    } catch (error) {
      setMessage({ text: errorText(error, LIFECYCLE_ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function requestSupport(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      await platformApi('/api/platform/support', { body: { accountId: id, reason: supportReason.trim(), minutes: Number(supportMinutes) } });
      setSupportReason('');
      setMessage({ text: t('supportRequested') });
      await load();
    } catch (error) {
      setMessage({ text: errorText(error, SUPPORT_ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  if (state === 'loading') {
    return (
      <div className="flex flex-col gap-6">
        <BackLink />
        <div role="status" aria-label={t('loading')} className="flex flex-col gap-2">
          <div className="bg-muted h-8 w-64 animate-pulse rounded-md motion-reduce:animate-none" />
          <div className="bg-muted h-4 w-40 animate-pulse rounded-md motion-reduce:animate-none" />
        </div>
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <CardSkeleton count={3} lines={4} />
          <CardSkeleton count={1} lines={6} />
        </div>
      </div>
    );
  }
  if (state === 'missing') return <div className="flex flex-col gap-6"><BackLink /><ConsoleEmpty icon={Building2} title={t('notFound')} /></div>;
  if (state === 'failed' || !tenant) {
    return (
      <div className="flex flex-col gap-6">
        <BackLink />
        <ConsoleError message={t('loadFailed')} onRetry={() => { setState('loading'); void load(); }} />
      </div>
    );
  }

  const closing = tenant.lifecycle.status === 'closing';
  const isHeld = held(tenant);
  const reasonOk = lifecycleReason.trim().length >= REASON_MIN;
  const members = Object.entries(tenant.members);
  const memberTotal = members.reduce((sum, [, n]) => sum + n, 0);
  return (
    <div className="flex flex-col gap-6" data-support-area="platform.tenants.detail">
      <BackLink />
      <ConsolePageHeader
        title={tenant.name}
        description={(
          <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {tenant.deletion_order
              ? <StatusPill tone="red">{t('deleting')}</StatusPill>
              : <StatusPill tone={lifecycleTone(tenant.lifecycle.status)}>{t(`lifecycle.${tenant.lifecycle.status}`)}</StatusPill>}
            {tenant.lifecycle.block_manual && <StatusPill tone="red">{t('manualBlocked')}</StatusPill>}
            <Tag tone={tenant.is_main ? 'primary' : 'neutral'}>{to(tenant.is_main ? 'main' : 'additional')}</Tag>
            {tenant.is_demo && <Tag>{to('demo')}</Tag>}
            {tenant.slug && <span>/w/{tenant.slug}</span>}
          </span>
        )}
        actions={(
          <Link href={`/platform/audit?accountId=${tenant.account_id}`} className={buttonVariants({ variant: 'secondary', className: 'min-h-11 sm:min-h-9' })}>
            <ScrollText className="size-4" aria-hidden />
            {t('auditLink')}
          </Link>
        )}
      />
      <WorkspaceTabs id={id} current={tab} tabs={tabs} />
      <p className="text-footnote text-muted-foreground -mt-3 flex items-center gap-1.5">
        <Lock className="size-3.5 shrink-0" aria-hidden />
        {tw('privacy')}
      </p>
      <NoticeMessage notice={message} />

      {tab === 'plan' && <PlanTab accountId={tenant.account_id} canEdit={canEntitlements} />}
      {tab === 'plan' && canBilling && <VoiceWalletCard accountId={tenant.account_id} />}
      {tab === 'channels' && <ChannelsTab accountId={tenant.account_id} />}
      {tab === 'usage' && <UsageTab accountId={tenant.account_id} stored={tenant.usage} />}
      {tab === 'team' && <TeamTab accountId={tenant.account_id} />}

      {tab === 'overview' && (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="flex min-w-0 flex-col gap-4">
            <SubscriptionCard tenant={tenant} canChange={canSubscriptions} onSaved={async (saved) => { setMessage({ text: saved }); await load(); }} />
            {canSubscriptions && canExtendTrial(tenant) && (
              <TrialExtension tenant={tenant} onSaved={async (saved) => { setMessage({ text: saved }); await load(); }} />
            )}
            <ConsoleSection title={tw('billingTitle')} testId="workspace-billing">
              <Facts items={[
                [tw('paymentMethod'), (
                  <span key="p" className="flex flex-col gap-0.5">
                    <span>{tenant.payment_method_on_file ? tw('yes') : tw('no')}</span>
                    <span className="text-footnote text-muted-foreground">{tw('paymentHint')}</span>
                  </span>
                )],
                [tw('trial'), tenant.trial ? (
                  <span key="t" className="tabular-nums">
                    <ConsoleDate value={tenant.trial.started_at} /> – <ConsoleDate value={tenant.trial.ends_at} />
                  </span>
                ) : tw('noTrial')],
              ]} />
            </ConsoleSection>
            <NotesCard accountId={tenant.account_id} />
          </div>

          {/* First on a phone (right after the header), the right-hand column from 1024px. */}
          <aside className="order-first flex min-w-0 flex-col gap-4 lg:order-none" aria-label={t('summary')}>
            <ConsoleSection title={t('owner')} testId="workspace-owner">
              <Link href={`/platform/owners/${tenant.owner_user_id}`} aria-label={tw('ownerLink', { name: tenant.owner_name ?? tenant.owner_email ?? '-' })}
                className="hover:bg-card-2 focus-visible:outline-ring -mx-2 flex min-w-0 items-center gap-3 rounded-control px-2 py-1.5 focus-visible:outline-2">
                <Initials name={tenant.owner_name} email={tenant.owner_email} className="size-10 text-sm" />
                <span className="min-w-0 flex-1">
                  <span className="text-callout text-foreground block truncate font-medium">{tenant.owner_name ?? '-'}</span>
                  <span className="text-footnote text-muted-foreground block break-all">{tenant.owner_email ?? '-'}</span>
                </span>
                <ChevronRight className="text-muted-foreground size-4 shrink-0" aria-hidden />
              </Link>
            </ConsoleSection>
            <ConsoleSection title={t('summary')}>
              <Facts columns={1} items={[
                tenant.slug ? [t('linkName'), `/w/${tenant.slug}`] : null,
                [t('created'), <ConsoleDate key="c" value={tenant.created_at} />],
                [t('members'), members.length === 0 ? '0' : (
                  <span className="flex flex-col gap-0.5">
                    <span className="font-medium tabular-nums">{format.number(memberTotal)}</span>
                    <span className="text-footnote text-muted-foreground">{members.map(([role, n]) => t('memberRole', { role: t.has(`roles.${role}`) ? t(`roles.${role}`) : role, count: n })).join(' · ')}</span>
                  </span>
                )],
                [t('openReconciliation'), <span key="r" className="tabular-nums">{tenant.open_reconciliation_items}</span>],
                tenant.lifecycle.purge_after ? [t('purgeAfter'), <ConsoleDate key="p" value={tenant.lifecycle.purge_after} time />] : null,
                [t('workspaceId'), <span key="i" className="text-footnote font-mono break-all">{tenant.account_id}</span>],
              ]} />
            </ConsoleSection>
          </aside>
        </div>
      )}

      {tab === 'controls' && (
        <div className="flex min-w-0 flex-col gap-4">
          {canLifecycle && (
            <ConsoleSection title={t('lifecycleTitle')} description={t('lifecycleHelp')}>
              <div className="flex flex-col gap-4">
                {isHeld && (
                  <p className="text-callout rounded-control border border-red-500/25 bg-red-500/8 px-3 py-2.5">
                    {t('suspendedBy', { email: tenant.lifecycle.suspended_by_email ?? '-', when: tenant.lifecycle.suspended_at ? format.dateTime(new Date(tenant.lifecycle.suspended_at), { dateStyle: 'medium', timeStyle: 'short' }) : '-' })}
                  </p>
                )}
                {closing && !tenant.deletion_order && <p className="text-callout rounded-control border border-amber-500/30 bg-amber-500/8 px-3 py-2.5">{t('closingNote')}</p>}
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="lifecycle-reason">{t('reason')}</Label>
                  <Textarea id="lifecycle-reason" maxLength={1000} value={lifecycleReason} aria-describedby="lifecycle-reason-hint"
                    onChange={(e) => setLifecycleReason(e.target.value)} />
                  <ReasonHint id="lifecycle-reason-hint" value={lifecycleReason} />
                </div>
                <label className="flex min-h-11 items-center gap-2.5 text-sm sm:min-h-8">
                  <Checkbox checked={blockManual} onCheckedChange={(v) => setBlockManual(v === true)} />
                  {t('blockManual')}
                </label>
                <div className="border-border flex flex-wrap items-center gap-2 border-t pt-4">
                  {isHeld ? (
                    <Button type="button" disabled={busy || !reasonOk} onClick={() => void setLifecycle('active')}>{t('reactivate')}</Button>
                  ) : (
                    <Button type="button" variant="destructive" disabled={busy || !reasonOk} onClick={() => void setLifecycle('admin_suspended')}>
                      {t('suspend')}
                    </Button>
                  )}
                  <Button type="button" variant="outline" disabled={busy || !reasonOk || blockManual === tenant.lifecycle.block_manual}
                    onClick={() => void saveManualBlock()}>
                    {t('saveManualBlock')}
                  </Button>
                </div>
              </div>
            </ConsoleSection>
          )}

          {canSupport && (
            <ConsoleSection title={t('supportTitle')} description={t('supportHelp')}>
              <div className="flex flex-col gap-4">
                {tenant.support_grants.length > 0 && (
                  <ul className="divide-border border-border divide-y rounded-control border">
                    {tenant.support_grants.map((g) => (
                      <li key={g.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 text-sm">
                        <span className="text-foreground min-w-0 basis-full truncate sm:basis-0 sm:flex-1" title={g.requested_by_email}>{g.requested_by_email}</span>
                        <StatusPill tone={grantTone(g.status)}>{t(`grantStatus.${g.status}`)}</StatusPill>
                        <ConsoleDate value={g.requested_at} time className="text-muted-foreground text-xs" />
                      </li>
                    ))}
                  </ul>
                )}
                <form onSubmit={requestSupport} className="flex flex-col gap-4">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="support-reason">{t('reason')}</Label>
                    <Textarea id="support-reason" required minLength={REASON_MIN} maxLength={1000} value={supportReason} aria-describedby="support-reason-hint"
                      onChange={(e) => setSupportReason(e.target.value)} />
                    <ReasonHint id="support-reason-hint" value={supportReason} />
                  </div>
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="flex w-48 flex-col gap-1.5">
                      <Label htmlFor="support-minutes">{t('minutes')}</Label>
                      <Input id="support-minutes" type="number" min={15} max={1440} step={15} value={supportMinutes} onChange={(e) => setSupportMinutes(e.target.value)} />
                    </div>
                    <Button type="submit" variant="outline" disabled={busy || supportReason.trim().length < REASON_MIN}>{t('requestSupport')}</Button>
                  </div>
                </form>
              </div>
            </ConsoleSection>
          )}
          {canDelete && ipAllowlistUiEnabled() && <IpAllowlistCard accountId={tenant.account_id} />}
          {canDelete && <DeleteWorkspaceCard tenant={tenant} />}
        </div>
      )}
    </div>
  );
}
