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
import { ChevronLeft, Download, Phone } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { saveBlob } from '@/components/analytics/insights/csv';
import { memberLabel, useMembers } from '@/components/appointments/shared';
import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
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
import {
  appendCalls, callsQuery, changeFilters, datesValid, fetchCallPage, fetchCallsExport, NO_FILTERS, voiceCallsShown, type CallFilters,
} from './call-api';
import { CallRow } from './call-row';

const TABS: CallTab[] = ['all', 'missed', 'incoming', 'outgoing'];
const SOURCES: CallSource[] = ['whatsapp', 'voice'];
/** Select value standing for "all" (base-ui Select has no clean empty value). */
const ALL = '__all';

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

/** `whatsapp`: WhatsApp calling is on for the server, as the page and GET /api/calls decide it; the build switch only shows the links to here. */
export function CallHistory({ whatsapp }: { whatsapp: boolean }) {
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

/** The page body. `calls: null` while loading; `onExport` only for admins. By default, WhatsApp calls only. */
export function CallHistoryView({
  filters, onFilters, numbers, members, calls, failed, onRetry, hasMore, loadingMore, onMore, onExport, exporting, chatHref,
  whatsapp = true, voice = false, lines = [], adminsSeeMore = false,
}: {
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
  const valid = datesValid(filters);
  const source = filters.source ?? 'all';
  const forWhatsApp = whatsapp && source !== 'voice';
  const forVoice = voice && source !== 'whatsapp';
  // The file holds WhatsApp calls only, so it is not offered while the list shows none.
  const canExport = onExport && forWhatsApp && !filters.line;
  return (
    <div data-support-area="inbox.calls" className="mx-auto w-full max-w-6xl">
      <Link href={ALL_INBOXES_PATH} data-calls-back className="text-primary mb-2 inline-flex min-h-11 items-center gap-0.5 text-sm hover:underline sm:min-h-0">
        <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden />
        {t('back')}
      </Link>
      <PageHeader
        title={t('title')}
        primaryAction={canExport && (
          <>
            {voice && <span id="calls-export-hint" className="text-muted-foreground text-xs">{t('exportHint')}</span>}
            <Button type="button" variant="outline" onClick={onExport} disabled={exporting || !valid} aria-describedby={voice ? 'calls-export-hint' : undefined} data-calls-export>
              <Download aria-hidden />
              {t(exporting ? 'exporting' : 'export')}
            </Button>
          </>
        )}
      />
      {whatsapp && callingOutboundPublicEnabled() && (
        <Link href="/inbox/calls/permissions" data-call-permissions-link className="text-primary mb-3 inline-block text-sm hover:underline">{t('permissionsLink')}</Link>
      )}
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <Tabs value={filters.tab} onValueChange={(tab) => onFilters({ tab: tab as CallTab })}>
          <TabsList aria-label={t('title')}>
            {TABS.map((tab) => <TabsTrigger key={tab} value={tab} className="px-3">{t(`tabs.${tab}`)}</TabsTrigger>)}
          </TabsList>
        </Tabs>
        <div className="flex w-full flex-wrap items-end gap-2 sm:ms-auto sm:w-auto">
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
          {(['from', 'to'] as const).map((key) => (
            <label key={key} className="text-muted-foreground flex flex-1 flex-col gap-1 text-xs sm:flex-none">
              {t(key)}
              <Input type="date" value={filters[key]} onChange={(e) => onFilters({ [key]: e.target.value })} aria-invalid={!valid} className="min-h-11 sm:min-h-9 sm:w-40" />
            </label>
          ))}
        </div>
      </div>
      {!valid ? (
        <p role="alert" className="text-destructive py-6 text-center text-sm">{t('badDates')}</p>
      ) : failed ? (
        <InlineError message={t('failed')} onRetry={onRetry} />
      ) : calls === null ? (
        <div aria-hidden data-calls-loading className="space-y-2">
          {[0, 1, 2, 3].map((n) => <div key={n} className="bg-muted h-12 animate-pulse rounded-lg" />)}
        </div>
      ) : calls.length === 0 ? (
        <EmptyState icon={Phone} title={t(filters.tab === 'missed' ? 'emptyMissed' : 'empty')} body={adminsSeeMore && forVoice ? t('emptyAdminsOnly') : undefined} />
      ) : (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('contact')}</TableHead>
                <TableHead>{t('status')}</TableHead>
                <TableHead className="hidden lg:table-cell">{t('answeredBy')}</TableHead>
                <TableHead className="hidden md:table-cell">{t('duration')}</TableHead>
                <TableHead className="hidden sm:table-cell">{t('time')}</TableHead>
                <TableHead><span className="sr-only">{t('openChat')}</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {calls.map((call) => ('kind' in call
                ? <VoiceCallRow key={call.id} call={call} />
                : <CallRow key={call.id} call={call} narrow={voice} chatHref={call.conversation_id ? chatHref(call.conversation_id) : null} />))}
            </TableBody>
          </Table>
          {hasMore && (
            <div className="mt-4 flex justify-center">
              <Button type="button" variant="outline" onClick={onMore} disabled={loadingMore} data-calls-more>{t('loadMore')}</Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
