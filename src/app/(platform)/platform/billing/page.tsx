'use client';

// Console: SaaS billing reconciliation. Items are opened by the worker (a
// webhook event that could not be applied, a provider call still unconfirmed
// after a day, an invoice that could not be issued, a daily provider fetch
// that disagrees with the stored subscription, a workspace using the platform
// Razorpay key for commerce, or something about the calling balance). "Re-fetch from provider" queues the existing
// billing sweep for that workspace (fetch, then apply: safe to repeat) and
// sends the typed note as its reason (10+ characters); "Mark resolved" needs a
// note. Neither edits a subscription or an intent directly. Items about phone
// numbers (ca3-b) say first what to do, and where the number is, in words.

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Input } from '@/components/ui/input';
import { NO_REFETCH_KINDS, type PlatformReconciliationItem } from '@/types/platform';
import { platformApi, useErrorText } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, keyLabel, NoticeMessage, StatusPill, useDetailValue, type Notice,
} from '../../_components/console-ui';

const FILTERS = ['open', 'resolved', 'all'] as const;
type Filter = (typeof FILTERS)[number];
const ERRORS = ['note_required', 'not_found', 'no_provider_subscription', 'billing_not_configured', 'invalid_request', 'reason_required'] as const;
const REASON_MIN = 10;

function PlatformBillingPageContent() {
  const t = useTranslations('Platform.billing');
  const [filter, setFilter] = useState<Filter>('open');
  const [items, setItems] = useState<PlatformReconciliationItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState<'first' | 'more' | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const [message, setMessage] = useState<Notice>(null);
  const errorText = useErrorText();
  // Only the latest request may write: a slow answer for an earlier filter is dropped.
  const latest = useRef(0);

  const load = useCallback((status: Filter, after: string | null = null) => {
    const ticket = ++latest.current;
    const query = new URLSearchParams({ status, ...(after ? { cursor: after } : {}) });
    return platformApi<{ items: PlatformReconciliationItem[]; nextCursor: string | null }>(`/api/platform/billing/reconciliation?${query}`).then(
      (page) => {
        if (ticket !== latest.current) return;
        setFailed(null);
        setItems((prev) => (after && prev ? [...prev, ...page.items] : page.items));
        setCursor(page.nextCursor);
      },
      () => { if (ticket === latest.current) setFailed(after ? 'more' : 'first'); },
    ).finally(() => { if (ticket === latest.current) setMoreBusy(false); });
  }, []);
  useEffect(() => {
    void load(filter);
  }, [filter, load]);

  function loadMore(after: string) {
    setMoreBusy(true);
    setFailed(null);
    void load(filter, after);
  }

  function changeFilter(next: Filter) {
    setFilter(next);
    setItems(null);
    setCursor(null);
    setFailed(null);
    setMoreBusy(false);
    setMessage(null);
  }

  const done = async (text: string) => {
    setMessage({ text });
    await load(filter);
  };

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.billing">
      <ConsolePageHeader title={t('title')} description={t('intro')}>
        <SegmentedControl<Filter> aria-label={t('filterLabel')} value={filter} onValueChange={changeFilter}
          options={FILTERS.map((f) => ({ value: f, label: t(`filters.${f}`) }))} />
      </ConsolePageHeader>
      {failed === 'first' && <ConsoleError message={t('loadFailed')} onRetry={() => void load(filter)} />}
      <NoticeMessage notice={message} />
      {items === null && !failed && <CardSkeleton count={3} lines={2} />}
      {items !== null && items.length === 0 && !failed && <ConsoleEmpty icon={CheckCircle2} title={t('empty')} />}
      {items !== null && items.length > 0 && (
        <ul className="flex flex-col gap-3" data-testid="platform-reconciliation">
          {items.map((item) => (
            <ReconciliationRow key={item.id} item={item} onDone={done} onError={(e) => setMessage({ text: errorText(e, ERRORS, (code) => t(`errors.${code}`)), error: true })} />
          ))}
        </ul>
      )}
      {failed === 'more' && cursor && <ConsoleError message={t('moreFailed')} onRetry={() => loadMore(cursor)} />}
      {cursor && failed !== 'more' && (
        <div>
          <Button type="button" variant="outline" disabled={moreBusy} aria-busy={moreBusy} onClick={() => loadMore(cursor)}>
            {moreBusy ? t('loadingMore') : t('more')}
          </Button>
        </div>
      )}
    </div>
  );
}

/** An item's detail as key/value pairs (ids, statuses and amounts only; values formatted by useDetailValue). */
function detailPairs(detail: Record<string, unknown>): [string, unknown][] {
  const flat = (prefix: string, value: unknown): [string, unknown][] =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => flat(prefix ? `${prefix}.${k}` : k, v))
      : [[prefix, value]];
  return flat('', detail);
}

const LINE_KINDS: readonly string[] = ['line_left', 'line_rent_unpaid', 'line_provider_mismatch'];

/** What staff do about a phone number. The worker writes to_do into a line_left item and corrects it only with its next check. */
function LineToDo({ item }: { item: PlatformReconciliationItem }) {
  const t = useTranslations('Platform.billing.lineItems');
  const { to_do: toDo, reason, ended_at: endedAt } = item.detail;
  return (
    <div className="flex flex-col gap-1.5" data-testid="line-to-do">
      <p className="text-callout text-foreground font-medium">
        {item.kind === 'line_left' ? (typeof toDo === 'string' ? toDo : t('toDo.left'))
          // The number is right again, or somewhere else, and then a newer item is about that.
          : t(item.kind === 'line_provider_mismatch' && endedAt ? 'toDo.over' : item.kind === 'line_rent_unpaid' ? 'toDo.rent' : reason === 'kyc' ? 'toDo.kyc' : reason === 'busy' ? 'toDo.busy' : 'toDo.number')}
      </p>
      {item.kind === 'line_left' && <p className="text-footnote text-amber-700 dark:text-amber-300">{t('checkFirst')}</p>}
    </div>
  );
}

function ReconciliationRow({ item, onDone, onError }: {
  item: PlatformReconciliationItem;
  onDone: (message: string) => Promise<void>;
  onError: (error: unknown) => void;
}) {
  const t = useTranslations('Platform.billing');
  const format = useFormatter();
  const detailValue = useDetailValue();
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
  const all = Object.fromEntries(pairs);
  const canRefetch = !!item.accountId && !NO_REFETCH_KINDS.includes(item.kind);
  const line = LINE_KINDS.includes(item.kind);
  // Where the number is, in words; anything else about it stays as stored.
  const words = (v: unknown) => (v === 'main_account' ? t('lineItems.places.main_account') : v);
  const placeKey = (k: string, v: unknown) => (line && (k === 'place' || k === 'found') && typeof v === 'string' && t.has(`lineItems.places.${v}`) ? `lineItems.places.${v}` : null);
  // The only item whose resolution changes something: staff confirm that the number is gone (voice/line-check.ts).
  const confirmsGone = item.kind === 'line_left' && item.detail.reason === 'not_found' && item.detail.place === 'not_found' && !item.detail.ended_at;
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
      {line && <LineToDo item={item} />}
      {pairs.length > 0 && (
        <dl className="bg-card-2 grid gap-x-6 gap-y-1.5 rounded-control px-3 py-2.5 text-xs sm:grid-cols-2">
          {pairs.filter(([k]) => !line || k !== 'to_do').map(([k, v]) => (
            <div key={k} className="flex min-w-0 gap-2">
              <dt className="text-muted-foreground shrink-0" title={k}>{keyLabel(k)}</dt>
              <dd className="text-foreground min-w-0 break-all">{placeKey(k, v) ? t(placeKey(k, v)!) : detailValue(k, line && k === 'seen_before' && Array.isArray(v) ? v.map(words) : v, all)}</dd>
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
          <Button type="button" disabled={busy || note.trim().length < 3} aria-describedby={confirmsGone ? `gone-hint-${item.id}` : undefined}
            onClick={() => void act(() => platformApi(`/api/platform/billing/reconciliation/${item.id}/resolve`, { body: { note: note.trim() } }), t('resolved'))}>
            {t('resolve')}
          </Button>
          {canRefetch && (
            <Button type="button" variant="outline" disabled={busy || note.trim().length < REASON_MIN} aria-describedby={`refetch-hint-${item.id}`}
              onClick={() => void act(() => platformApi('/api/platform/billing/refetch', { body: { accountId: item.accountId, reason: note.trim().slice(0, 500) } }),
                t('refetchQueued'))}>
              {t('refetch')}
            </Button>
          )}
          {confirmsGone && <p id={`gone-hint-${item.id}`} className="text-footnote text-muted-foreground basis-full">{t('lineItems.confirmsGone')}</p>}
          {canRefetch && (
            <p id={`refetch-hint-${item.id}`} className="text-footnote text-muted-foreground basis-full">
              {note.trim().length < REASON_MIN ? t('refetchNeedsNote', { count: REASON_MIN - note.trim().length }) : t('refetchNote')}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

export default function PlatformBillingPage() {
  return <PlatformPermissionGate permission="billing"><PlatformBillingPageContent /></PlatformPermissionGate>;
}
