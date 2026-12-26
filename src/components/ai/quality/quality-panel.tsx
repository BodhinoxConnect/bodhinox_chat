'use client';

// AI page, Quality tab (admins with 'ai.settings'; it shows customer text):
// the four outcomes of suggested replies as one split, a by-day chart, the
// safety checks that fired, team ratings, and the recent AI replies (suggested
// and sent by agents) with filters and helpful / not helpful buttons. Every
// number comes from what the app records (GET /api/ai/quality/dashboard);
// ratings are saved per member (PUT /api/ai/quality/ratings).

import { useCallback, useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { MessageSquare, ShieldCheck, ThumbsDown, ThumbsUp } from 'lucide-react';
import { AreaLink } from '@/components/auth/area-link';
import { GROUP_SURFACE, ROW_HAIRLINE, SectionHead, SplitBar } from '@/components/ai/kit/page-kit';
import { authFetch } from '@/lib/auth/client';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { applyVote, OUTCOMES, REPLY_FILTERS, share, type QualityReplyView, type QualityView, type ReplyFilter } from './quality-view';

const OUTCOME_COLOR = { accepted: 'var(--tile-green)', edited: 'var(--tile-blue)', rejected: 'var(--tile-red)', unused: 'var(--tile-gray)' } as const;
const RESULT_VARIANT = { accepted: 'secondary', edited: 'outline', rejected: 'destructive', shown: 'outline', sent: 'secondary' } as const;

export function QualityPanel({ onWriteAnswer }: { onWriteAnswer?: (question: string) => void }) {
  const t = useTranslations('AiStudio.quality');
  const tc = useTranslations('AiStudio.common');
  const format = useFormatter();
  const [filter, setFilter] = useState<ReplyFilter>('all');
  const [view, setView] = useState<QualityView | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<QualityReplyView | null>(null);
  const [voting, setVoting] = useState<string | null>(null);

  const load = useCallback(async (f: ReplyFilter) => {
    setFailed(false);
    try {
      const res = await authFetch(`/api/ai/quality/dashboard?filter=${f}`, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setView(await res.json());
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(filter); }, [load, filter]);

  const vote = async (reply: QualityReplyView, v: 'up' | 'down') => {
    const next = reply.my_vote === v ? null : v;
    setVoting(reply.id);
    try {
      const res = await authFetch('/api/ai/quality/ratings', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: reply.kind, id: reply.id, vote: next }),
      });
      if (!res.ok) throw new Error();
      setView((current) => (current ? applyVote(current, reply.id, next) : current));
      setOpen((o) => (o && o.id === reply.id ? { ...o, my_vote: next } : o));
      toast.success(next === null ? t('toasts.cleared') : next === 'up' ? t('toasts.up') : t('toasts.down'));
    } catch {
      toast.error(tc('failed'));
    } finally {
      setVoting(null);
    }
  };

  if (failed) {
    return (
      <InlineError message={tc('loadFailed')} onRetry={() => void load(filter)} />
    );
  }
  if (!view) return <PageLoading rows={5} />;

  const o = view.outcomes;
  const shown = o.accepted + o.edited + o.rejected + o.unused;
  const max = Math.max(1, ...view.daily.map((d) => d.shown));
  const busiest = Math.max(0, ...view.daily.map((d) => d.shown));
  const rated = view.ratings.up + view.ratings.down;
  const safetyTotal = view.safety.reduce((n, s) => n + s.count, 0);
  const dayLabel = (day: string) => format.dateTime(new Date(`${day}T12:00:00`), { day: 'numeric', month: 'short' });
  const ticks = view.daily.length ? [0, Math.floor(view.daily.length / 3), Math.floor((2 * view.daily.length) / 3), view.daily.length - 1] : [];

  return (
    <div className="min-w-0 space-y-6">
      <div className="space-y-3">
        <SectionHead title={t('windowTitle', { days: view.window_days })} body={<span className="tabular-nums">{t('shown', { n: format.number(shown) })}</span>} />
        <div className={cn(GROUP_SURFACE, 'overflow-hidden')}>
          {/* The rows below name every colour, so the bar's own legend is hidden. */}
          <SplitBar
            className="space-y-0 p-4 [&>ul]:hidden"
            parts={OUTCOMES.map((k) => ({ key: k, label: t(`outcomes.${k}.label`), value: o[k], color: OUTCOME_COLOR[k] }))}
          />
          <ul className="divide-y divide-separator border-t border-separator lg:grid lg:grid-cols-4 lg:divide-x lg:divide-y-0">
            {OUTCOMES.map((k) => (
              <li key={k} className="flex min-w-0 items-start gap-3 px-4 py-3 lg:flex-col lg:justify-between lg:gap-2">
                <div className="flex min-w-0 flex-1 items-start gap-2 lg:flex-none">
                  <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full" style={{ backgroundColor: OUTCOME_COLOR[k] }} />
                  <span className="min-w-0">
                    <span className="block text-body">{t(`outcomes.${k}.label`)}</span>
                    <span className="block text-footnote text-muted-foreground">{t(`outcomes.${k}.hint`)}</span>
                  </span>
                </div>
                <div className="flex shrink-0 flex-col items-end lg:items-start lg:ps-4">
                  <strong className="text-[1.625rem] leading-8 font-bold tracking-tight tabular-nums">{format.number(o[k])}</strong>
                  <span className="text-footnote text-muted-foreground tabular-nums">{t('pctOf', { n: share(o[k], shown) })}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(280px,1fr)] lg:gap-3.5">
        <section className="flex min-w-0 flex-col gap-1.5" aria-labelledby="ai-q-chart">
          <h2 id="ai-q-chart" className="px-4 text-headline">{t('chartDay')}</h2>
          <div className={cn(GROUP_SURFACE, 'flex flex-1 flex-col gap-2 p-4')}>
            <div className="relative min-h-[170px] flex-1" role="img" aria-label={t('dayChartLabel', { max: busiest })}>
              <span aria-hidden className="absolute inset-x-0 top-[6%] border-t border-dashed border-separator" />
              <span aria-hidden className="absolute inset-x-0 top-[53%] border-t border-dashed border-separator" />
              <div className="absolute inset-0 flex items-end gap-0.5 border-b border-separator sm:gap-1">
                {view.daily.map((d) => (
                  <div key={d.day} title={t('dayBar', { day: dayLabel(d.day), n: d.shown })} className="flex h-full min-w-0 flex-1 items-end justify-center">
                    <span className={cn('block w-full max-w-4 rounded-t-[4px]', d.shown > 0 ? 'bg-primary' : 'bg-muted')} style={{ height: `max(3px, ${(d.shown / max) * 94}%)` }} />
                  </div>
                ))}
              </div>
            </div>
            <div className="flex justify-between text-footnote text-muted-foreground">
              {ticks.map((i) => <span key={i}>{dayLabel(view.daily[i].day)}</span>)}
            </div>
          </div>
          <p className="px-4 text-footnote text-muted-foreground">{t('busiest', { max: busiest })}</p>
        </section>

        <section aria-labelledby="ai-q-safety">
          <GroupedList
            header={
              <div className="flex items-center justify-between gap-2">
                <h2 id="ai-q-safety" className="text-headline text-foreground">{t('safetyTitle')}</h2>
                <span className="inline-flex shrink-0 items-center gap-1 text-subhead tabular-nums"><ShieldCheck className="size-3.5" aria-hidden />{format.number(safetyTotal)}</span>
              </div>
            }
            footer={t('safetyNote')}
          >
            <ul>
              {view.safety.map((s) => (
                <li key={s.check} className={cn(ROW_HAIRLINE, 'flex min-h-11 items-center justify-between gap-3 px-4 py-2.5 text-body')}>
                  <span className="min-w-0">{t(`checks.${s.check}`)}</span>
                  <span className="shrink-0 text-muted-foreground tabular-nums">{format.number(s.count)}</span>
                </li>
              ))}
            </ul>
          </GroupedList>
        </section>
      </div>

      <section className={cn(GROUP_SURFACE, 'p-4')} aria-labelledby="ai-q-ratings">
        <h2 id="ai-q-ratings" className="text-headline">{t('ratingsTitle')}</h2>
        <p className="mt-2 text-[1.75rem] leading-9 font-bold tracking-tight tabular-nums">{t('helpfulPct', { n: share(view.ratings.up, rated) })}</p>
        <div className="my-3 flex flex-wrap gap-x-4 gap-y-1.5 text-subhead text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 tabular-nums"><ThumbsUp className="size-3.5" aria-hidden /><b className="text-foreground">{format.number(view.ratings.up)}</b> {t('helpful')}</span>
          <span className="inline-flex items-center gap-1.5 tabular-nums"><ThumbsDown className="size-3.5" aria-hidden /><b className="text-foreground">{format.number(view.ratings.down)}</b> {t('notHelpful')}</span>
        </div>
        <div className={cn('h-2 overflow-hidden rounded-full', rated ? 'bg-(--tile-red)' : 'bg-muted')} aria-hidden>
          <i className="block h-full bg-(--tile-green)" style={{ width: `${rated ? (view.ratings.up / rated) * 100 : 0}%` }} />
        </div>
        {rated === 0 && <p className="mt-2 text-footnote text-muted-foreground">{t('noRatings')}</p>}
      </section>

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4">
          <h2 className="text-headline">{t('repliesTitle')}</h2>
          <Select value={filter} onValueChange={(v) => { if (v) setFilter(v as ReplyFilter); }}>
            <SelectTrigger aria-label={t('filterLabel')} className="min-h-11 rounded-full border-transparent bg-muted ps-4 pe-3 text-body sm:min-h-9">
              <SelectValue>{(v: string) => t(`filters.${v}`)}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {REPLY_FILTERS.map((f) => <SelectItem key={f} value={f}>{t(`filters.${f}`)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        {view.replies.length === 0 ? (
          <EmptyState
            icon={MessageSquare}
            title={t('nothing')}
            body={filter === 'all' ? t('nothingYet') : t('nothingBody')}
            action={filter !== 'all' ? <Button type="button" variant="outline" onClick={() => setFilter('all')}>{t('showAll')}</Button> : undefined}
          />
        ) : (
          <ul className={cn(GROUP_SURFACE, 'overflow-hidden')} aria-label={t('repliesTitle')}>
            {view.replies.map((r) => {
              const name = r.contact_name || t('unknownContact');
              const contentId = `ai-q-reply-${r.kind}-${r.id}`;
              return (
                <li key={`${r.kind}:${r.id}`} className={cn(ROW_HAIRLINE, 'flex flex-col not-first:before:start-16 sm:flex-row sm:items-center')}>
                  <button type="button" onClick={() => setOpen(r)} aria-label={t('openReply', { name })} aria-describedby={contentId}
                    className="flex min-w-0 items-start gap-3 px-4 py-3 text-start sm:flex-1 outline-none transition-colors duration-150 hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50 active:bg-muted">
                    <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-subhead font-semibold uppercase">{name.slice(0, 1)}</span>
                    <span id={contentId} className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex flex-wrap items-baseline justify-between gap-x-2">
                        <strong className="min-w-0 truncate text-body font-semibold">{name}</strong>
                        <span className="text-footnote text-muted-foreground tabular-nums">{format.dateTime(new Date(r.created_at), { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</span>
                      </span>
                      <span className="truncate text-body font-medium">{r.question || '—'}</span>
                      <span className="line-clamp-2 break-words text-subhead text-muted-foreground">{r.answer}</span>
                      <span className="text-footnote text-muted-foreground">
                        {t(`results.${r.outcome}`)} · {r.kind === 'agent' ? (r.by ?? t('agentReply')) : t('suggestion')}
                      </span>
                    </span>
                  </button>
                  <div className="flex shrink-0 items-center justify-end gap-1 px-2 pb-1 sm:pb-0">
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={t('rateUp')} title={t('rateUp')} aria-pressed={r.my_vote === 'up'} disabled={voting === r.id}
                      className={cn('size-11 rounded-full sm:size-9', r.my_vote === 'up' && 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 [&_svg]:fill-current')} onClick={() => void vote(r, 'up')}>
                      <ThumbsUp aria-hidden />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={t('rateDown')} title={t('rateDown')} aria-pressed={r.my_vote === 'down'} disabled={voting === r.id}
                      className={cn('size-11 rounded-full sm:size-9', r.my_vote === 'down' && 'bg-destructive/15 text-destructive [&_svg]:fill-current')} onClick={() => void vote(r, 'down')}>
                      <ThumbsDown aria-hidden />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {open && (
        <Dialog open onOpenChange={(v) => { if (!v) setOpen(null); }}>
          <DialogContent className="max-h-[90vh] overflow-y-auto border-border bg-popover sm:max-w-lg">
            <DialogHeader><DialogTitle>{t('detail.title', { name: open.contact_name || t('unknownContact') })}</DialogTitle></DialogHeader>
            <div className="flex flex-wrap items-center gap-1.5 text-footnote">
              <Badge variant="outline" className="rounded-full">{open.kind === 'agent' ? t('agentReply') : t('suggestion')}</Badge>
              <Badge variant={RESULT_VARIANT[open.outcome]} className="rounded-full">{t(`results.${open.outcome}`)}</Badge>
              <span className="text-muted-foreground">{format.dateTime(new Date(open.created_at), { dateStyle: 'medium', timeStyle: 'short' })}</span>
            </div>
            <div className="me-8 space-y-1">
              <small className="block px-3.5 text-footnote text-muted-foreground">{t('detail.asked', { name: open.contact_name || t('unknownContact') })}</small>
              <p className="w-fit max-w-full rounded-2xl rounded-ss-md bg-muted px-3.5 py-2.5 text-body whitespace-pre-wrap break-words">{open.question || '—'}</p>
            </div>
            <div className="ms-8 flex flex-col items-end gap-1">
              <small className="px-3.5 text-footnote text-muted-foreground">{open.kind === 'agent' ? t('detail.agentReplied', { name: open.by ?? t('agentReply') }) : t('detail.suggested')}</small>
              <p className="max-w-full rounded-2xl rounded-ee-md bg-primary-soft px-3.5 py-2.5 text-body whitespace-pre-wrap break-words">{open.answer}</p>
            </div>
            <GroupedList>
              <dl>
                {[
                  { key: 'source', label: t('detail.source'), value: open.source ?? '—' },
                  { key: 'by', label: open.kind === 'agent' ? t('detail.agent') : t('detail.shownTo'), value: open.by ?? '—' },
                  { key: 'rating', label: t('detail.rating'), value: open.my_vote === 'up' ? t('rateUp') : open.my_vote === 'down' ? t('rateDown') : t('detail.notRated') },
                ].map((row) => (
                  <div key={row.key} className={cn(ROW_HAIRLINE, 'flex min-h-11 flex-wrap items-center justify-between gap-x-4 px-4 py-2.5 text-body')}>
                    <dt>{row.label}</dt>
                    <dd className="min-w-0 break-words text-muted-foreground">{row.value}</dd>
                  </div>
                ))}
              </dl>
            </GroupedList>
            <DialogFooter>
              {open.conversation_id && (
                <AreaLink hide href={`/inbox?c=${encodeURIComponent(open.conversation_id)}`} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
                  {t('detail.openConversation')}
                </AreaLink>
              )}
              {onWriteAnswer && open.question && (
                <Button type="button" onClick={() => { const q = open.question ?? ''; setOpen(null); onWriteAnswer(q); }}>{t('detail.writeBetter')}</Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
