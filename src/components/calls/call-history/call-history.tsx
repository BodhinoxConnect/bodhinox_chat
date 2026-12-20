'use client';

/**
 * /inbox/calls (v2.0-d, behind WHATSAPP_CALLING_ENABLED): every WhatsApp call the member may see, newest first, with
 * All / Missed / Incoming / Outgoing tabs (Missed lists the calls nobody returned first), number, teammate and date
 * filters, and a CSV export for admins. Reached from the phone icon above the conversation list.
 */

import { Fragment, useEffect, useState } from 'react';
import Link from 'next/link';
import { ChevronLeft, Download, Phone, ShieldCheck } from 'lucide-react';
import { useLocale, useNow, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { saveBlob } from '@/components/analytics/insights/csv';
import { memberLabel, useMembers } from '@/components/appointments/shared';
import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { Button, buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { hasMinRole } from '@/lib/auth/roles';
import type { CallListItem, CallTab } from '@/lib/calls/call-list';
import { ALL_INBOXES_PATH } from '@/lib/channels/routes';
import { callingOutboundPublicEnabled } from '@/lib/whatsapp/calling/flag';
import { conversationInboxPath } from '@/lib/inbox/inbox-scope';
import { dayInZone } from '@/lib/time/workspace-time';
import { cn } from '@/lib/utils';
import { appendCalls, callsQuery, datesValid, fetchCallPage, fetchCallsExport, NO_FILTERS, type CallFilters } from './call-api';
import { CallRow } from './call-row';

const TABS: CallTab[] = ['all', 'missed', 'incoming', 'outgoing'];
/** Select value standing for "all" (base-ui Select has no clean empty value). */
const ALL = '__all';
/** A toolbar button that is a round icon (like the ... button) until the screen is wide enough for its words. */
const ICON_UNTIL_WIDE = 'size-11 px-0 sm:size-9 2xl:h-9 2xl:w-auto 2xl:px-3.5';

interface Option { id: string; label: string }

/** What is loaded, and for which query: a result of other filters is never shown as this one's. */
interface Loaded { query: string; calls: CallListItem[]; cursor: string | null; failed: boolean }

export function CallHistory() {
  const { accountRole } = useAuth();
  const { timeZone } = useWorkspaceTime();
  const { data: channels } = useWorkspaceChannels();
  const { numbers } = useWhatsAppNumbers();
  const members = useMembers();
  const t = useTranslations('Calls.history');
  const tNumbers = useTranslations('whatsappNumbers');
  const [filters, setFilters] = useState<CallFilters>(NO_FILTERS);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState(false);
  const query = datesValid(filters) ? callsQuery(filters, timeZone) : null;

  useEffect(() => {
    if (query === null) return;
    let cancelled = false;
    fetchCallPage(authFetch, query, null)
      .then((page) => { if (!cancelled) setLoaded({ query, calls: page.calls, cursor: page.next_cursor, failed: false }); })
      .catch(() => { if (!cancelled) setLoaded({ query, calls: [], cursor: null, failed: true }); });
    return () => { cancelled = true; };
  }, [query, attempt]);

  const current = loaded && loaded.query === query ? loaded : null;

  const loadMore = async () => {
    if (!current?.cursor) return;
    setLoadingMore(true);
    try {
      const page = await fetchCallPage(authFetch, current.query, current.cursor);
      setLoaded((now) => (now === current ? { ...now, calls: appendCalls(now.calls, page.calls), cursor: page.next_cursor } : now));
    } catch {
      toast.error(t('failed'));
    } finally {
      setLoadingMore(false);
    }
  };

  const exportCalls = async () => {
    if (query === null) return;
    setExporting(true);
    const file = await fetchCallsExport(authFetch, query);
    setExporting(false);
    if (typeof file === 'string') toast.error(t(file));
    else saveBlob(file, `calls-${dayInZone(new Date(), timeZone)}.csv`);
  };

  return (
    <CallHistoryView
      filters={filters}
      onFilters={(change) => setFilters((now) => ({ ...now, ...change }))}
      numbers={numbers.map((n) => ({ id: n.id, label: numberLabel(n, tNumbers) }))}
      members={members.map((m) => ({ id: m.user_id, label: memberLabel(m) }))}
      calls={current?.calls ?? null}
      failed={current?.failed ?? false}
      onRetry={() => { setLoaded(null); setAttempt((n) => n + 1); }}
      hasMore={!!current?.cursor}
      loadingMore={loadingMore}
      onMore={() => void loadMore()}
      onExport={accountRole && hasMinRole(accountRole, 'admin') ? () => void exportCalls() : undefined}
      exporting={exporting}
      chatHref={(id) => conversationInboxPath('whatsapp', channels?.enabled ?? [], id)}
    />
  );
}

function FilterSelect({ label, all, options, value, onChange }: {
  label: string; all: string; options: Option[]; value: string; onChange: (value: string) => void;
}) {
  return (
    <Select value={value || ALL} onValueChange={(v) => onChange(!v || v === ALL ? '' : v)}>
      <SelectTrigger aria-label={label} className="min-h-11 w-full sm:min-h-9 sm:w-auto sm:max-w-56">
        <SelectValue>{(v: string) => (v === ALL ? all : (options.find((o) => o.id === v)?.label ?? label))}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{all}</SelectItem>
        {options.map((o) => <SelectItem key={o.id} value={o.id}>{o.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

/** Calls in order, cut into one group per workspace day ("Today", "Yesterday", then the date), like a phone's call log. */
function useDayGroups(calls: CallListItem[]): { day: string; label: string; calls: CallListItem[] }[] {
  const { timeZone, formatDate } = useWorkspaceTime();
  const locale = useLocale();
  const now = useNow();
  const today = dayInZone(now, timeZone);
  const yesterday = dayInZone(new Date(now.getTime() - 86_400_000), timeZone);
  const groups: { day: string; label: string; calls: CallListItem[] }[] = [];
  for (const call of calls) {
    const day = dayInZone(new Date(call.started_at), timeZone);
    const last = groups[groups.length - 1];
    if (last?.day === day) { last.calls.push(call); continue; }
    const relative = day === today ? 0 : day === yesterday ? -1 : null;
    const words = relative === null ? formatDate(call.started_at, 'date') : new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(relative, 'day');
    groups.push({ day, label: words.charAt(0).toLocaleUpperCase() + words.slice(1), calls: [call] });
  }
  return groups;
}

/** The page body. `calls: null` while loading; `onExport` only for admins. */
export function CallHistoryView({
  filters, onFilters, numbers, members, calls, failed, onRetry, hasMore, loadingMore, onMore, onExport, exporting, chatHref,
}: {
  filters: CallFilters;
  onFilters: (change: Partial<CallFilters>) => void;
  numbers: Option[];
  members: Option[];
  calls: CallListItem[] | null;
  failed: boolean;
  onRetry: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  onMore: () => void;
  onExport?: () => void;
  exporting: boolean;
  chatHref: (conversationId: string) => string;
}) {
  const t = useTranslations('Calls.history');
  const valid = datesValid(filters);
  const groups = useDayGroups(calls ?? []);
  const permissions = callingOutboundPublicEnabled();
  return (
    // Laid out like the Inbox and Contacts: one bar on top, then the list edge to edge, scrolling on its own.
    <div data-support-area="inbox.calls" className="studio-fill bg-card flex min-h-0 min-w-0 flex-1 flex-col">
      <h1 className="sr-only">{t('title')}</h1>
      <div className="border-border flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2.5 sm:px-4">
        <Link href={ALL_INBOXES_PATH} data-calls-back aria-label={t('back')}
          className={cn(buttonVariants({ variant: 'ghost', size: 'icon' }), 'size-11 sm:size-9')}>
          <ChevronLeft aria-hidden />
        </Link>
        <span aria-hidden className="text-foreground me-1 text-[15px] font-semibold">{t('title')}</span>
        <Tabs value={filters.tab} onValueChange={(tab) => onFilters({ tab: tab as CallTab })}>
          <TabsList aria-label={t('title')}>
            {TABS.map((tab) => <TabsTrigger key={tab} value={tab} className="px-3">{t(`tabs.${tab}`)}</TabsTrigger>)}
          </TabsList>
        </Tabs>
        {(numbers.length > 1 || filters.number) && (
          <FilterSelect label={t('number')} all={t('allNumbers')} options={numbers} value={filters.number} onChange={(number) => onFilters({ number })} />
        )}
        {members.length > 1 && filters.tab !== 'missed' && (
          <FilterSelect label={t('answeredBy')} all={t('allMembers')} options={members} value={filters.agent} onChange={(agent) => onFilters({ agent })} />
        )}
        {(['from', 'to'] as const).map((key) => (
          <label key={key} className="text-muted-foreground flex flex-1 items-center gap-2 text-xs sm:flex-none">
            {t(key)}
            <Input type="date" value={filters[key]} onChange={(e) => onFilters({ [key]: e.target.value })} aria-invalid={!valid} className="min-h-11 flex-1 sm:min-h-9 sm:w-40 sm:flex-none" />
          </label>
        ))}
        <span className="flex flex-wrap items-center gap-2 sm:ms-auto">
          {permissions && (
            <Link href="/inbox/calls/permissions" data-call-permissions-link title={t('permissionsLink')} className={cn(buttonVariants({ variant: 'outline' }), ICON_UNTIL_WIDE)}>
              <ShieldCheck aria-hidden />
              <span className="sr-only 2xl:not-sr-only">{t('permissionsLink')}</span>
            </Link>
          )}
          {onExport && (
            <Button type="button" variant="outline" title={t('export')} className={ICON_UNTIL_WIDE} onClick={onExport} disabled={exporting || !valid} data-calls-export>
              <Download aria-hidden />
              <span className="sr-only 2xl:not-sr-only">{t(exporting ? 'exporting' : 'export')}</span>
            </Button>
          )}
        </span>
      </div>
      <div className="slim-scroll min-h-0 flex-1 overflow-y-auto">
        {!valid ? (
          <p role="alert" className="text-destructive py-6 text-center text-sm">{t('badDates')}</p>
        ) : failed ? (
          <div className="p-4"><InlineError message={t('failed')} onRetry={onRetry} /></div>
        ) : calls === null ? (
          <div aria-hidden data-calls-loading className="divide-border divide-y">
            {[0, 1, 2, 3, 4, 5].map((n) => (
              <div key={n} className="flex items-center gap-3 px-4 py-2.5">
                <div className="bg-muted size-8 animate-pulse rounded-full" />
                <div className="flex-1 space-y-2">
                  <div className="bg-muted h-3 w-40 animate-pulse rounded" />
                  <div className="bg-muted h-3 w-24 animate-pulse rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : calls.length === 0 ? (
          <EmptyState className="py-16" icon={Phone} title={t(filters.tab === 'missed' ? 'emptyMissed' : 'empty')} />
        ) : (
          <>
            <Table className="[&_td]:px-3.5 [&_td]:py-2.5 [&_td:first-child]:ps-4">
              <TableHeader className="bg-card sticky top-0 z-10">
                <TableRow className="border-border bg-muted/50 hover:bg-muted/50 [&_th]:text-muted-foreground [&_th]:h-11 [&_th]:px-3.5 [&_th]:text-xs [&_th]:font-semibold [&_th:first-child]:ps-4">
                  <TableHead>{t('contact')}</TableHead>
                  <TableHead>{t('status')}</TableHead>
                  <TableHead className="hidden lg:table-cell">{t('answeredBy')}</TableHead>
                  <TableHead className="hidden md:table-cell">{t('duration')}</TableHead>
                  <TableHead className="hidden sm:table-cell">{t('time')}</TableHead>
                  <TableHead><span className="sr-only">{t('openChat')}</span></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {groups.map((group) => (
                  <Fragment key={group.day}>
                    <TableRow data-calls-day={group.day} className="hover:bg-transparent">
                      <th colSpan={6} scope="colgroup" className="text-muted-foreground px-4 pt-4 pb-1.5 text-start text-xs font-semibold">
                        {group.label}
                      </th>
                    </TableRow>
                    {group.calls.map((call) => <CallRow key={call.id} call={call} chatHref={call.conversation_id ? chatHref(call.conversation_id) : null} />)}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
            {hasMore && (
              <div className="flex justify-center p-4">
                <Button type="button" variant="outline" onClick={onMore} disabled={loadingMore} data-calls-more>{t('loadMore')}</Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
