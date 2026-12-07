'use client';

// Console: the caller's own support requests and grants. While a grant is
// approved and unexpired, "View diagnostics" loads statuses, counts and error
// codes for that one workspace (logged as support.viewed in both trails).
// Requests are made from a workspace's page.

import { Fragment, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { LifeBuoy } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import type { PlatformSupportGrant, SupportDiagnostics } from '@/types/platform';
import { platformApi, useErrorText } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, DetailsRow, grantTone, keyLabel, NoticeMessage,
  StatusPill, TableSkeleton, Td, Th, Tr, useEnumLabel, usePlanLabel, widestHide, type DetailItem, type Notice,
} from '../../_components/console-ui';

function PlatformSupportPageContent() {
  const t = useTranslations('Platform.support');
  const [grants, setGrants] = useState<PlatformSupportGrant[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<{ grantId: string; data: SupportDiagnostics } | null>(null);
  const [message, setMessage] = useState<Notice>(null);
  const errorText = useErrorText();

  const load = useCallback(
    () => platformApi<{ grants: PlatformSupportGrant[] }>('/api/platform/support').then((r) => setGrants(r.grants), () => setFailed(true)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  async function view(grantId: string) {
    setMessage(null);
    try {
      const { diagnostics } = await platformApi<{ diagnostics: SupportDiagnostics }>(`/api/platform/support/${grantId}/diagnostics`);
      setOpen({ grantId, data: diagnostics });
    } catch (error) {
      setOpen(null);
      setMessage({ text: errorText(error, ['grant_not_active'], (code) => t(`errors.${code}`)), error: true });
      await load();
    }
  }

  // The server already reports an approved grant past its window as 'expired'.
  const active = (g: PlatformSupportGrant) => g.status === 'approved';
  const openName = open ? grants?.find((g) => g.id === open.grantId)?.accountName : null;
  return (
    <div className="flex flex-col gap-6" data-support-area="platform.support">
      <ConsolePageHeader title={t('title')} description={t('intro')} />
      {failed && <ConsoleError message={t('loadFailed')} onRetry={() => { setFailed(false); void load(); }} />}
      {grants === null && !failed && <TableSkeleton columns={4} rows={3} />}
      {grants !== null && grants.length === 0 && <ConsoleEmpty icon={LifeBuoy} title={t('empty')} body={t('emptyHelp')} />}
      {grants !== null && grants.length > 0 && (
        <ConsoleTable label={t('title')}>
          <thead>
            <tr>
              <Th>{t('columns.workspace')}</Th>
              <Th>{t('columns.status')}</Th>
              <Th hide="2xl">{t('columns.requested')}</Th>
              <Th hide="xl">{t('columns.ends')}</Th>
              <Th><span className="sr-only">{t('columns.actions')}</span></Th>
            </tr>
          </thead>
          <tbody>
            {grants.map((g) => {
              const details: DetailItem[] = [
                [t('columns.ends'), <ConsoleDate key="e" value={g.expiresAt} time />, 'xl'],
                [t('columns.requested'), <ConsoleDate key="r" value={g.requestedAt} time />, '2xl'],
              ];
              return (
              <Fragment key={g.id}>
              <Tr joined={widestHide(details)}>
                <Td><Link href={`/platform/tenants/${g.accountId}`} className="text-foreground font-medium hover:underline">{g.accountName}</Link></Td>
                <Td><StatusPill tone={grantTone(g.status)}>{t(`status.${g.status}`)}</StatusPill></Td>
                <Td hide="2xl" className="text-muted-foreground"><ConsoleDate value={g.requestedAt} time /></Td>
                <Td hide="xl" className="text-muted-foreground"><ConsoleDate value={g.expiresAt} time /></Td>
                <Td align="right">
                  {active(g) && (
                    <Button type="button" size="sm" variant={open?.grantId === g.id ? 'secondary' : 'outline'} onClick={() => void view(g.id)}>
                      {t('viewDiagnostics')}
                    </Button>
                  )}
                </Td>
              </Tr>
              <DetailsRow colSpan={5} items={details} />
              </Fragment>
              );
            })}
          </tbody>
        </ConsoleTable>
      )}
      <NoticeMessage notice={message} />
      {open && <Diagnostics data={open.data} name={openName ?? null} />}
    </div>
  );
}

function Pairs({ record }: { record: Record<string, number> | null | undefined }) {
  const entries = Object.entries(record ?? {});
  if (entries.length === 0) return <span className="text-muted-foreground">-</span>;
  return (
    <span className="flex flex-wrap gap-1.5">
      {entries.map(([k, v]) => (
        <span key={k} className="bg-card-2 border-border inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs">
          <span className="text-muted-foreground">{keyLabel(k)}</span><span className="text-foreground font-medium tabular-nums">{v}</span>
        </span>
      ))}
    </span>
  );
}

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="text-footnote text-muted-foreground font-semibold tracking-wide uppercase">{title}</h3>
      {children}
    </section>
  );
}

function Diagnostics({ data, name }: { data: SupportDiagnostics; name: string | null }) {
  const t = useTranslations('Platform.support.diagnostics');
  const tSub = useTranslations('Platform.subscription');
  const tTenant = useTranslations('Platform.tenant');
  const planLabel = usePlanLabel();
  const label = useEnumLabel();
  const sub = data.subscription;
  const line = 'text-callout text-foreground flex flex-wrap items-center gap-x-2 gap-y-1';
  const status = (key: string, name: string, value: string, error?: string | null) => (
    <li key={key} className={line}>
      <span className="font-medium">{name}</span>
      <StatusPill tone={error ? 'red' : 'neutral'}>{label('status', value)}</StatusPill>
      {error && <span className="text-muted-foreground font-mono text-xs">{error}</span>}
    </li>
  );
  return (
    <ConsoleSection title={name ? t('titleFor', { name }) : t('title')}>
      <div className="grid gap-6 lg:grid-cols-2">
        <Block title={t('subscription')}>
          <p className={line}>
            {sub ? `${planLabel(sub.plan_id)} · ${tSub.has(`statuses.${sub.status}`) ? tSub(`statuses.${sub.status}`) : keyLabel(sub.status)}` : t('none')}
            {data.lifecycle && ` · ${tTenant(`lifecycle.${data.lifecycle.status}`)}${data.lifecycle.block_manual ? ` · ${t('manualBlocked')}` : ''}`}
          </p>
          <p className="text-footnote text-muted-foreground mt-1">{t('usage')}</p>
          <Pairs record={data.usage} />
        </Block>
        <Block title={t('numbers')}>
          {data.whatsapp_numbers.length === 0 ? <p className="text-callout text-muted-foreground">{t('none')}</p> : (
            <ul className="flex flex-col gap-1.5">
              {data.whatsapp_numbers.map((n) => (
                <li key={n.id} className={line}>
                  <StatusPill tone={n.health_error_at ? 'red' : 'neutral'}>{label('status', n.status)}</StatusPill>
                  <span className="text-muted-foreground">
                    {label('quality', n.quality_rating)} · {label('tier', n.messaging_limit_tier)} · {n.has_token ? t('token') : t('noToken')}
                  </span>
                  {n.health_error_at && <span className="text-destructive text-xs">{t('healthError')}</span>}
                </li>
              ))}
            </ul>
          )}
        </Block>
        <Block title={t('integrations')}>
          <ul className="flex flex-col gap-1.5">
            {data.integrations.instagram.map((x, i) => status(`ig${i}`, 'Instagram', x.status, x.last_error_code))}
            {data.integrations.meta_ads.map((x, i) => status(`ma${i}`, 'Meta Ads', x.status, x.last_error_code))}
            {data.integrations.meetings.map((x, i) => status(`mt${i}`, keyLabel(x.provider), x.status, x.last_error_code))}
            {data.integrations.courier.map((x, i) => status(`co${i}`, keyLabel(x.provider), x.status, x.last_error_code))}
            <li className="text-callout text-muted-foreground">
              Shopify {data.integrations.shopify} · WooCommerce {data.integrations.woocommerce} · Razorpay {data.integrations.razorpay_commerce.length}
            </li>
          </ul>
        </Block>
        <Block title={t('jobs')}>
          {data.failed_jobs.length === 0 ? <p className="text-callout text-muted-foreground">{t('none')}</p> : (
            <ul className="flex flex-col gap-1">
              {data.failed_jobs.map((j) => (
                <li key={j.type} className={line}><span title={j.type}>{keyLabel(j.type)}</span><span className="tabular-nums">{j.count}</span></li>
              ))}
            </ul>
          )}
          <p className="text-footnote text-muted-foreground mt-1">{t('outbound')}</p>
          <Pairs record={data.outbound_intents} />
          <p className="text-footnote text-muted-foreground mt-1">{t('billingIntents')}</p>
          <Pairs record={data.billing_intents} />
          <p className="text-callout text-foreground mt-1">
            {t('exceptions', { payments: data.open_payment_exceptions, reconciliation: data.open_reconciliation_items })}
          </p>
        </Block>
      </div>
    </ConsoleSection>
  );
}

export default function PlatformSupportPage() {
  return <PlatformPermissionGate permission="support"><PlatformSupportPageContent /></PlatformPermissionGate>;
}
