'use client';

/**
 * Analytics > Message log (v1.3-n, behind MESSAGE_LOG_ENABLED): every outgoing message in the range,
 * newest first, with who or what sent it, its status, why it failed and Meta's price category. Filters
 * by source, status and one exact phone number (not offered to members who see masked numbers); more rows
 * load on request. Admins can have the same list built as a CSV file, with message text only when they
 * tick it. Message text is never on the page. Reached from the Overview and by URL.
 */

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { AreaLink } from '@/components/auth/area-link';
import { Button, buttonVariants } from '@/components/ui/button';
import { useFeature } from '@/hooks/use-feature';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { NONE, filterTrigger } from '@/components/analytics/range-picker';
import { Block } from '@/components/analytics/kit/block';
import { ShareBar, type SharePart } from '@/components/analytics/kit/share-bar';
import { CHART_COLORS } from './charts';
import { authFetch } from '@/lib/auth/client';
import { conversationChannelOf } from '@/lib/inbox/inbox-scope';
import { cn } from '@/lib/utils';
import { MESSAGE_LOG_SOURCES, MESSAGE_LOG_STATUSES, type MessageLogSource, type MessageLogStatus } from '@/lib/reports/message-log-config';
import type { MessageLogItem } from '@/lib/reports/message-log';
import type { MessageLogExportRun } from '@/lib/reports/message-log-request';
import { useAnalyticsFilters } from './context';
import { Empty } from './parts';

interface LogResponse {
  range: { preset?: string; startDay: string; endDay: string; days: number; timezone: string };
  messages: MessageLogItem[];
  next_cursor: string | null;
  masked: boolean;
  canExport: boolean;
}

export interface LogFilters { source: MessageLogSource | ''; status: MessageLogStatus | ''; phone: string }
const NO_FILTERS: LogFilters = { source: '', status: '', phone: '' };

/** The list's query: the shared filters plus the page's own. */
export function logQuery(shared: string, filters: LogFilters): string {
  const params = new URLSearchParams(shared);
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  return params.toString();
}

/** The export request for the list shown: the same filters, and the text choice. */
export function exportBody(query: string, includeText: boolean): Record<string, string | boolean> {
  return { ...Object.fromEntries(new URLSearchParams(query)), include_text: includeText };
}

/** The next page after the rows shown, without repeating one. */
export function appendPage(shown: MessageLogItem[], next: MessageLogItem[]): MessageLogItem[] {
  const ids = new Set(shown.map((m) => m.id));
  return [...shown, ...next.filter((m) => !ids.has(m.id))];
}

export const isPhoneSearch = (value: string): boolean => /^\+?[\d\s().-]{1,32}$/.test(value) && /\d/.test(value);

interface Page { data: LogResponse | null; tooLong: boolean }
interface Loaded extends Page { query: string }

async function fetchPage(query: string, cursor?: string, signal?: AbortSignal): Promise<Page> {
  const url = `/api/analytics/message-log?${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
  const res = await authFetch(url, { cache: 'no-store', signal });
  if (res.ok) return { data: (await res.json()) as LogResponse, tooLong: false };
  const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
  return { data: null, tooLong: body?.code === 'range_too_long' };
}

export function MessageLogTab() {
  const { query: shared, setShown } = useAnalyticsFilters();
  const mayExport = useFeature('contacts.export');
  const [filters, setFilters] = useState<LogFilters>(NO_FILTERS);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [more, setMore] = useState<'idle' | 'loading' | 'failed'>('idle');
  const query = logQuery(shared, filters);

  useEffect(() => {
    const controller = new AbortController();
    fetchPage(query, undefined, controller.signal)
      .then((page) => { if (!controller.signal.aborted) { setLoaded({ query, ...page }); setMore('idle'); } })
      .catch(() => { if (!controller.signal.aborted) setLoaded({ query, data: null, tooLong: false }); });
    return () => controller.abort();
  }, [query, attempt]);

  const current = loaded?.query === query ? loaded : null;
  // While new filters load, the last good list stays, dimmed; a failure or a refusal never shows it.
  const refreshing = !current && Boolean(loaded?.data);
  const data = (current ?? loaded)?.data ?? null;
  const range = data?.range;
  useEffect(() => {
    if (range) setShown({ range, previousRange: null });
  }, [range, setShown]);

  const loadMore = async () => {
    // The kept list's cursor belongs to the earlier filters.
    if (refreshing || !data?.next_cursor) return;
    setMore('loading');
    const page = await fetchPage(query, data.next_cursor).catch(() => null);
    const next = page?.data;
    if (!next) { setMore('failed'); return; }
    setLoaded((now) => (now?.query === query && now.data
      ? { ...now, data: { ...now.data, messages: appendPage(now.data.messages, next.messages), next_cursor: next.next_cursor } } : now));
    setMore('idle');
  };

  return (
    <MessageLogView
      messages={data?.messages ?? null} timeZone={range?.timezone} hasMore={Boolean(data?.next_cursor)} more={more} onMore={() => void loadMore()}
      loading={!current && !refreshing} refreshing={refreshing} error={Boolean(current && !data)} tooLong={current?.tooLong ?? false}
      onRetry={() => { setLoaded(null); setAttempt((n) => n + 1); }}
      masked={data?.masked ?? false} filters={filters} onFilters={setFilters}
      exports={data?.canExport && mayExport ? <MessageLogExports query={query} /> : null} />
  );
}

/** The page body for a loaded (or loading) list. */
export function MessageLogView({ messages, timeZone, hasMore, more, onMore, loading, refreshing = false, error, tooLong, onRetry, masked, filters, onFilters, exports }: {
  messages: MessageLogItem[] | null;
  timeZone?: string;
  hasMore: boolean;
  more: 'idle' | 'loading' | 'failed';
  onMore: () => void;
  loading: boolean;
  /** The list shown belongs to the filters before the current ones. */
  refreshing?: boolean;
  error: boolean;
  /** The shared range is over the log's 90 days. */
  tooLong: boolean;
  onRetry: () => void;
  masked: boolean;
  filters: LogFilters;
  onFilters: (filters: LogFilters) => void;
  exports?: React.ReactNode;
}) {
  const t = useTranslations('Analytics.messageLog');
  return (
    <div className="space-y-4" data-support-area="analytics.message-log">
      <Filters filters={filters} onChange={onFilters} masked={masked} />
      {!tooLong && !error && !loading && Boolean(messages?.length) && <LoadedSplit rows={messages!} refreshing={refreshing} />}
      <Block title={t('title')} loading={loading} refreshing={refreshing} error={error && !tooLong} onRetry={onRetry} flush={!tooLong && Boolean(messages?.length)}>
        {tooLong ? <Empty title={t('rangeTooLong')} /> : (
          <div className="flex flex-col gap-3.5">
            {messages?.length ? <LogTable rows={messages} timeZone={timeZone} />
              : hasMore ? <Empty title={t('emptySoFar')} text={t('emptySoFarHint')} /> : <Empty title={t('empty')} text={t('emptyHint')} />}
            {more === 'failed' && <p role="alert" className="text-center text-xs text-destructive">{t('loadFailed')}</p>}
            {hasMore && (
              <Button type="button" variant="outline" className={cn('self-center', messages?.length && 'mb-4')} onClick={onMore} disabled={refreshing || more === 'loading'}>
                {more === 'loading' && <Loader2 className="animate-spin" aria-hidden />}{t('loadMore')}
              </Button>
            )}
          </div>
        )}
      </Block>
      {exports}
      <p className="text-xs text-muted-foreground">{t('campaignNote')}</p>
    </div>
  );
}

/** What became of the rows already loaded: counted here, so it asks the server for nothing. */
function LoadedSplit({ rows, refreshing }: { rows: MessageLogItem[]; refreshing: boolean }) {
  const t = useTranslations('Analytics.messageLog');
  const format = useFormatter();
  const count = (...statuses: MessageLogStatus[]) => rows.filter((m) => statuses.includes(m.status)).length;
  const part = (key: MessageLogStatus, color: string): SharePart => ({ key, name: t(`statuses.${key}`), value: count(key), color });
  // In the order a message goes through them; a state nobody is in is left out.
  const parts = [
    part('sent', CHART_COLORS.secondary),
    part('delivered', 'color-mix(in srgb, var(--primary) 55%, transparent)'),
    part('read', CHART_COLORS.primary),
    part('failed', CHART_COLORS.bad),
    { key: 'other', name: t('otherStatus'), value: count('sending', 'unknown'), color: 'color-mix(in srgb, var(--muted-foreground) 35%, transparent)' },
  ].filter((p) => p.value > 0);
  const title = t('loadedSplit', { count: rows.length });
  return (
    <Block title={title} refreshing={refreshing}>
      <ShareBar label={title} parts={parts} format={(v) => format.number(v)} />
    </Block>
  );
}

function Filters({ filters, onChange, masked }: { filters: LogFilters; onChange: (filters: LogFilters) => void; masked: boolean }) {
  const t = useTranslations('Analytics.messageLog');
  const [phone, setPhone] = useState(filters.phone);
  const [invalid, setInvalid] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = phone.trim();
    const bad = value !== '' && !isPhoneSearch(value);
    setInvalid(bad);
    if (!bad) onChange({ ...filters, phone: value });
  };
  return (
    <div className="flex flex-wrap items-start gap-2">
      <Select value={filters.source || NONE} onValueChange={(v) => onChange({ ...filters, source: !v || v === NONE ? '' : (v as MessageLogSource) })}>
        <SelectTrigger aria-label={t('filters.source')} className={`${filterTrigger} max-sm:w-full`}>
          <SelectValue>{(v: string) => (v === NONE ? t('filters.allSources') : t(`sources.${v as MessageLogSource}`))}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>{t('filters.allSources')}</SelectItem>
          {MESSAGE_LOG_SOURCES.map((s) => <SelectItem key={s} value={s}>{t(`sources.${s}`)}</SelectItem>)}
        </SelectContent>
      </Select>
      <Select value={filters.status || NONE} onValueChange={(v) => onChange({ ...filters, status: !v || v === NONE ? '' : (v as MessageLogStatus) })}>
        <SelectTrigger aria-label={t('filters.status')} className={`${filterTrigger} max-sm:w-full`}>
          <SelectValue>{(v: string) => (v === NONE ? t('filters.allStatuses') : t(`statuses.${v as MessageLogStatus}`))}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>{t('filters.allStatuses')}</SelectItem>
          {MESSAGE_LOG_STATUSES.map((s) => <SelectItem key={s} value={s}>{t(`statuses.${s}`)}</SelectItem>)}
        </SelectContent>
      </Select>
      {!masked && (
        <form onSubmit={submit} className="flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full" role="search">
          <Input type="tel" inputMode="tel" value={phone} maxLength={32} aria-label={t('filters.phone')} placeholder={t('filters.phone')}
            aria-invalid={invalid} onChange={(e) => { setPhone(e.target.value); setInvalid(false); }} className="min-h-11 w-56 max-sm:w-auto max-sm:min-w-0 max-sm:flex-1 sm:min-h-9 pointer-coarse:min-h-11" />
          <Button type="submit" variant="outline" className="min-h-11 sm:min-h-9">{t('filters.search')}</Button>
          <small role={invalid ? 'alert' : undefined} className={`text-xs ${invalid ? 'text-destructive' : 'text-muted-foreground'}`}>{t('filters.phoneHint')}</small>
        </form>
      )}
    </div>
  );
}

const COLS = ['time', 'customer', 'channel', 'number', 'source', 'type', 'status', 'reason', 'price'] as const;
const TYPES = ['text', 'image', 'document', 'audio', 'video', 'location', 'template', 'interactive'] as const;
/** Meta's category names folded onto the ones a customer knows. */
const PRICES: Record<string, 'marketing' | 'utility' | 'authentication' | 'service'> = {
  marketing: 'marketing', marketing_lite: 'marketing', utility: 'utility', service: 'service',
  authentication: 'authentication', authentication_international: 'authentication',
};
const statusClass: Record<MessageLogStatus, string> = {
  sending: 'bg-muted text-muted-foreground', sent: 'bg-muted text-foreground',
  delivered: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400', read: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  failed: 'bg-destructive/10 text-destructive', unknown: 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
};

function LogTable({ rows, timeZone }: { rows: MessageLogItem[]; timeZone?: string }) {
  const t = useTranslations('Analytics.messageLog');
  const tc = useTranslations('Analytics.channel');
  const tr = useTranslations('FailureReasons.reasons');
  const format = useFormatter();
  const typeOf = (m: MessageLogItem) => t(`types.${(TYPES as readonly string[]).includes(m.type) ? (m.type as (typeof TYPES)[number]) : 'other'}`);
  const priceOf = (m: MessageLogItem) => {
    if (!m.pricing) return t('price.none');
    const known = PRICES[m.pricing.category];
    const name = known ? t(`price.${known}`) : m.pricing.category;
    return m.pricing.billable === false ? `${name} · ${t('price.free')}` : name;
  };
  // On a phone each message is a small stack: the customer and the status on top, then a labelled line for the rest.
  const cell = 'px-3.5 py-2.5 text-start align-top max-sm:p-0';
  const line = 'max-sm:order-3 max-sm:col-span-2 max-sm:flex max-sm:justify-between max-sm:gap-4 max-sm:py-0.5 max-sm:text-end max-sm:text-[13px] max-sm:before:shrink-0 max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)]';
  return (
    <div className="overflow-x-auto">
      <table role="table" className="w-full text-sm max-sm:block sm:min-w-[64rem]">
        <caption className="sr-only">{t('title')}</caption>
        <thead role="rowgroup" className="max-sm:sr-only">
          <tr role="row" className="bg-muted text-xs text-muted-foreground">
            {COLS.map((c) => <th key={c} role="columnheader" scope="col" className="px-3.5 py-2 text-start font-semibold whitespace-nowrap">{t(`cols.${c}`)}</th>)}
          </tr>
        </thead>
        <tbody role="rowgroup" className="max-sm:block">
          {rows.map((m) => {
            const sender = m.source === 'team' ? m.sender_name : m.source === 'campaign' ? m.campaign?.name : null;
            const channel = conversationChannelOf(m);
            return (
              <tr key={m.id} role="row" className="border-t border-border transition-colors duration-150 hover:bg-muted/50 max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-x-3 max-sm:px-4 max-sm:py-3 max-sm:first:border-t-0">
                <td role="cell" data-label={t('cols.time')} className={cn(cell, line, 'whitespace-nowrap tabular-nums')}>{format.dateTime(new Date(m.at), { dateStyle: 'medium', timeStyle: 'short', timeZone })}</td>
                <td role="cell" className={cn(cell, 'max-sm:order-1 max-sm:pb-1')}>
                  <AreaLink href={`/inbox?c=${m.conversation_id}`} title={t('openChat')}
                    className="font-semibold text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50">
                    {m.contact.name ?? m.contact.phone ?? t('openChat')}
                  </AreaLink>
                  {m.contact.name && m.contact.phone && <small dir="ltr" className="block text-start text-xs whitespace-nowrap text-muted-foreground tabular-nums">{m.contact.phone}</small>}
                </td>
                <td role="cell" data-label={t('cols.channel')} className={cn(cell, line)}>{tc(channel)}</td>
                <td role="cell" data-label={t('cols.number')} className={cn(cell, line, !m.number?.label && 'max-sm:hidden')}>{m.number?.label || '–'}</td>
                <td role="cell" data-label={t('cols.source')} className={cn(cell, line)}>
                  <span className="min-w-0">
                    {t(`sources.${m.source}`)}
                    {sender && <small className="block text-xs text-muted-foreground">{sender}</small>}
                  </span>
                </td>
                <td role="cell" data-label={t('cols.type')} className={cn(cell, line)}>
                  <span className="min-w-0">
                    {typeOf(m)}
                    {m.template_name && <small className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">{m.template_name}</small>}
                  </span>
                </td>
                <td role="cell" className={cn(cell, 'max-sm:order-2')}>
                  <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${statusClass[m.status]}`}>{t(`statuses.${m.status}`)}</span>
                </td>
                <td role="cell" data-label={t('cols.reason')} className={cn(cell, line, !m.failure && 'max-sm:hidden')}>{m.failure ? <span title={tr(`${m.failure.reason}.advice`)}>{tr(`${m.failure.reason}.title`)}</span> : '–'}</td>
                <td role="cell" data-label={t('cols.price')} className={cn(cell, line, !m.pricing && 'max-sm:hidden')}>{priceOf(m)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const building = (run: MessageLogExportRun) => run.status === 'queued' || run.status === 'running';

/** Admins: ask for the list as a file, and the recent files. Without the plan or permission, asking shows why. */
function MessageLogExports({ query }: { query: string }) {
  const [runs, setRuns] = useState<MessageLogExportRun[] | null>(null);
  const [open, setOpen] = useState(false);
  const load = useCallback(async (signal?: AbortSignal) => {
    const res = await authFetch('/api/analytics/message-log/export', { cache: 'no-store', signal }).catch(() => null);
    if (res?.ok && !signal?.aborted) setRuns(((await res.json()) as { exports: MessageLogExportRun[] }).exports);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set after the request answers
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  const pending = runs?.some(building) ?? false;
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => void load(), 5_000);
    return () => clearInterval(timer);
  }, [pending, load]);
  return (
    <>
      <ExportsCard runs={runs ?? []} onNew={() => setOpen(true)} />
      {open && <ExportDialog query={query} onClose={() => setOpen(false)} onQueued={() => void load()} />}
    </>
  );
}

/** The export button and the recent files. */
export function ExportsCard({ runs, onNew }: { runs: MessageLogExportRun[]; onNew: () => void }) {
  const t = useTranslations('Analytics.messageLog.export');
  const format = useFormatter();
  const when = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <Block title={t('yourExports')} flush={runs.length > 0} tools={<Button size="sm" variant="outline" onClick={onNew}><Download aria-hidden />{t('button')}</Button>}>
      {runs.length === 0 ? <p className="text-sm text-muted-foreground">{t('none')}</p> : (
        <ul className="divide-y divide-separator text-sm">
          {runs.map((run) => (
            <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
              <span className="min-w-0">
                {when(run.created_at)}
                <small className="block text-xs text-muted-foreground">
                  {[
                    run.row_count !== null && t('rows', { count: run.row_count }), run.truncated && t('truncated'),
                    run.include_text && t('withText'), run.status === 'ready' && t('expires', { date: when(run.expires_at) }),
                  ].filter(Boolean).join(' · ')}
                </small>
              </span>
              {run.status === 'ready' ? (
                <a href={`/api/analytics/reports/${run.id}/download`} download className={buttonVariants({ size: 'sm', variant: 'outline' })}>
                  <Download aria-hidden />{t('download')}
                </a>
              ) : building(run) ? (
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden />{t('preparing')}</span>
              ) : <span className="text-xs text-muted-foreground">{t(run.status === 'expired' ? 'expired' : 'failed')}</span>}
            </li>
          ))}
        </ul>
      )}
    </Block>
  );
}

function ExportDialog({ query, onClose, onQueued }: { query: string; onClose: () => void; onQueued: () => void }) {
  const t = useTranslations('Analytics.messageLog.export');
  const [includeText, setIncludeText] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setBusy(true);
    setError(null);
    const res = await authFetch('/api/analytics/message-log/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(exportBody(query, includeText)),
    }).catch(() => null);
    if (res?.ok) {
      onQueued();
      onClose();
      return;
    }
    const body = (await res?.json().catch(() => null)) as { error?: unknown } | null | undefined;
    setError(typeof body?.error === 'string' ? body.error : t('startFailed'));
    setBusy(false);
  };
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <ExportTextOption checked={includeText} onChange={setIncludeText} />
        {error && <p role="alert" className="text-xs font-medium text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>{t('cancel')}</Button>
          <Button type="button" onClick={() => void start()} disabled={busy}>{busy && <Loader2 className="animate-spin" aria-hidden />}{t('start')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ExportTextOption({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  const t = useTranslations('Analytics.messageLog.export');
  return (
    <label className="flex cursor-pointer items-start gap-2.5 text-sm">
      <Checkbox checked={checked} onCheckedChange={(next) => onChange(next === true)} className="mt-0.5" />
      <span>
        {t('includeText')}
        <small className="block text-xs text-muted-foreground">{t('includeTextHint')}</small>
      </span>
    </label>
  );
}
