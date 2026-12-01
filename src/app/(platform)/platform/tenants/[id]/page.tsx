'use client';

// Console: one workspace. Subscription (with manual change), lifecycle, members by role, stored
// usage and support grants; suspend / reactivate / block manual replies
// (reason required, both audit trails, tenant notified); ask the workspace for
// diagnostics access. No customer content is shown or reachable from here.

import { use, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Building2, ChevronLeft, ScrollText } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { buttonVariants, Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import type { PlatformTenantDetail } from '@/types/platform';
import { errorCode, platformApi, PlatformApiError } from '../../../_components/platform-api';
import { usePlatformCan } from '../../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleSection, Facts, grantTone, Initials, keyLabel, lifecycleTone,
  StatusMessage, StatusPill,
} from '../../../_components/console-ui';
import { DeleteWorkspaceCard } from './delete-workspace-card';
import { SubscriptionCard } from './subscription-card';

const LIFECYCLE_ERRORS = ['invalid', 'reason_required', 'unknown_account', 'lifecycle_closing', 'invalid_lifecycle_status'] as const;
/** Admin-suspended, or a closing workspace an admin holds (the suspend fields set). */
const held = (tenant: PlatformTenantDetail) => tenant.lifecycle.status === 'admin_suspended'
  || (tenant.lifecycle.status === 'closing' && tenant.lifecycle.suspend_reason !== null);

const SUPPORT_ERRORS = ['invalid', 'reason_required', 'unknown_account', 'invalid_duration', 'support_request_open'] as const;


function BackLink() {
  const t = useTranslations('Platform.tenant');
  return (
    <Link href="/platform/tenants" className="text-subhead text-muted-foreground hover:text-foreground inline-flex min-h-8 w-fit items-center gap-1 rounded-md">
      <ChevronLeft className="size-4" aria-hidden />
      {t('back')}
    </Link>
  );
}

export default function PlatformTenantPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const t = useTranslations('Platform.tenant');
  const format = useFormatter();
  const [tenant, setTenant] = useState<PlatformTenantDetail | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'failed'>('loading');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [lifecycleReason, setLifecycleReason] = useState('');
  const [blockManual, setBlockManual] = useState(false);
  const [supportReason, setSupportReason] = useState('');
  const [supportMinutes, setSupportMinutes] = useState('60');
  const canSubscriptions = usePlatformCan('subscriptions');
  const canLifecycle = usePlatformCan('lifecycle');
  const canSupport = usePlatformCan('support');
  const canDelete = usePlatformCan('delete_workspace');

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
      setMessage(t('lifecycleSaved'));
      await load();
    } catch (error) {
      setMessage(t(`errors.${errorCode(error, LIFECYCLE_ERRORS)}`));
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
      setMessage(t('lifecycleSaved'));
      await load();
    } catch (error) {
      setMessage(t(`errors.${errorCode(error, LIFECYCLE_ERRORS)}`));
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
      setMessage(t('supportRequested'));
      await load();
    } catch (error) {
      setMessage(t(`errors.${errorCode(error, SUPPORT_ERRORS)}`));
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
  const reasonOk = lifecycleReason.trim().length >= 10;
  const members = Object.entries(tenant.members);
  const memberTotal = members.reduce((sum, [, n]) => sum + n, 0);
  const usage = Object.entries(tenant.usage);
  return (
    <div className="flex flex-col gap-6">
      <BackLink />
      <ConsolePageHeader
        title={tenant.name}
        description={(
          <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {tenant.deletion_order
              ? <StatusPill tone="red">{t('deleting')}</StatusPill>
              : <StatusPill tone={lifecycleTone(tenant.lifecycle.status)}>{t(`lifecycle.${tenant.lifecycle.status}`)}</StatusPill>}
            {tenant.lifecycle.block_manual && <StatusPill tone="red">{t('manualBlocked')}</StatusPill>}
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
      {message && <StatusMessage>{message}</StatusMessage>}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="flex min-w-0 flex-col gap-4">
          <SubscriptionCard tenant={tenant} canChange={canSubscriptions} onSaved={async (saved) => { setMessage(saved); await load(); }} />

          <ConsoleSection title={t('usage')}>
            {usage.length === 0 ? <p className="text-callout text-muted-foreground">{t('noUsage')}</p> : (
              <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {usage.map(([metric, value]) => (
                  <div key={metric} className="bg-card-2 rounded-control px-3 py-2.5">
                    <dt className="text-footnote text-muted-foreground truncate" title={metric}>{keyLabel(metric)}</dt>
                    <dd className="text-foreground mt-0.5 text-lg font-semibold tabular-nums">{format.number(Number(value))}</dd>
                  </div>
                ))}
              </dl>
            )}
          </ConsoleSection>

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
                  <Textarea id="lifecycle-reason" maxLength={1000} value={lifecycleReason} onChange={(e) => setLifecycleReason(e.target.value)} />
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
                    <Textarea id="support-reason" required minLength={10} maxLength={1000} value={supportReason} onChange={(e) => setSupportReason(e.target.value)} />
                  </div>
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="flex w-48 flex-col gap-1.5">
                      <Label htmlFor="support-minutes">{t('minutes')}</Label>
                      <Input id="support-minutes" type="number" min={15} max={1440} step={15} value={supportMinutes} onChange={(e) => setSupportMinutes(e.target.value)} />
                    </div>
                    <Button type="submit" variant="outline" disabled={busy || supportReason.trim().length < 10}>{t('requestSupport')}</Button>
                  </div>
                </form>
              </div>
            </ConsoleSection>
          )}
        </div>

        {/* First on a phone (right after the header), the right-hand column from 1024px. */}
        <aside className="order-first flex min-w-0 flex-col gap-4 lg:order-none" aria-label={t('summary')}>
          <ConsoleSection title={t('owner')}>
            <div className="flex min-w-0 items-center gap-3">
              <Initials email={tenant.owner_email} className="size-10 text-sm" />
              <span className="text-callout text-foreground min-w-0 break-all">{tenant.owner_email ?? '-'}</span>
            </div>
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

      {canDelete && <DeleteWorkspaceCard tenant={tenant} />}
    </div>
  );
}
