'use client';

// Console: SaaS billing reconciliation. Items are opened by the worker (a
// webhook event that could not be applied, a provider call still unconfirmed
// after a day, an invoice that could not be issued, a daily provider fetch
// that disagrees with the stored subscription, a workspace using the platform
// Razorpay key for commerce). "Re-fetch from provider" queues the existing
// billing sweep for that workspace (fetch, then apply: safe to repeat); "Mark
// resolved" needs a note. Neither edits a subscription or an intent directly.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Input } from '@/components/ui/input';
import type { PlatformReconciliationItem } from '@/types/platform';
import { errorCode, platformApi } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, keyLabel, StatusMessage, StatusPill,
} from '../../_components/console-ui';

const FILTERS = ['open', 'resolved', 'all'] as const;
type Filter = (typeof FILTERS)[number];
const ERRORS = ['note_required', 'not_found', 'no_provider_subscription', 'billing_not_configured', 'invalid_request'] as const;

function PlatformBillingPageContent() {
  const t = useTranslations('Platform.billing');
  const [filter, setFilter] = useState<Filter>('open');
  const [items, setItems] = useState<PlatformReconciliationItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback((status: Filter, after: string | null = null) => {
    const query = new URLSearchParams({ status, ...(after ? { cursor: after } : {}) });
    return platformApi<{ items: PlatformReconciliationItem[]; nextCursor: string | null }>(`/api/platform/billing/reconciliation?${query}`).then(
      (page) => {
        setFailed(false);
        setItems((prev) => (after && prev ? [...prev, ...page.items] : page.items));
        setCursor(page.nextCursor);
      },
      () => setFailed(true),
    );
  }, []);
  useEffect(() => {
    void load(filter);
  }, [filter, load]);

  const done = async (text: string) => {
    setMessage(text);
    await load(filter);
  };

  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader title={t('title')} description={t('intro')}>
        <SegmentedControl<Filter> aria-label={t('filterLabel')} value={filter} onValueChange={setFilter}
          options={FILTERS.map((f) => ({ value: f, label: t(`filters.${f}`) }))} />
      </ConsolePageHeader>
      {failed && <ConsoleError message={t('loadFailed')} onRetry={() => void load(filter)} />}
      {message && <StatusMessage>{message}</StatusMessage>}
      {items === null && !failed && <CardSkeleton count={3} lines={2} />}
      {items !== null && items.length === 0 && !failed && <ConsoleEmpty icon={CheckCircle2} title={t('empty')} />}
      {items !== null && items.length > 0 && (
        <ul className="flex flex-col gap-3" data-testid="platform-reconciliation">
          {items.map((item) => (
            <ReconciliationRow key={item.id} item={item} onDone={done} onError={(e) => setMessage(t(`errors.${errorCode(e, ERRORS)}`))} />
          ))}
        </ul>
      )}
      {cursor && (
        <div>
          <Button type="button" variant="outline" onClick={() => void load(filter, cursor)}>{t('more')}</Button>
        </div>
      )}
    </div>
  );
}

/** An item's detail as label/value pairs (ids, statuses and amounts only). */
function detailPairs(detail: Record<string, unknown>): [string, string][] {
  const flat = (prefix: string, value: unknown): [string, string][] =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => flat(prefix ? `${prefix}.${k}` : k, v))
      : [[prefix, Array.isArray(value) ? value.join(', ') : String(value)]];
  return flat('', detail);
}

function ReconciliationRow({ item, onDone, onError }: {
  item: PlatformReconciliationItem;
  onDone: (message: string) => Promise<void>;
  onError: (error: unknown) => void;
}) {
  const t = useTranslations('Platform.billing');
  const format = useFormatter();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  async function act(run: () => Promise<unknown>, success: string) {
    setBusy(true);
    try {
      await run();
      await onDone(success);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  }

  const pairs = detailPairs(item.detail);
  return (
    <li className="rounded-group border-border bg-card flex flex-col gap-3 border p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <StatusPill tone={item.status === 'open' ? 'amber' : 'green'}>{t(`status.${item.status}`)}</StatusPill>
        <span className="text-headline text-foreground">{t(`kinds.${item.kind}`)}</span>
        <span className="text-footnote text-muted-foreground ml-auto">
          {t('opened')} <ConsoleDate value={item.openedAt} time />
        </span>
      </div>
      <div className="text-subhead flex flex-wrap items-center gap-x-3 gap-y-1">
        {item.accountId
          ? <Link href={`/platform/tenants/${item.accountId}`} className="text-foreground font-medium hover:underline">{item.accountName ?? item.accountId}</Link>
          : <span className="text-muted-foreground">{t('noWorkspace')}</span>}
        <span className="text-muted-foreground font-mono text-xs break-all">{item.sourceRef}</span>
      </div>
      {pairs.length > 0 && (
        <dl className="bg-card-2 grid gap-x-6 gap-y-1.5 rounded-control px-3 py-2.5 text-xs sm:grid-cols-2">
          {pairs.map(([k, v]) => (
            <div key={k} className="flex min-w-0 gap-2">
              <dt className="text-muted-foreground shrink-0" title={k}>{keyLabel(k)}</dt>
              <dd className="text-foreground min-w-0 font-mono break-all">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {item.status === 'resolved' ? (
        <p className="text-footnote text-muted-foreground">
          {t('resolvedBy', { email: item.resolvedByEmail ?? '-', when: item.resolvedAt ? format.dateTime(new Date(item.resolvedAt), { dateStyle: 'medium', timeStyle: 'short' }) : '-' })}
          {item.resolutionNote && ` · ${item.resolutionNote}`}
        </p>
      ) : (
        <div className="border-border flex flex-wrap items-center gap-2 border-t pt-3">
          <Input aria-label={t('note')} placeholder={t('note')} maxLength={1000} value={note} className="min-w-0 flex-[1_1_16rem] sm:max-w-md" onChange={(e) => setNote(e.target.value)} />
          <Button type="button" disabled={busy || note.trim().length < 3}
            onClick={() => void act(() => platformApi(`/api/platform/billing/reconciliation/${item.id}/resolve`, { body: { note: note.trim() } }), t('resolved'))}>
            {t('resolve')}
          </Button>
          {item.accountId && item.kind !== 'shared_razorpay_key' && (
            <Button type="button" variant="outline" disabled={busy}
              onClick={() => void act(() => platformApi('/api/platform/billing/refetch', { body: { accountId: item.accountId, reason: `reconciliation ${item.id}` } }),
                t('refetchQueued'))}>
              {t('refetch')}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

export default function PlatformBillingPage() {
  return <PlatformPermissionGate permission="billing"><PlatformBillingPageContent /></PlatformPermissionGate>;
}
