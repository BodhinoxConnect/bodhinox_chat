'use client';

/**
 * /inbox/calls (v2.0-d, behind WHATSAPP_CALLING_ENABLED): every WhatsApp call the member may see, newest first, with
 * All / Missed / Incoming / Outgoing tabs (Missed lists the calls nobody returned first), number, teammate and date
 * filters, and a CSV export for admins. Reached from the phone icon above the conversation list.
 *
 * ca1-e: in a workspace with AI calls (voiceCallsShown) they are in the same list, with a source and a line filter. With WhatsApp
 * calling off only AI calls show, without the export and the call permissions; a workspace with neither gets "not found".
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ChevronLeft, Download, Phone, ShieldCheck } from 'lucide-react';
import { useLocale, useNow, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { saveBlob } from '@/components/analytics/insights/csv';
import { memberLabel, useMembers } from '@/components/appointments/shared';
import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { Button, buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { GroupedList } from '@/components/ui/grouped-list';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { DatePicker } from '@/components/ui/date-picker';
import { useAuth } from '@/hooks/use-auth';
import { VoiceCallRow } from '@/components/voice/voice-call-row';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { hasMinRole } from '@/lib/auth/roles';
import type { CallSource, CallTab } from '@/lib/calls/call-list';
import { ALL_INBOXES_PATH } from '@/lib/channels/routes';
import type { AnyCallListItem } from '@/lib/voice/call-list';
import { voiceAgentPublicEnabled } from '@/lib/voice/flag';
import type { VoiceLinesPage } from '@/lib/voice/settings';
import { callingOutboundPublicEnabled } from '@/lib/whatsapp/calling/flag';
import { conversationInboxPath } from '@/lib/inbox/inbox-scope';
import { dayInZone } from '@/lib/time/workspace-time';
import { cn } from '@/lib/utils';
import {
  appendCalls, callsQuery, changeFilters, datesValid, fetchCallPage, fetchCallsExport, NO_FILTERS, voiceCallsShown, type CallFilters,
} from './call-api';
import { CallRow } from './call-row';

const TABS: CallTab[] = ['all', 'missed', 'incoming', 'outgoing'];
const SOURCES: CallSource[] = ['whatsapp', 'voice'];
/** Select value standing for "all" (base-ui Select has no clean empty value). */
const ALL = '__all';
/** A toolbar button that is a round icon (like the ... button) until the screen is wide enough for its words. */
const ICON_UNTIL_WIDE = 'size-11 px-0 sm:size-9 2xl:h-9 2xl:w-auto 2xl:px-3.5';
// Soft grey, no outline: the same fill as the tab bar and pop-up buttons beside them, like an Apple toolbar.
const TOOLBAR_GREY = 'border-transparent bg-foreground/[0.07] shadow-none hover:bg-foreground/[0.1] dark:border-transparent dark:bg-foreground/[0.1] dark:hover:bg-foreground/[0.14]';

interface Option { id: string; label: string }

/** What is loaded, and for which query: a result of other filters is never shown as this one's. */
interface Loaded { query: string; calls: AnyCallListItem[]; cursor: string | null; failed: boolean; gone?: boolean }

/** The AI phone lines for the filter. Only admins may read them, and other members see no calls to them yet. */
function useVoiceLines(wanted: boolean): Option[] {
  const [lines, setLines] = useState<Option[]>([]);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    // Without the list there is simply no line filter.
    authFetch('/api/voice/lines', { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as VoiceLinesPage).lines : []), () => [])
      .then((all) => { if (live) setLines(all.map(({ id, label }) => ({ id, label }))); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [wanted]);
  return wanted ? lines : [];
}

/**
 * `whatsapp`: WhatsApp calling is on for the server, as the page and GET /api/calls decide it; the build switch only shows the links to here.
 * `inContacts`: shown inside the Contacts frame, whose own list leads back.
 */
export function CallHistory({ whatsapp, inContacts = false }: { whatsapp: boolean; inContacts?: boolean }) {
  const { accountRole } = useAuth();
  const { timeZone } = useWorkspaceTime();
  const { data: channels, loading: channelsLoading, refresh } = useWorkspaceChannels();
  const { numbers } = useWhatsAppNumbers();
  const members = useMembers();
  const t = useTranslations('Calls.history');
  const tNumbers = useTranslations('whatsappNumbers');
  const [filters, setFilters] = useState<CallFilters>(NO_FILTERS);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState(false);
  const admin = !!accountRole && hasMinRole(accountRole, 'admin');
  const voice = voiceCallsShown(channels);
  const lines = useVoiceLines(voice && admin);
  // Until it is known whether this workspace has AI calls, nothing is asked: the list would load twice.
  const deciding = voiceAgentPublicEnabled() && !channels && channelsLoading;
  const query = !deciding && (whatsapp || voice) && datesValid(filters) ? callsQuery(filters, timeZone, voice) : null;

  useEffect(() => {
    if (query === null) return;
    let cancelled = false;
    fetchCallPage(authFetch, query, null)
      .then((page) => { if (!cancelled) setLoaded({ query, calls: page.calls, cursor: page.next_cursor, failed: false }); })
      .catch((error: unknown) => {
        if (!cancelled) setLoaded({ query, calls: [], cursor: null, failed: true, gone: error instanceof Error && error.message === '404' });
      });
    return () => { cancelled = true; };
  }, [query, attempt]);
  // AI calls were switched off while the page was open: the channel state then says so.
  const gone = voice && !!loaded?.gone;
  useEffect(() => { if (gone) void refresh(); }, [gone, refresh]);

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
    const file = await fetchCallsExport(authFetch, callsQuery(filters, timeZone));
    setExporting(false);
    if (typeof file === 'string') toast.error(t(file));
    else saveBlob(file, `calls-${dayInZone(new Date(), timeZone)}.csv`);
  };

  if (!whatsapp && !voice && !deciding) {
    // The state was read and has no AI calls: there is nothing here. A read that failed can be tried again.
    if (channels) notFound();
    return <InlineError message={t('failed')} onRetry={() => void refresh()} />;
  }
  return (
    <CallHistoryView
      whatsapp={whatsapp}
      voice={voice}
      lines={lines}
      adminsSeeMore={voice && !!accountRole && !admin}
      inContacts={inContacts}
      filters={filters}
      onFilters={(change) => setFilters((now) => changeFilters(now, change))}
      numbers={numbers.map((n) => ({ id: n.id, label: numberLabel(n, tNumbers) }))}
      members={members.map((m) => ({ id: m.user_id, label: memberLabel(m) }))}
      calls={current?.calls ?? null}
      failed={current?.failed ?? false}
      onRetry={() => { setLoaded(null); setAttempt((n) => n + 1); }}
      hasMore={!!current?.cursor}
      loadingMore={loadingMore}
      onMore={() => void loadMore()}
      onExport={admin ? () => void exportCalls() : undefined}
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
      <SelectTrigger aria-label={label} className="min-h-11 w-full min-w-0 flex-1 basis-[40%] sm:min-h-9 sm:w-auto sm:max-w-56 sm:flex-none">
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
function useDayGroups(calls: AnyCallListItem[]): { day: string; label: string; calls: AnyCallListItem[] }[] {
  const { timeZone, formatDate } = useWorkspaceTime();
  const locale = useLocale();
  const now = useNow();
  const today = dayInZone(now, timeZone);
  const yesterday = dayInZone(new Date(now.getTime() - 86_400_000), timeZone);
  const groups: { day: string; label: string; calls: AnyCallListItem[] }[] = [];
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

/** The page body. `calls: null` while loading; `onExport` only for admins. By default, WhatsApp calls only. */
export function CallHistoryView({
  filters, onFilters, numbers, members, calls, failed, onRetry, hasMore, loadingMore, onMore, onExport, exporting, chatHref, inContacts = false,
  whatsapp = true, voice = false, lines = [], adminsSeeMore = false,
}: {
  inContacts?: boolean;
  filters: CallFilters;
  onFilters: (change: Partial<CallFilters>) => void;
  numbers: Option[];
  members: Option[];
  calls: AnyCallListItem[] | null;
  failed: boolean;
  onRetry: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  onMore: () => void;
  onExport?: () => void;
  exporting: boolean;
  chatHref: (conversationId: string) => string;
  whatsapp?: boolean;
  /** AI calls are in the list (ca1-e). */
  voice?: boolean;
  lines?: Option[];
  /** The member does not see AI calls without a chat: an empty list says so. */
  adminsSeeMore?: boolean;
}) {
  const t = useTranslations('Calls.history');
  const tDate = useTranslations('DatePicker');
  const valid = datesValid(filters);
  const source = filters.source ?? 'all';
  const forWhatsApp = whatsapp && source !== 'voice';
  const forVoice = voice && source !== 'whatsapp';
  // The file holds WhatsApp calls only, so it is not offered while the list shows none.
  const canExport = onExport && forWhatsApp && !filters.line;
  const groups = useDayGroups(calls ?? []);
  const permissions = whatsapp && callingOutboundPublicEnabled();
  return (
    // Laid out like the Inbox and Contacts: one bar on top, then the list edge to edge, scrolling on its own.
    <div data-support-area="inbox.calls" className="studio-fill bg-card flex min-h-0 min-w-0 flex-1 flex-col">
      <h1 className="sr-only">{t('title')}</h1>
      <div data-tuck="" className="border-border flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2.5">
        {!inContacts && (
          <Link href={ALL_INBOXES_PATH} data-calls-back aria-label={t('back')}
            className={cn(buttonVariants({ variant: 'ghost', size: 'icon' }), 'size-11 max-lg:hidden lg:size-9')}>
            <ChevronLeft aria-hidden className="rtl:-scale-x-100" />
          </Link>
        )}
        <span aria-hidden className="text-foreground me-1 text-[15px] font-semibold max-sm:-order-1">{t('title')}</span>
        <Tabs value={filters.tab} onValueChange={(tab) => onFilters({ tab: tab as CallTab })}>
          <TabsList aria-label={t('title')}>
            {TABS.map((tab) => <TabsTrigger key={tab} value={tab} className="px-3 max-[359px]:px-2">{t(`tabs.${tab}`)}</TabsTrigger>)}
          </TabsList>
        </Tabs>
        {whatsapp && voice && (
          <FilterSelect label={t('source')} all={t('sources.all')} options={SOURCES.map((id) => ({ id, label: t(`sources.${id}`) }))}
            value={source === 'all' ? '' : source} onChange={(value) => onFilters({ source: (value || 'all') as CallSource })} />
        )}
        {forWhatsApp && (numbers.length > 1 || filters.number) && (
          <FilterSelect label={t('number')} all={t('allNumbers')} options={numbers} value={filters.number} onChange={(number) => onFilters({ number })} />
        )}
        {forVoice && (lines.length > 1 || filters.line) && (
          <FilterSelect label={t('line')} all={t('allLines')} options={lines} value={filters.line ?? ''} onChange={(line) => onFilters({ line })} />
        )}
        {forWhatsApp && members.length > 1 && filters.tab !== 'missed' && (
          <FilterSelect label={t('answeredBy')} all={t('allMembers')} options={members} value={filters.agent} onChange={(agent) => onFilters({ agent })} />
        )}
        {/* From and To stay on one line together; phones put each word above its date. */}
        <span className="flex w-full gap-2 sm:w-auto">
        {(['from', 'to'] as const).map((key) => (
          <span key={key} className="text-muted-foreground flex min-w-0 flex-1 flex-col gap-1 text-xs sm:flex-none sm:flex-row sm:items-center sm:gap-2">
            <span aria-hidden>{t(key)}</span>
            {/* Apple's compact date picker: a grey pill with the date in words that opens a month calendar. */}
            <DatePicker value={filters[key]} onChange={(next) => onFilters({ [key]: next })} label={t(key)} placeholder={tDate('anyDate')}
              invalid={!valid} className="w-full sm:w-auto" />
          </span>
        ))}
        </span>
        <span className="ms-auto flex flex-wrap items-center gap-2 max-sm:-order-1">
          {permissions && (
            <Link href="/inbox/calls/permissions" data-call-permissions-link title={t('permissionsLink')} className={cn(buttonVariants({ variant: 'outline' }), ICON_UNTIL_WIDE, TOOLBAR_GREY)}>
              <ShieldCheck aria-hidden />
              <span className="sr-only 2xl:not-sr-only">{t('permissionsLink')}</span>
            </Link>
          )}
          {canExport && voice && <span id="calls-export-hint" className="text-muted-foreground text-xs">{t('exportHint')}</span>}
          {canExport && (
            <Button type="button" variant="outline" title={t('export')} className={cn(ICON_UNTIL_WIDE, TOOLBAR_GREY)} onClick={onExport} disabled={exporting || !valid} aria-describedby={voice ? 'calls-export-hint' : undefined} data-calls-export>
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
          <div aria-hidden data-calls-loading className="bg-grouped-surface border-separator mx-auto my-4 w-[calc(100%-1.5rem)] max-w-4xl divide-y divide-separator overflow-hidden rounded-group border sm:my-6 sm:w-[calc(100%-3rem)]">
            {[0, 1, 2, 3, 4, 5].map((n) => (
              <div key={n} className="flex min-h-16 items-center gap-3 px-4 py-2.5">
                <div className="bg-muted size-10 animate-pulse rounded-full" />
                <div className="flex-1 space-y-2">
                  <div className="bg-muted h-3 w-40 animate-pulse rounded" />
                  <div className="bg-muted h-3 w-24 animate-pulse rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : calls.length === 0 ? (
          <EmptyState className="py-16" icon={Phone} title={t(filters.tab === 'missed' ? 'emptyMissed' : 'empty')} body={adminsSeeMore && forVoice ? t('emptyAdminsOnly') : undefined} />
        ) : (
          // Apple's Recents: one white rounded group per day under a small day heading, on the grey sheet.
          <div className="mx-auto w-full max-w-4xl space-y-6 px-3 py-4 sm:px-6 sm:py-6">
            {groups.map((group) => (
              <GroupedList key={group.day} header={<h2 data-calls-day={group.day} className="text-[13px] font-semibold">{group.label}</h2>}>
                <div role="list" aria-label={group.label}>
                  {group.calls.map((call) => ('kind' in call
                    ? <VoiceCallRow key={call.id} call={call} />
                    : <CallRow key={call.id} call={call} chatHref={call.conversation_id ? chatHref(call.conversation_id) : null} />))}
                </div>
              </GroupedList>
            ))}
            {hasMore && (
              <div className="flex justify-center">
                <Button type="button" variant="outline" onClick={onMore} disabled={loadingMore} data-calls-more>{t('loadMore')}</Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
