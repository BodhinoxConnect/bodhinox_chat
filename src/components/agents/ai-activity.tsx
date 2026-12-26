'use client';

/**
 * AI Agents → Activity (admins and owners): what the WhatsApp auto-reply
 * agent did with each customer message, newest first (GET /api/ai/activity),
 * grouped by day. Filters by period, outcome and reason; "Load more" follows
 * the server cursor. A row opens the full entry (GET /api/ai/activity/[id]) with the
 * customer's message, the reply, the knowledge used, flags and numbers.
 */

import { useEffect, useState } from 'react';
import { History, Loader2, MessageCircleReply, Minus, TriangleAlert, UserRound, type LucideIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { AreaLink } from '@/components/auth/area-link';
import { AppIcon } from '@/components/ai/kit/app-icon';
import { GROUP_SURFACE, ROW_HAIRLINE, SectionHead } from '@/components/ai/kit/page-kit';
import type { TileTone } from '@/components/settings/settings-sections';
import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList } from '@/components/ui/grouped-list';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select';
import { authFetch } from '@/lib/auth/client';
import {
  ALL_REPLY_EVENT_REASONS, REPLY_EVENT_OUTCOMES, REPLY_EVENT_REASONS, type ReplyEventOutcome,
} from '@/lib/ai/reply-event-codes';
import { cn } from '@/lib/utils';

interface Contact { id: string; name: string | null; phone: string | null }
export interface ActivityEvent {
  id: string;
  created_at: string;
  conversation_id: string | null;
  contact: Contact | null;
  outcome: ReplyEventOutcome;
  reason: string;
  preview: string | null;
  has_reply: boolean;
  model: string | null;
  total_tokens: number;
  latency_ms: number | null;
}
export interface ActivityDetail extends Omit<ActivityEvent, 'preview' | 'has_reply'> {
  customer_text: string | null;
  reply_text: string | null;
  sources: { document_id: string; title: string | null }[];
  confidence: number | null;
  guard_flags: string[];
  provider: string | null;
  prompt_tokens: number;
  completion_tokens: number;
}
interface Page { events: ActivityEvent[]; next_cursor: string | null }

const ANY = 'any';
const RANGES = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 } as const;
type Range = keyof typeof RANGES;
export interface Filters { outcome: string; reason: string; range: Range }
const DEFAULT_FILTERS: Filters = { outcome: ANY, reason: ANY, range: '7d' };

const OUTCOME_ICON: Record<ReplyEventOutcome, { icon: LucideIcon; tone: TileTone }> = {
  replied: { icon: MessageCircleReply, tone: 'green' },
  handed_off: { icon: UserRound, tone: 'orange' },
  skipped: { icon: Minus, tone: 'gray' },
  error: { icon: TriangleAlert, tone: 'red' },
};
function OutcomeGlyph({ outcome }: { outcome: ReplyEventOutcome }) {
  const { icon: Icon, tone } = OUTCOME_ICON[outcome];
  return <Icon className="size-4 shrink-0 self-center text-(--glyph)" style={{ '--glyph': `var(--tile-${tone})` } as React.CSSProperties} aria-hidden />;
}
const FILTER_TRIGGER = 'min-h-11 max-w-full min-w-0 rounded-full border-transparent bg-muted! text-[15px] sm:min-h-8';
const KNOWN_REASONS = new Set<string>(ALL_REPLY_EVENT_REASONS);

function queryFor(filters: Filters, cursor: string | null): string {
  const params = new URLSearchParams();
  if (filters.outcome !== ANY) params.set('outcome', filters.outcome);
  if (filters.reason !== ANY) params.set('reason', filters.reason);
  params.set('from', new Date(Date.now() - RANGES[filters.range] * 24 * 60 * 60_000).toISOString());
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

export interface ActivityState { events: ActivityEvent[]; cursor: string | null; loading: boolean; failed: boolean }
export const INITIAL_ACTIVITY_STATE: ActivityState = { events: [], cursor: null, loading: true, failed: false };

/**
 * Loads pages into the state. Only the newest request may change it, so a
 * slower response for an earlier filter, or a "Load more" started before
 * the filters changed, never lands under the current filters.
 */
export function createActivityLoader(update: (next: (state: ActivityState) => ActivityState) => void) {
  let latest = 0;
  return async (filters: Filters, after: string | null): Promise<void> => {
    const request = ++latest;
    update((state) => ({ ...state, loading: true }));
    try {
      const res = await authFetch(`/api/ai/activity?${queryFor(filters, after)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error('load_failed');
      const page = (await res.json()) as Page;
      if (request !== latest) return;
      update((state) => ({
        events: after ? [...state.events, ...page.events] : page.events,
        cursor: page.next_cursor, loading: false, failed: false,
      }));
    } catch {
      if (request === latest) update((state) => ({ ...state, loading: false, failed: true }));
    }
  };
}

function useActivityLabels() {
  const t = useTranslations('Agents.activity');
  return {
    reasonLabel: (code: string) => (KNOWN_REASONS.has(code) ? t(`reasons.${code}`) : t('unknownReason', { code })),
    contactLabel: (contact: Contact | null) => contact?.name || contact?.phone || t('unknownContact'),
  };
}

export function AiActivity() {
  const t = useTranslations('Agents.activity');
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const [state, setState] = useState<ActivityState>(INITIAL_ACTIVITY_STATE);
  const [load] = useState(() => createActivityLoader(setState));
  const [openId, setOpenId] = useState<string | null>(null);
  const { reasonLabel } = useActivityLabels();

  useEffect(() => {
    void load(filters, null);
  }, [filters, load]);

  /** The reasons of every outcome under its name, or only the picked outcome's. */
  const reasonGroups = filters.outcome === ANY ? REPLY_EVENT_OUTCOMES : [filters.outcome as ReplyEventOutcome];

  return (
    <div className="min-w-0 space-y-5">
      {/* The open tab already shows the name; it is only read out here. */}
      <SectionHead title={<span className="sr-only">{t('title')}</span>} body={t('description')} />
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <SegmentedControl
          aria-label={t('period')}
          value={filters.range}
          onValueChange={(range) => setFilters((f) => ({ ...f, range }))}
          options={(Object.keys(RANGES) as Range[]).map((r) => ({ value: r, label: t(`range${r}`) }))}
        />
        <div className="flex min-w-0 gap-2 max-sm:w-full max-sm:*:min-w-0 max-sm:*:flex-1">
        <Select
          value={filters.outcome}
          onValueChange={(v) => setFilters((f) => ({ ...f, outcome: v ?? ANY, reason: ANY }))}
        >
          <SelectTrigger id="ai-activity-outcome" aria-label={t('outcome')} className={FILTER_TRIGGER}>
            <SelectValue>{(v: string) => (v === ANY ? t('anyOutcome') : t(`outcomes.${v}`))}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>{t('anyOutcome')}</SelectItem>
            {REPLY_EVENT_OUTCOMES.map((o) => <SelectItem key={o} value={o}><OutcomeGlyph outcome={o} />{t(`outcomes.${o}`)}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={filters.reason} onValueChange={(v) => setFilters((f) => ({ ...f, reason: v ?? ANY }))}>
          <SelectTrigger id="ai-activity-reason" aria-label={t('reason')} className={FILTER_TRIGGER}>
            <SelectValue>{(v: string) => (v === ANY ? t('anyReason') : reasonLabel(v))}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>{t('anyReason')}</SelectItem>
            {reasonGroups.map((o) => (
              <SelectGroup key={o}>
                <SelectLabel className="flex items-center gap-2"><OutcomeGlyph outcome={o} />{t(`outcomes.${o}`)}</SelectLabel>
                {REPLY_EVENT_REASONS[o].map((r) => <SelectItem key={r} value={r}>{reasonLabel(r)}</SelectItem>)}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
        </div>
      </div>

      <ActivityResults
        state={state}
        onRetry={() => load(filters, null)}
        onLoadMore={() => load(filters, state.cursor)}
        onOpen={setOpenId}
      />
      <ActivityDetailDialog id={openId} onClose={() => setOpenId(null)} />
    </div>
  );
}

/** The list with its error, empty, loading and "Load more" states. */
export function ActivityResults({ state, onRetry, onLoadMore, onOpen }: {
  state: ActivityState;
  onRetry: () => void;
  onLoadMore: () => void;
  onOpen: (id: string) => void;
}) {
  const t = useTranslations('Agents.activity');
  const format = useFormatter();
  const { reasonLabel, contactLabel } = useActivityLabels();
  const { events, cursor, loading, failed } = state;

  const days = new Map<string, ActivityEvent[]>();
  for (const event of events) {
    const day = format.dateTime(new Date(event.created_at), { year: 'numeric', month: 'numeric', day: 'numeric' });
    const group = days.get(day);
    if (group) group.push(event);
    else days.set(day, [event]);
  }

  return (
    <div className="min-w-0 space-y-5">
      {failed ? (
        <div className={cn(GROUP_SURFACE, 'flex flex-col items-center gap-3 px-4 py-6 text-center')}>
          <p role="alert" className="text-body text-destructive">{t('loadFailed')}</p>
          <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" onClick={onRetry}>{t('retry')}</Button>
        </div>
      ) : events.length === 0 && !loading ? (
        <div className={GROUP_SURFACE}>
          <EmptyState icon={History} title={t('empty')} body={t('emptyHint')} />
        </div>
      ) : (
        [...days].map(([day, group]) => (
          <GroupedList
            key={day}
            header={<h3>{format.dateTime(new Date(group[0].created_at), { weekday: 'long', day: 'numeric', month: 'long' })}</h3>}
          >
            {group.map((event) => (
              <button
                key={event.id}
                type="button"
                onClick={() => onOpen(event.id)}
                aria-label={`${t('openDetails')}: ${contactLabel(event.contact)}`}
                className={cn(
                  ROW_HAIRLINE,
                  'flex min-h-11 w-full items-start gap-3 px-4 py-2.5 text-start outline-none transition-colors duration-150 not-first:before:start-14 hover:bg-muted/60 focus-visible:bg-muted focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50',
                )}
              >
                <AppIcon {...OUTCOME_ICON[event.outcome]} className="mt-0.5" />
                <span className="block min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-3">
                    <span className="truncate text-body font-semibold text-foreground">{contactLabel(event.contact)}</span>
                    <span className="shrink-0 text-subhead text-muted-foreground tabular-nums sm:text-body">
                      {format.dateTime(new Date(event.created_at), { timeStyle: 'short' })}
                    </span>
                  </span>
                  <span className="block truncate text-subhead text-foreground">{event.preview || t('noPreview')}</span>
                  <span className="block break-words text-footnote text-muted-foreground">
                    {`${t(`outcomes.${event.outcome}`)}, ${reasonLabel(event.reason)}`}
                  </span>
                </span>
              </button>
            ))}
          </GroupedList>
        ))
      )}
      {loading && <Loader2 className="mx-auto size-5 animate-spin text-primary" aria-hidden="true" />}
      {cursor && !loading && !failed && (
        <div className="flex justify-center">
          <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" onClick={onLoadMore}>{t('loadMore')}</Button>
        </div>
      )}
    </div>
  );
}

function ActivityDetailDialog({ id, onClose }: { id: string | null; onClose: () => void }) {
  const t = useTranslations('Agents.activity');
  const format = useFormatter();
  const { contactLabel } = useActivityLabels();
  // Keyed by id, so a newly opened row never shows the previous row's details.
  const [loaded, setLoaded] = useState<{ id: string; detail: ActivityDetail | null } | null>(null);
  const current = loaded && loaded.id === id ? loaded : null;
  const detail = current?.detail ?? null;
  const failed = current !== null && current.detail === null;

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    authFetch(`/api/ai/activity/${encodeURIComponent(id)}`, { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) throw new Error('load_failed');
        const body = (await res.json()) as { event: ActivityDetail };
        if (!cancelled) setLoaded({ id, detail: body.event });
      })
      .catch(() => { if (!cancelled) setLoaded({ id, detail: null }); });
    return () => { cancelled = true; };
  }, [id]);

  return (
    <Dialog open={id !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-grouped sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">{t('detailTitle')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {detail
              ? `${contactLabel(detail.contact)} · ${format.dateTime(new Date(detail.created_at), { dateStyle: 'medium', timeStyle: 'short' })}`
              : ' '}
          </DialogDescription>
        </DialogHeader>
        {failed ? (
          <p role="alert" className="text-body text-destructive">{t('detailFailed')}</p>
        ) : !detail ? (
          <Loader2 className="mx-auto size-5 animate-spin text-primary" aria-hidden="true" />
        ) : (
          <ActivityDetailBody detail={detail} onClose={onClose} />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The full entry: message, reply, knowledge used, flags, numbers and a link to the conversation. */
export function ActivityDetailBody({ detail, onClose }: { detail: ActivityDetail; onClose: () => void }) {
  const t = useTranslations('Agents.activity');
  const format = useFormatter();
  const { reasonLabel } = useActivityLabels();
  const number = (n: number) => format.number(n);
  // Only what was recorded: a skipped message has no model, tokens or time to show.
  const facts: Array<[string, string]> = [];
  if (detail.confidence !== null) facts.push([t('confidence'), format.number(detail.confidence, { style: 'percent' })]);
  if (detail.provider) facts.push([t('provider'), detail.provider]);
  if (detail.model) facts.push([t('model'), detail.model]);
  if (detail.total_tokens > 0) {
    facts.push([t('tokens'), t('tokensValue', {
      total: number(detail.total_tokens), prompt: number(detail.prompt_tokens), completion: number(detail.completion_tokens),
    })]);
  }
  if (detail.latency_ms !== null) facts.push([t('latency'), t('latencyValue', { seconds: format.number(detail.latency_ms / 1000, { maximumFractionDigits: 1 }) })]);

  return (
    <div className="min-w-0 space-y-5 text-body">
      <div className="flex min-w-0 flex-col items-center gap-2 text-center">
        <AppIcon {...OUTCOME_ICON[detail.outcome]} />
        <div className="min-w-0">
          <p className="text-headline text-foreground">{t(`outcomes.${detail.outcome}`)}</p>
          <p className="break-words text-body text-muted-foreground">{reasonLabel(detail.reason)}</p>
        </div>
      </div>

      <div className="flex min-w-0 flex-col gap-3">
        <section className="flex max-w-[85%] flex-col items-start gap-1 self-start">
          <h3 className="px-3 text-footnote font-medium text-muted-foreground">{t('message')}</h3>
          <p className="max-w-full whitespace-pre-wrap break-words rounded-[18px] bg-muted px-4 py-2.5 text-foreground">{detail.customer_text || t('noPreview')}</p>
        </section>
        <section className="flex max-w-[85%] flex-col items-end gap-1 self-end">
          <h3 className="px-3 text-footnote font-medium text-muted-foreground">{t('aiReply')}</h3>
          {detail.reply_text
            ? <p className="max-w-full whitespace-pre-wrap break-words rounded-[18px] bg-primary/10 px-4 py-2.5 text-foreground">{detail.reply_text}</p>
            : <p className="px-3 text-muted-foreground">{t('noReply')}</p>}
        </section>
      </div>

      <GroupedList header={<h3>{t('sources')}</h3>}>
        {detail.sources.length
          ? detail.sources.map((s) => (
              <div key={s.document_id} className={cn(ROW_HAIRLINE, 'break-words px-4 py-2.5 text-foreground')}>{s.title || t('untitled')}</div>
            ))
          : <p className="px-4 py-2.5 text-muted-foreground">{t('noSources')}</p>}
      </GroupedList>
      <GroupedList header={<h3>{t('flags')}</h3>}>
        {detail.guard_flags.length
          ? detail.guard_flags.map((f) => (
              <div key={f} className={cn(ROW_HAIRLINE, 'px-4 py-2.5 text-foreground')}>{t.has(`flagNames.${f}`) ? t(`flagNames.${f}`) : t('flagNames.other')}</div>
            ))
          : <p className="px-4 py-2.5 text-muted-foreground">{t('noFlags')}</p>}
      </GroupedList>

      {facts.length > 0 && <GroupedList>
        <dl>
          {facts.map(([label, value]) => (
            <div key={label} className={cn(ROW_HAIRLINE, 'flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-0.5 px-4 py-2.5')}>
              <dt className="text-foreground">{label}</dt>
              <dd className="ms-auto min-w-0 break-words text-end text-muted-foreground">{value}</dd>
            </div>
          ))}
        </dl>
      </GroupedList>}

      <div className="flex flex-wrap justify-end gap-2">
        {detail.conversation_id && (
          <AreaLink hide href={`/inbox?c=${encodeURIComponent(detail.conversation_id)}`} className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11 sm:min-h-8')}>
            {t('openConversation')}
          </AreaLink>
        )}
        <Button type="button" className="min-h-11 sm:min-h-8" onClick={onClose}>{t('close')}</Button>
      </div>
    </div>
  );
}
