'use client';

// Inbox message search: a query box with number / Instagram account / status / assignee / date
// filters over GET /api/inbox/search. Snippets are rendered as text runs
// (search-snippet.ts markers), never as HTML. Picking a result calls
// onOpen(conversationId, messageId); the page opens the conversation and the
// thread jumps to the message with useJumpToMessage.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { useFormatter } from '@/lib/format/use-formatter';
import {
  AtSign,
  CalendarDays,
  Check,
  ChevronDown,
  CircleDot,
  Loader2,
  MessageSquareText,
  Phone,
  RotateCcw,
  Search,
  UserRound,
  X,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Bdi } from '@/components/ui/bdi';
import { safeName } from '@/lib/ui/bidi';
import { cn } from '@/lib/utils';
import {
  NO_NUMBER,
  numberSelectOptions,
} from '@/components/settings/numbers/number-select';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { accountOptionLabel } from '@/components/instagram/conversation-account';
import { useInstagramAccounts } from '@/components/instagram/use-instagram-accounts';
import { fetchSearchPage, type SearchFailure } from './search-request';
import { RecordResults, SearchGroup, Snippet } from './record-results';
import { useRecordSearch } from './use-record-search';
import { DatePicker } from '@/components/ui/date-picker';

export interface InboxSearchProps {
  onOpen: (conversationId: string, messageId: string) => void;
  /** Text to start with (the inbox header's search box hands it over). */
  initialQuery?: string;
  /** A03, while `findTools` is on: also searches people, notes and tickets; a hit opens its chat with this. */
  onOpenChat?: (conversationId: string) => void;
}

export interface InboxSearchFilterState {
  whatsappConfigId: string | null;
  /** Offered with two or more Instagram accounts; absent or null for every account. */
  instagramAccountId?: string | null;
  status: '' | 'open' | 'closed';
  assignee: '' | 'me' | 'unassigned';
  /** Local calendar dates, YYYY-MM-DD, inclusive. */
  from: string;
  to: string;
}

export interface InboxSearchHitDto {
  message_id: string;
  conversation_id: string;
  snippet: string;
  created_at: string;
  contact_name: string | null;
}

const EMPTY_FILTERS: InboxSearchFilterState = {
  whatsappConfigId: null,
  instagramAccountId: null,
  status: '',
  assignee: '',
  from: '',
  to: '',
};
const DEBOUNCE_MS = 300;
// Filters are small pills in one row; a pill in use takes the primary tint.
export const PILL =
  'border-border text-foreground hover:bg-muted data-popup-open:bg-muted inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[13px] font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-2 pointer-coarse:h-11';
export const PILL_ON =
  'bg-primary/10 text-primary hover:bg-primary/15 border-transparent';

type DatePreset = 'any' | 'today' | 'week' | 'month' | 'custom';

/** A local calendar date as YYYY-MM-DD. */
function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return isoDay(d);
}

/** A filter as a pill opening a menu of choices; tinted once it differs from the first (default) choice. */
export function FilterPill<T extends string>({
  label,
  icon: Icon,
  value,
  options,
  onChange,
  highlight,
  wide = false,
}: {
  label: string;
  icon: LucideIcon;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
  /** Overrides the "differs from the default" tint. */
  highlight?: boolean;
  /** Room for a longer name on the pill (default 8rem). */
  wide?: boolean;
}) {
  const current =
    options.find((option) => option.value === value) ?? options[0];
  const on = highlight ?? value !== options[0].value;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={label}
        title={current.label}
        className={cn(PILL, on && PILL_ON)}
      >
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className={cn('truncate', wide ? 'max-w-60' : 'max-w-32')}>{current.label}</span>
        <ChevronDown className="size-3.5 opacity-60" aria-hidden />
      </DropdownMenuTrigger>
      {/* The menu sizes to its longest choice, so names are never cut. */}
      <DropdownMenuContent
        align="start"
        className="border-border bg-popover w-auto max-w-80 min-w-44"
      >
        {options.map((option) => (
          <DropdownMenuItem
            key={option.value || 'any'}
            onClick={() => onChange(option.value)}
            className="gap-2 text-sm"
          >
            <span className="flex-1 whitespace-nowrap">{option.label}</span>
            <Check
              className={cn(
                'size-3.5',
                option.value === value ? 'text-primary' : 'invisible'
              )}
              aria-hidden
            />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function initials(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('') || '?'
  );
}

/** Start of a local calendar day as an ISO instant, or null for a bad date. */
export function localDayStart(date: string, addDays = 0): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + addDays);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** The API URL for a search; `to` becomes the exclusive start of the next local day. */
export function buildInboxSearchUrl(
  query: string,
  filters: InboxSearchFilterState,
  cursor?: string | null
): string {
  const params = new URLSearchParams({ q: query });
  if (filters.whatsappConfigId)
    params.set('whatsapp_config_id', filters.whatsappConfigId);
  if (filters.instagramAccountId)
    params.set('instagram_account_id', filters.instagramAccountId);
  if (filters.status) params.set('status', filters.status);
  if (filters.assignee) params.set('assignee', filters.assignee);
  const from = filters.from ? localDayStart(filters.from) : null;
  const to = filters.to ? localDayStart(filters.to, 1) : null;
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  if (cursor) params.set('cursor', cursor);
  return `/api/inbox/search?${params.toString()}`;
}

/** The messages get a heading only while people, notes and tickets are searched too. */
function MessageGroup({ title, children }: { title: string | null; children: ReactNode }) {
  return title ? <SearchGroup title={title}>{children}</SearchGroup> : children;
}

type Status = 'idle' | 'loading' | 'ready' | 'error' | 'rate_limited';

export function InboxSearch({ onOpen, initialQuery = '', onOpenChat }: InboxSearchProps) {
  const t = useTranslations('InboxSearch');
  const tFind = useTranslations('FindTools.search');
  const format = useFormatter();
  const { numbers } = useWhatsAppNumbers();
  const igAccounts = useInstagramAccounts();
  const tAccount = useTranslations('Instagram.accountPicker');
  const tNumbers = useTranslations('whatsappNumbers');
  const [query, setQuery] = useState(initialQuery);
  const [filters, setFilters] = useState<InboxSearchFilterState>(EMPTY_FILTERS);
  const [datePreset, setDatePreset] = useState<DatePreset>('any');
  const [results, setResults] = useState<InboxSearchHitDto[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<SearchFailure | null>(
    null
  );
  const requestRef = useRef<AbortController | null>(null);

  const trimmed = query.trim();

  async function run(nextCursor: string | null) {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoadingMore(Boolean(nextCursor));
    if (!nextCursor) setStatus('loading');
    setLoadMoreError(null);
    // A failed "Load more" keeps the results on screen and reports inline;
    // only a failed first page replaces the list with the error.
    const fail = (failure: SearchFailure) =>
      nextCursor ? setLoadMoreError(failure) : setStatus(failure);
    try {
      const page = await fetchSearchPage(
        buildInboxSearchUrl(trimmed, filters, nextCursor),
        controller.signal
      );
      if (controller.signal.aborted) return;
      if (!page.ok) {
        fail(page.failure);
        return;
      }
      setResults((prev) =>
        nextCursor ? [...prev, ...page.results] : page.results
      );
      setCursor(page.nextCursor);
      setStatus('ready');
    } catch {
      if (!controller.signal.aborted) fail('error');
    } finally {
      if (requestRef.current === controller) setLoadingMore(false);
    }
  }

  // Debounced search whenever the query or a filter changes.
  useEffect(() => {
    if (!trimmed) {
      requestRef.current?.abort();
      return;
    }
    const timer = setTimeout(() => void run(null), DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // run reads the latest query and filters from this render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmed, filters]);

  useEffect(() => () => requestRef.current?.abort(), []);

  const setFilter = <K extends keyof InboxSearchFilterState>(
    key: K,
    value: InboxSearchFilterState[K]
  ) => setFilters((prev) => ({ ...prev, [key]: value }));
  const filtersActive =
    JSON.stringify(filters) !== JSON.stringify(EMPTY_FILTERS);
  const view: Status = trimmed ? status : 'idle';
  // People, notes and tickets have no number, status or date: with a filter on, only messages are searched.
  const records = useRecordSearch(trimmed, onOpenChat !== undefined && !filtersActive);
  const recordsFound = records.status === 'ready' && Object.values(records.result).some((hits) => hits.length > 0);

  const pickDate = (preset: DatePreset) => {
    setDatePreset(preset);
    const from =
      preset === 'today'
        ? daysAgo(0)
        : preset === 'week'
          ? daysAgo(6)
          : preset === 'month'
            ? daysAgo(29)
            : '';
    if (preset !== 'custom') setFilters((prev) => ({ ...prev, from, to: '' }));
  };
  const clearAll = () => {
    setFilters(EMPTY_FILTERS);
    setDatePreset('any');
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* The query: one large, borderless field, as in Spotlight. */}
      <div className="border-border flex h-14 shrink-0 items-center gap-3 border-b px-4">
        {view === 'loading' ? (
          <Loader2
            className="text-primary size-5 shrink-0 animate-spin"
            aria-hidden
          />
        ) : (
          <Search
            className="text-muted-foreground size-5 shrink-0"
            aria-hidden
          />
        )}
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('placeholder')}
          aria-label={t('placeholder')}
          maxLength={200}
          autoFocus
          className="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[15px] outline-none! [&::-webkit-search-cancel-button]:hidden"
        />
        {query && (
          <button
            type="button"
            onClick={() => setQuery('')}
            aria-label={t('clearQuery')}
            className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-colors duration-150"
          >
            <X className="size-4" aria-hidden />
          </button>
        )}
        <kbd className="border-border text-muted-foreground hidden shrink-0 rounded-md border px-1.5 py-0.5 font-sans text-[11px] sm:inline">
          Esc
        </kbd>
      </div>

      <div className="border-border flex shrink-0 items-start gap-2 border-b px-4 py-2.5">
        {/* The pills wrap only when they must; the reset stays pinned at the row's end. */}
        <div
          className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
          role="group"
          aria-label={t('filters')}
        >
          {numbers.length > 1 && (
            <FilterPill<string>
              label={t('allNumbers')}
              icon={Phone}
              value={filters.whatsappConfigId ?? ''}
              onChange={(v) => setFilter('whatsappConfigId', v || null)}
              options={numberSelectOptions(
                numbers,
                filters.whatsappConfigId,
                t('allNumbers'),
                tNumbers as unknown as Parameters<typeof numberSelectOptions>[3]
              ).map((option) => ({
                value: option.value === NO_NUMBER ? '' : option.value,
                label: option.label,
              }))}
            />
          )}
          {igAccounts.length > 1 && (
            <FilterPill<string>
              label={tAccount('inboxFilter')}
              icon={AtSign}
              value={filters.instagramAccountId ?? ''}
              onChange={(v) => setFilter('instagramAccountId', v || null)}
              options={[
                { value: '', label: tAccount('allAccounts') },
                ...igAccounts.map((account) => ({
                  value: account.id,
                  label: accountOptionLabel(
                    account,
                    tAccount as unknown as Parameters<
                      typeof accountOptionLabel
                    >[1]
                  ),
                })),
              ]}
            />
          )}
          <FilterPill<InboxSearchFilterState['status']>
            label={t('status')}
            icon={CircleDot}
            value={filters.status}
            onChange={(v) => setFilter('status', v)}
            options={[
              { value: '', label: t('anyStatus') },
              { value: 'open', label: t('statusOpen') },
              { value: 'closed', label: t('statusClosed') },
            ]}
          />
          <FilterPill<InboxSearchFilterState['assignee']>
            label={t('assignee')}
            icon={UserRound}
            value={filters.assignee}
            onChange={(v) => setFilter('assignee', v)}
            options={[
              { value: '', label: t('anyAssignee') },
              { value: 'me', label: t('assignedToMe') },
              { value: 'unassigned', label: t('unassigned') },
            ]}
          />
          <FilterPill<DatePreset>
            label={t('date')}
            icon={CalendarDays}
            value={datePreset}
            onChange={pickDate}
            options={[
              { value: 'any', label: t('anyTime') },
              { value: 'today', label: t('today') },
              { value: 'week', label: t('last7Days') },
              { value: 'month', label: t('last30Days') },
              { value: 'custom', label: t('customRange') },
            ]}
          />
          {datePreset === 'custom' && (
            <span className="flex items-center gap-1.5 max-sm:w-full max-sm:flex-col max-sm:items-stretch">
              <DatePicker label={t('from')} value={filters.from} onChange={(v) => setFilter('from', v)} max={filters.to || undefined} />
              <span aria-hidden className="text-muted-foreground text-xs max-sm:hidden">–</span>
              <DatePicker label={t('to')} value={filters.to} onChange={(v) => setFilter('to', v)} min={filters.from || undefined} />
            </span>
          )}
        </div>
        {(filtersActive || datePreset !== 'any') && (
          <button
            type="button"
            onClick={clearAll}
            aria-label={t('clearFilters')}
            title={t('clearFilters')}
            className="text-primary bg-primary/10 hover:bg-primary/15 inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-colors duration-150 focus-visible:outline-2 pointer-coarse:size-11"
          >
            <RotateCcw className="size-3.5" aria-hidden />
          </button>
        )}
      </div>

      <div
        className="min-h-0 flex-1 overflow-y-auto p-2"
        aria-live="polite"
        aria-busy={view === 'loading'}
      >
        {view === 'idle' && (
          <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
            <span className="bg-primary/10 text-primary inline-flex size-11 items-center justify-center rounded-2xl">
              <MessageSquareText className="size-5" aria-hidden />
            </span>
            <p className="text-muted-foreground max-w-xs text-sm">
              {onOpenChat ? tFind('hint') : t('hint')}
            </p>
          </div>
        )}
        {onOpenChat && <RecordResults search={records} onOpen={onOpenChat} />}
        {view === 'loading' && (
          <p className="text-muted-foreground flex items-center justify-center gap-2 py-10 text-sm">
            {t('searching')}
          </p>
        )}
        {view === 'error' && (
          <p className="text-destructive py-10 text-center text-sm">
            {t('failed')}
          </p>
        )}
        {view === 'rate_limited' && (
          <p className="text-destructive py-10 text-center text-sm">
            {t('rateLimited')}
          </p>
        )}
        {view === 'ready' && results.length === 0 && recordsFound && <p className="text-muted-foreground px-3 py-2 text-xs">{t('noResults')}</p>}
        {view === 'ready' && results.length === 0 && !recordsFound && (
          <div className="flex flex-col items-center gap-2 py-10 text-center">
            <Search className="text-muted-foreground/60 size-6" aria-hidden />
            <p className="text-muted-foreground text-sm">{t('noResults')}</p>
          </div>
        )}
        {view === 'ready' && results.length > 0 && (
          <MessageGroup title={onOpenChat ? tFind('messages') : null}>
          <ul className="space-y-0.5">
            {results.map((hit) => (
              <li key={hit.message_id}>
                <button
                  type="button"
                  onClick={() => onOpen(hit.conversation_id, hit.message_id)}
                  className="hover:bg-muted focus-visible:bg-muted flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-start transition-colors duration-150 outline-none"
                >
                  <span
                    aria-hidden
                    className="bg-primary/10 text-primary mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-full text-[12px] font-semibold"
                  >
                    {initials(safeName(hit.contact_name) || '?')}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-sm font-medium">
                        <Bdi>{safeName(hit.contact_name) || t('unknownContact')}</Bdi>
                      </span>
                      <time
                        dateTime={hit.created_at}
                        className="text-muted-foreground shrink-0 text-xs"
                      >
                        {format.dateTime(new Date(hit.created_at), {
                          dateStyle: 'medium',
                          timeStyle: 'short',
                        })}
                      </time>
                    </span>
                    <span className="text-muted-foreground line-clamp-2 text-[13px] break-words">
                      <Snippet text={hit.snippet} />
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
          </MessageGroup>
        )}
        {view === 'ready' && cursor && (
          <div className="flex flex-col items-center gap-2 py-3">
            {loadMoreError && (
              <p role="alert" className="text-destructive text-center text-sm">
                {t(loadMoreError === 'rate_limited' ? 'rateLimited' : 'failed')}
              </p>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loadingMore}
              onClick={() => void run(cursor)}
            >
              {loadingMore && (
                <Loader2 className="size-3.5 animate-spin" aria-hidden />
              )}
              {t('loadMore')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
