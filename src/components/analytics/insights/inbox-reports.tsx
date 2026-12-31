'use client';

/**
 * Below Analytics > Conversations (backlog 318, behind INBOX_REPORTS_ENABLED): messages that came in outside opening hours, messages
 * sent by kind, inside or outside WhatsApp's 24 hours, charged or free, all by number, and the chats closed without an answer
 * with tick boxes to assign or label them. The parts of every figure add up to it. Both tables download as shown, without
 * phone numbers. The list is loaded, and its tick boxes shown, only for someone who may open chats, and change them.
 *
 * These reports are heavy, so nothing is asked for until the section comes near the window, the list only after the figures and
 * only when they count such chats; the server lets two run at a time and may answer that it is busy (src/lib/analytics/heavy.ts).
 */

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Download, Tag, UserPlus } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { useReport } from '@/components/analytics/shared';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { BulkRequestError, postBulkAction, type BulkAction } from '@/components/inbox/inbox-list-api';
import { LabelDot } from '@/components/inbox/label-picker';
import { useAgentFilter } from '@/components/inbox/use-agent-filter';
import { Skeleton } from '@/components/dashboard/skeleton';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { InlineError } from '@/components/ui/inline-error';
import { useAreaAccess } from '@/hooks/use-area';
import type { InboxReport, NumberFigures, UnansweredChat } from '@/lib/analytics/inbox-reports';
import { INBOX_REPORT_MAX_DAYS, UNANSWERED_LIMIT } from '@/lib/analytics/inbox-reports-config';
import { authFetch } from '@/lib/auth/client';
import { canSendMessages } from '@/lib/auth/roles';
import type { ConversationLabel } from '@/lib/inbox/labels';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { cn } from '@/lib/utils';
import { Block, PageGrid } from '../kit/block';
import { ShareBar } from '../kit/share-bar';
import { BarList, CHART_COLORS } from './charts';
import { useAnalyticsFilters } from './context';
import { downloadCsv } from './csv';
import { usePercent } from './format';
import { Empty, SortableTable, type Column } from './parts';

interface ReportResponse { range: { startDay: string; endDay: string; timezone: string }; inbox: InboxReport }
interface ListResponse { visible: number; rows: UnansweredChat[] }

/** Rows shown before "Show all"; an action on more than these asks first. */
const PREVIEW = 25;
const KINDS = ['team', 'ai', 'automation', 'campaign', 'sequence', 'api', 'phone_app', 'system'] as const;
const REASONS = ['service', 'freeTier', 'exempt', 'entryPoint', 'other'] as const;
const MUTED = 'color-mix(in srgb, var(--muted-foreground) 35%, transparent)';

/** Whether the element with this ref has come near the window; true from then on. */
export function useNear() {
  const [near, setNear] = useState(false);
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (near || !place.current) return;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) setNear(true); }, { rootMargin: '200px' });
    observer.observe(place.current);
    return () => observer.disconnect();
  }, [near]);
  return [near, place] as const;
}

export function InboxReports() {
  const [near, place] = useNear();
  return near ? <InboxReportsBody /> : <div ref={place} className="mt-7" data-support-area="analytics.inbox-reports"><Skeleton className="h-64 w-full" /></div>;
}

export function InboxReportsBody() {
  const t = useTranslations('Analytics.inboxReports');
  const tt = useTranslations('Analytics.insights.team');
  const tc = useTranslations('Analytics.insights.conversations');
  const tn = useTranslations('Analytics.point');
  const tch = useTranslations('Analytics.channel');
  const tk = useTranslations('Analytics.messageLog');
  const tb = useTranslations('Inbox.conversationList');
  const tsp = useTranslations('Analytics.spend');
  const ts = useTranslations('Analytics.sales');
  const ti = useTranslations('Analytics.insights.campaigns.kinds');
  const format = useFormatter();
  const percent = usePercent();
  const { query } = useAnalyticsFilters();
  const { roleFor } = useAreaAccess();
  const chats = roleFor('chats');
  const report = useReport<ReportResponse>('inbox-reports', query, true, true);
  // Counted up after an action, so the list is read again while the old one stays.
  const [read, setRead] = useState(0);
  // The filters the figures on screen belong to: the list follows them, so the two are never asked for together.
  const [shown, setShown] = useState<string | null>(null);
  if (report.data && !report.refreshing && shown !== query) setShown(query);
  const list = useReport<ListResponse>('inbox-reports/unanswered', `${shown}&read=${read}`, chats !== null && shown !== null && !!report.data?.inbox.unanswered, true);
  const [all, setAll] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());

  // A retry helps only while the server is busy.
  const refusal = report.refusal?.code === 'range_too_long' ? <Empty title={t('tooLong', { days: INBOX_REPORT_MAX_DAYS })} />
    : report.refusal?.code === 'busy' ? <InlineError message={t('busy')} onRetry={report.retry} />
      : report.status === 403 && new URLSearchParams(query).has('number') ? <Empty title={t('numberRefused')} /> : null;
  if (refusal) return <div className="mt-7" data-support-area="analytics.inbox-reports"><Block title={t('hoursTitle')}>{refusal}</Block></div>;

  const n = (value: number) => format.number(value);
  const r = report.data?.inbox, range = report.data?.range;
  const state = { loading: report.loading, refreshing: report.refreshing, error: report.error, onRetry: report.retry };
  const note = (...lines: string[]) => <div className="mt-3 grid gap-1 text-xs text-muted-foreground">{lines.map((line) => <p key={line}>{line}</p>)}</div>;
  const file = `${range?.startDay ?? ''} ${range?.endDay ?? ''}`;
  const csvButton = (onClick: () => void, on: boolean) => (
    <Button size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={onClick} disabled={!on}><Download aria-hidden />{tt('exportCsv')}</Button>
  );

  const numberName = (f: NumberFigures) => (f.key === 'hidden' ? t('otherNumbers') : f.key === 'none' ? tsp('noNumber') : f.key === 'other' ? t('otherChannels') : f.label || t('unnamedNumber'));
  const numberColumns: Column<NumberFigures>[] = [
    { key: 'number', label: tsp('number'), sort: (f) => numberName(f).toLowerCase(), cell: (f) => <Bdi>{numberName(f)}</Bdi> },
    ...(['received', 'closed', 'sent', 'resolved', 'unanswered'] as const).map((key): Column<NumberFigures> => ({
      key, label: key === 'sent' ? tt('cols.messages') : key === 'resolved' ? tc('cols.resolved') : t(`cols.${key}`), numeric: true, sort: (f) => f[key], cell: (f) => n(f[key]),
    })),
  ];
  const numbers = r?.numbers ?? [];
  const exportNumbers = () => downloadCsv(`inbox numbers ${file}`, numberColumns.map((c) => c.label),
    numbers.map((f) => [maskPhonesInText(numberName(f)), f.received, f.closed, f.sent, f.resolved, f.unanswered]));

  const rows = r?.unanswered ? list.data?.rows ?? [] : [];
  const listBusy = list.refusal?.code === 'busy';
  // Only what the list still holds: a chat that left it is no longer ticked.
  const ids = rows.filter((row) => selected.has(row.id)).map((row) => row.id);
  const canChange = chats !== null && canSendMessages(chats);
  const channelOf = (row: UnansweredChat) => (row.channel === 'instagram' || row.channel === 'webchat' || row.channel === 'messenger' ? row.channel : 'whatsapp');
  const customer = (row: UnansweredChat) => row.name || row.phone || tn('noName');
  const closedAt = (row: UnansweredChat) => format.dateTime(new Date(row.at), { dateStyle: 'medium', timeStyle: 'short', timeZone: range?.timezone });
  const tick = (id: string, on: boolean) => setSelected((now) => {
    const next = new Set(now);
    if (on) next.add(id); else next.delete(id);
    return next;
  });
  const chatColumns: Column<UnansweredChat>[] = [
    { key: 'customer', label: tk('cols.customer'), sort: (row) => customer(row).toLowerCase(), cell: (row) => (
      <span className="flex min-w-0 items-center gap-1">
        {canChange && <Tick label={tb('selectRow', { name: customer(row) })} checked={selected.has(row.id)} onChange={(on) => tick(row.id, on)} />}
        <ChannelGlyph channel={channelOf(row)} title={tch(channelOf(row))} />
        <Link href={`/inbox?c=${row.id}`} className="ms-1 inline-flex min-w-0 items-center rounded font-medium text-foreground outline-none [overflow-wrap:anywhere] hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
          <Bdi>{customer(row)}</Bdi>
        </Link>
      </span>
    ) },
    { key: 'person', label: t('person'), sort: (row) => (row.person ?? '').toLowerCase(), cell: (row) => (row.person ? <Bdi>{row.person}</Bdi> : ts('unassigned')) },
    { key: 'number', label: tsp('number'), sort: (row) => (row.number ?? '').toLowerCase(), cell: (row) => (row.number ? <Bdi>{row.number}</Bdi> : '–') },
    { key: 'at', label: t('closedAt'), numeric: true, sort: (row) => Date.parse(row.at), cell: closedAt },
  ];
  const exportChats = () => downloadCsv(`closed without an answer ${file}`, chatColumns.map((c) => c.label),
    rows.map((row) => [maskPhonesInText(row.name) || tn('noName'), row.person || ts('unassigned'), maskPhonesInText(row.number) ?? '', closedAt(row)]));

  return (
    <div className="mt-7" data-support-area="analytics.inbox-reports">
      <PageGrid>
        <Block span={6} title={t('hoursTitle')} sub={r && t('hoursSub', { count: r.received.total })} {...state}>
          {r?.received.total ? <ShareBar label={t('hoursTitle')} format={n} parts={[
            { key: 'open', name: t('open'), value: r.received.open, color: CHART_COLORS.primary },
            { key: 'closed', name: t('closed'), value: r.received.closed, color: CHART_COLORS.secondary },
            { key: 'noHours', name: t('noHours'), value: r.received.noHours, color: MUTED },
          ]} /> : <Empty title={t('noneReceived')} />}
          {note(t('hoursNote'))}
        </Block>
        <Block span={6} title={t('kindsTitle')} sub={r && t('kindsSub', { count: r.sent.total })} {...state}>
          {r?.sent.total ? <BarList label={t('kindsTitle')} rows={KINDS.filter((kind) => r.sent.kinds[kind]).map((kind) => ({
            key: kind, name: kind === 'sequence' ? ti('sequenceOne') : kind === 'system' ? t('notices') : tk(`sources.${kind}`), value: r.sent.kinds[kind], text: n(r.sent.kinds[kind]), share: percent(r.sent.kinds[kind], r.sent.total),
          }))} /> : <Empty title={t('noneSent')} />}
          {note(t('awayNote'), t('apiNote'))}
        </Block>
        <Block span={6} title={t('windowTitle')} sub={r && t('whatsappSub', { count: r.whatsapp.total })} {...state}>
          {r?.whatsapp.total ? <ShareBar label={t('windowTitle')} format={n} parts={[
            { key: 'in', name: t('inWindow'), value: r.whatsapp.inWindow, color: CHART_COLORS.primary },
            { key: 'out', name: t('outside'), value: r.whatsapp.outside, color: CHART_COLORS.secondary },
          ]} /> : <Empty title={t('noneSent')} />}
          {note(t('windowNote'))}
        </Block>
        <Block span={6} title={t('priceTitle')} sub={r && t('whatsappSub', { count: r.whatsapp.total })} {...state}>
          {r?.whatsapp.total ? <>
            <ShareBar label={t('priceTitle')} format={n} parts={[
              { key: 'charged', name: tsp('charged'), value: r.whatsapp.charged, color: CHART_COLORS.primary },
              { key: 'free', name: tsp('free'), value: r.whatsapp.free, color: CHART_COLORS.secondary },
              { key: 'notReported', name: t('notReported'), value: r.whatsapp.notReported, color: MUTED },
            ]} />
            {r.whatsapp.free > 0 && (
              <div className="mt-3 border-t border-separator pt-3 text-[13px]">
                <h3 className="font-medium">{t('reasonsTitle')}</h3>
                <ul className="mt-1">
                  {REASONS.filter((reason) => r.whatsapp.reasons[reason]).map((reason) => (
                    <li key={reason} className="flex justify-between gap-4 py-1"><span className="min-w-0">{t(`reasons.${reason}`)}</span><b className="font-semibold tabular-nums">{n(r.whatsapp.reasons[reason])}</b></li>
                  ))}
                </ul>
              </div>
            )}
          </> : <Empty title={t('noneSent')} />}
          {note(t('priceNote'))}
        </Block>
        <Block title={t('numbersTitle')} sub={t('numbersSub')} flush={numbers.length > 0} {...state} tools={csvButton(exportNumbers, numbers.length > 0)}>
          {numbers.length ? <SortableTable caption={t('numbersTitle')} columns={numberColumns} rows={numbers} rowKey={(f) => f.key} initial={{ key: 'received', dir: -1 }} />
            : <Empty title={t('numbersEmpty')} />}
        </Block>
        <Block title={t('unansweredTitle')} sub={r && t('unansweredSub', { count: r.unanswered, resolved: r.resolved })} flush={rows.length > 0}
          loading={report.loading || list.loading} refreshing={report.refreshing || list.refreshing} error={report.error || (list.error && !listBusy)}
          onRetry={() => { if (report.error) report.retry(); if (list.error) list.retry(); }}
          tools={chats !== null && csvButton(exportChats, rows.length > 0)}>
          {chats === null ? <Empty title={t('needsChats')} /> : listBusy ? <InlineError message={t('busy')} onRetry={list.retry} /> : <>
            {canChange && rows.length > 0 && (
              <Actions ids={ids} total={rows.length} onAll={(on) => setSelected(new Set(on ? rows.map((row) => row.id) : []))}
                onDone={() => { setSelected(new Set()); setRead((count) => count + 1); }} />
            )}
            {rows.length ? <SortableTable caption={t('unansweredTitle')} columns={chatColumns} rows={rows} rowKey={(row) => row.id}
              initial={{ key: 'at', dir: -1 }} limit={all ? undefined : PREVIEW} /> : <Empty title={t(r?.unanswered ? 'noneVisible' : 'unansweredEmpty')} />}
            {rows.length > PREVIEW && (
              <button type="button" aria-expanded={all} onClick={() => setAll(!all)}
                className="m-3 rounded-md px-2 py-1 text-[13px] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
                {all ? tc('showFewer') : tc('showAll', { count: rows.length })}
              </button>
            )}
            {rows.length > 0 && (
              <div className="grid gap-1 border-t border-separator px-4 py-3 text-xs text-muted-foreground">
                {!!list.data && list.data.visible > rows.length && <p>{t('newest', { count: UNANSWERED_LIMIT })}</p>}
                {!!r && !!list.data && !list.refreshing && !report.refreshing && list.data.visible < r.unanswered && <p>{t('hidden')}</p>}
                <p>{t('unansweredNote')}{r?.spamLeftOut && ` ${t('spamNote')}`}</p>
              </div>
            )}
          </>}
        </Block>
      </PageGrid>
    </div>
  );
}

/** A tick box with room for a finger around it. */
function Tick({ label, checked, indeterminate, onChange, text }: { label: string; checked: boolean; indeterminate?: boolean; onChange: (on: boolean) => void; text?: string }) {
  return (
    <label className={cn('inline-flex min-h-7 shrink-0 cursor-pointer items-center gap-2 pointer-coarse:min-h-11', !text && '-ms-1.5 min-w-7 justify-center pointer-coarse:-ms-3.5 pointer-coarse:min-w-11')}>
      <Checkbox aria-label={label} checked={checked} indeterminate={indeterminate} onCheckedChange={(on) => onChange(on === true)} />
      {text && <span>{text}</span>}
    </label>
  );
}

/** Assign and label for the ticked chats, by the inbox's own bulk request, which checks each chat again. */
function Actions({ ids, total, onAll, onDone }: { ids: string[]; total: number; onAll: (on: boolean) => void; onDone: () => void }) {
  const tb = useTranslations('Inbox.conversationList');
  const tt = useTranslations('Analytics.insights.team');
  const { members } = useAgentFilter();
  const [labels, setLabels] = useState<ConversationLabel[]>([]);
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState<{ action: BulkAction; label: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    authFetch('/api/inbox/labels', { cache: 'no-store', signal: controller.signal })
      .then(async (res) => { if (res.ok) setLabels(((await res.json()) as { labels?: ConversationLabel[] }).labels ?? []); })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  const run = async (action: BulkAction) => {
    setBusy(true);
    try {
      const result = await postBulkAction(action, { ids });
      toast.success(tb('bulkDone', { count: result.changed }));
      if (result.refusedIds.length) toast.message(tb('bulkRefused', { count: result.refusedIds.length }));
      onDone();
      // The buttons are off now: the keyboard goes on from the tick box beside them.
      box.current?.querySelector<HTMLElement>('[role="checkbox"]')?.focus();
    } catch (error) {
      toast.error(error instanceof BulkRequestError && error.code === 'too_many' ? tb('bulkTooMany', { max: UNANSWERED_LIMIT }) : tb('bulkFailed'));
    } finally {
      setBusy(false);
    }
  };
  // Ticked rows can be out of sight behind "Show all".
  const ask = (action: BulkAction, label: string) => { if (ids.length > PREVIEW) setAsked({ action, label }); else void run(action); };
  const off = busy || ids.length === 0;
  const button = <Button size="sm" variant="outline" className="pointer-coarse:min-h-11" />;
  const every = ids.length === total;
  return (
    <div ref={box} role="group" aria-label={tb('bulkActions')} className="flex flex-wrap items-center gap-2 border-b border-separator px-4 py-2 text-[13px]">
      <span className="me-auto"><Tick label={tb('selectAllLoaded')} text={ids.length ? tb('selectedCount', { count: ids.length }) : tb('selectAllLoaded')} checked={every} indeterminate={ids.length > 0 && !every} onChange={onAll} /></span>
      <div className="flex gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger render={button} disabled={off}><UserPlus aria-hidden />{tb('bulkAssign')}</DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-[60vh] w-56 max-w-[calc(100vw-2rem)]">
            {members.map((member) => (
              <DropdownMenuItem key={member.id} onClick={() => ask({ type: 'assign', agentId: member.id }, tb('bulkAssign'))}>
                <span className="truncate"><Bdi>{member.name || tt('unnamed')}</Bdi></span>
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => ask({ type: 'assign', agentId: null }, tb('bulkUnassign'))}>{tb('bulkUnassign')}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger render={button} disabled={off || !labels.length}><Tag aria-hidden />{tb('bulkLabel')}</DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-h-[60vh] w-56 max-w-[calc(100vw-2rem)]">
            {labels.map((label) => (
              <DropdownMenuItem key={label.id} onClick={() => ask({ type: 'label', labelId: label.id }, tb('bulkLabel'))}>
                <LabelDot color={label.color} /><span className="truncate"><Bdi>{label.name}</Bdi></span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <ConfirmDialog open={asked !== null} onOpenChange={(open) => { if (!open) setAsked(null); }}
        title={asked ? tb('bulkConfirmTitle', { action: asked.label, count: ids.length }) : ''} confirmLabel={asked?.label}
        onConfirm={async () => { if (asked) await run(asked.action); }} />
    </div>
  );
}
