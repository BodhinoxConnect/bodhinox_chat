'use client';

// Instagram > Posts, Calendar (v3.3-e): a month of posts in the workspace time zone. With a mouse on a wide screen it is a grid,
// and a waiting post is dragged to another day; everywhere else it is a list of the days that have posts. "Move to another day" on
// every waiting post does the same with the keyboard, a finger or a screen reader. A move names the version it saw: when the post
// was changed meanwhile, its newest version is shown and nothing is moved.
import { useEffect, useRef, useState } from 'react';
import { DndContext, DragOverlay, PointerSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { Ban, CalendarClock, CalendarDays, Check, ChevronLeft, ChevronRight, Clock, Loader2, Pencil, TriangleAlert, type LucideIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { DatePicker } from '@/components/ui/date-picker';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { FormRow, FormRows } from '@/components/ui/form-rows';
import { GroupedList } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { useMatchMedia } from '@/hooks/use-match-media';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { useFormatter } from '@/lib/format/use-formatter';
import { dayInZone, isoToZonedInput, toZonedInput, zonedInputToIso } from '@/lib/time/workspace-time';
import { cn } from '@/lib/utils';
import { isChangeable, isMoving, movePost, POST_LIMITS, shownStatus, type PostStatus, type PostView } from './post-api';
import { addDays, postMoment, postsByDay, sameTimeOn, shiftMonth } from './post-days';
import { PostRow, usePostName } from './post-row';
import { usePostTexts } from './post-texts';
import { useZonedMoment } from './post-time';

/** Posts a day shows before "more". */
const PER_DAY = 3;
const ICONS: Record<Exclude<PostStatus, 'preparing'>, LucideIcon> = {
  draft: Pencil, scheduled: Clock, publishing: Loader2, published: Check, failed: TriangleAlert, needs_look: TriangleAlert, cancelled: Ban,
};

export function PostCalendar({ month, days, posts, loading, failed, canEdit, accountLabel, onMonth, onRetry, onOpen, onPost, onMoved }: {
  /** YYYY-MM; `days` are its whole weeks. */
  month: string;
  days: string[];
  posts: PostView[];
  loading: boolean;
  failed: boolean;
  canEdit: boolean;
  accountLabel: (post: PostView) => string;
  /** Null: the month of today. */
  onMonth: (month: string | null) => void;
  onRetry: () => void;
  onOpen: (id: string) => void;
  /** A newer version of a post in the list. */
  onPost: (post: PostView) => void;
  /** The days are read again, without clearing them. */
  onMoved: () => void;
}) {
  const t = useTranslations('InstagramPosts.calendar');
  const tSheet = useTranslations('InstagramPosts.sheet');
  const tPosts = useTranslations('InstagramPosts');
  const texts = usePostTexts();
  const nameOf = usePostName();
  const format = useFormatter();
  const { timeZone, formatDate } = useWorkspaceTime();
  const zonedMoment = useZonedMoment();
  const grid = useMatchMedia('(min-width: 1024px) and (pointer: fine)');
  const now = new Date();
  const today = dayInZone(now, timeZone);

  const [asking, setAsking] = useState<{ post: PostView; at: string; problem: string | null } | null>(null);
  const [notice, setNotice] = useState<{ text: string; postId: string } | null>(null);
  // Where a post is shown while its move is being saved.
  const [saving, setSaving] = useState<{ id: string; at: string } | null>(null);
  const running = useRef(false);

  const movable = (post: PostView) => canEdit && isChangeable(post) && !!post.scheduledAt && !isMoving(post, now);
  /** `at`: a date field's value, in the workspace zone. */
  const move = async (post: PostView, at: string) => {
    if (running.current) return;
    running.current = true;
    setNotice(null);
    setSaving({ id: post.id, at });
    // What a person can put right is said in the window that asks for the time, also after a drag.
    const ask = (problem: string) => setAsking({ post, at, problem });
    try {
      const moment = await zonedMoment(at);
      if ('code' in moment) return ask(moment.code);
      const answer = await movePost(post, moment.at);
      const newest = answer.ok ? answer.data.post : answer.post;
      if (!newest) {
        // No answer: it may have moved, so the days are read again.
        if (!answer.ok && answer.code === 'network') onMoved();
        return ask(answer.ok ? 'generic' : answer.code);
      }
      setAsking(null);
      onPost(newest);
      if (answer.ok) {
        const text = { date: formatDate(newest.scheduledAt, 'date'), time: formatDate(newest.scheduledAt, 'time') };
        toast.success(t('moved', text));
        onMoved();
      } else {
        const publishing = answer.code === 'not_changeable' && ['preparing', 'publishing'].includes(newest.status);
        setNotice({ postId: newest.id, text: answer.code === 'version_changed' ? t('changed') : publishing ? t('publishing') : texts.error(answer.code) });
      }
    } finally {
      running.current = false;
      setSaving(null);
    }
  };
  const ask = (post: PostView) => setAsking({ post, at: isoToZonedInput(post.scheduledAt, timeZone), problem: null });

  const shown = saving ? posts.map((post) => (post.id === saving.id ? { ...post, scheduledAt: zonedInputToIso(saving.at, timeZone) ?? post.scheduledAt } : post)) : posts;
  const byDay = postsByDay(shown, timeZone);
  const dayName = (day: string, options: DayFormat) => format.dateTime(new Date(`${day}T12:00:00Z`), { ...options, timeZone: 'UTC' });
  const fullDay = (day: string) => dayName(day, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const heading = dayName(`${month}-01`, { month: 'long', year: 'numeric' });
  const arrow = 'size-11 sm:size-9';

  return (
    <section aria-label={heading} data-testid="post-calendar" className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 aria-live="polite" className="me-auto text-lg font-semibold">{heading}</h2>
        <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={() => { setNotice(null); onMonth(null); }}>{t('today')}</Button>
        <span className="flex">
          <Button type="button" variant="ghost" size="icon" className={arrow} aria-label={t('previous')} onClick={() => { setNotice(null); onMonth(shiftMonth(month, -1)); }}><ChevronLeft className="size-5 rtl:-scale-x-100" aria-hidden /></Button>
          <Button type="button" variant="ghost" size="icon" className={arrow} aria-label={t('next')} onClick={() => { setNotice(null); onMonth(shiftMonth(month, 1)); }}><ChevronRight className="size-5 rtl:-scale-x-100" aria-hidden /></Button>
        </span>
      </div>
      {notice && (
        <div role="alert" data-testid="move-notice" className="flex flex-wrap items-center gap-2 rounded-2xl bg-muted/60 p-3 text-sm">
          <span className="min-w-0 flex-1">{notice.text}</span>
          <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => onOpen(notice.postId)}>{tSheet('showPost')}</Button>
        </div>
      )}
      {failed ? <InlineError message={tPosts('loadFailed')} onRetry={onRetry} />
        : loading ? <PageLoading rows={4} />
        : grid ? (
          <MonthGrid days={days} month={month} today={today} byDay={byDay} movable={movable} savingId={saving?.id ?? null} dayName={dayName} fullDay={fullDay}
            onOpen={onOpen} onAsk={ask} onDrop={(post, day) => void move(post, sameTimeOn(day, post.scheduledAt!, timeZone))} />
        ) : (
          <DayList days={days.filter((day) => day.startsWith(month) && (byDay.has(day) || day === today))} today={today} byDay={byDay} movable={movable}
            fullDay={fullDay} accountLabel={accountLabel} onOpen={onOpen} onAsk={ask} />
        )}
      {asking && (
        <Dialog open onOpenChange={(open) => { if (!open && !running.current) setAsking(null); }}>
          <DialogContent data-testid="move-post" className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{t('move')}</DialogTitle>
              <DialogDescription dir="auto" className="line-clamp-2 [overflow-wrap:anywhere]">{nameOf(asking.post)}</DialogDescription>
            </DialogHeader>
            <FormRows>
              <FormRow label={tSheet('time')} htmlFor="move-post-time" help={timeZone.replace(/_/g, ' ')}>
                <DatePicker time id="move-post-time" label={tSheet('time')} variant="field" className="w-56 max-w-full" value={asking.at} disabled={!!saving}
                  onChange={(at) => setAsking({ ...asking, at, problem: null })} today={today} min={toZonedInput(now, timeZone)}
                  max={toZonedInput(new Date(now.getTime() + POST_LIMITS.daysAhead * 86_400_000), timeZone)} />
              </FormRow>
            </FormRows>
            {asking.problem && <p role="alert" className="text-sm text-destructive">{texts.error(asking.problem)}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={!!saving} onClick={() => setAsking(null)}>{t('cancel')}</Button>
              <Button type="button" className="min-h-11 sm:min-h-9" disabled={!!saving || !asking.at} onClick={() => void move(asking.post, asking.at)}>
                {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('save')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}

interface DaysProps {
  today: string;
  byDay: Map<string, PostView[]>;
  movable: (post: PostView) => boolean;
  fullDay: (day: string) => string;
  onOpen: (id: string) => void;
  onAsk: (post: PostView) => void;
}

/** The days that have posts, and today, one under the other. */
function DayList({ days, today, byDay, movable, fullDay, accountLabel, onOpen, onAsk }: DaysProps & { days: string[]; accountLabel: (post: PostView) => string }) {
  const t = useTranslations('InstagramPosts.calendar');
  const list = useRef<HTMLOListElement>(null);
  // A month opens where today is, when that is below the screen.
  useEffect(() => { list.current?.querySelector('[aria-current=date]')?.scrollIntoView({ block: 'nearest' }); }, []);
  if (!days.length) return <EmptyState icon={CalendarDays} title={t('emptyMonth')} />;
  return (
    <ol ref={list} className="space-y-4">
      {days.map((day) => (
        <li key={day} data-day={day} aria-current={day === today ? 'date' : undefined} className="scroll-mb-24 space-y-1.5">
          <h3 className="flex flex-wrap items-baseline gap-x-2 px-1 text-sm font-semibold">
            {fullDay(day)}{day === today && <span className="text-xs font-medium text-primary">{t('today')}</span>}
          </h3>
          {byDay.has(day) ? (
            <GroupedList>
              {byDay.get(day)!.map((post) => (
                <PostRow key={post.id} post={post} accountLabel={accountLabel(post)} onOpen={() => onOpen(post.id)} onMove={movable(post) ? () => onAsk(post) : undefined} />
              ))}
            </GroupedList>
          ) : <p className="px-1 text-sm text-muted-foreground">{t('emptyDay')}</p>}
        </li>
      ))}
    </ol>
  );
}

type DayFormat = Pick<Intl.DateTimeFormatOptions, 'weekday' | 'day' | 'month' | 'year'>;
const silent = { onDragStart: () => undefined, onDragOver: () => undefined, onDragEnd: () => undefined, onDragCancel: () => undefined };

function MonthGrid({ days, month, today, byDay, movable, savingId, dayName, fullDay, onOpen, onAsk, onDrop }: DaysProps & {
  days: string[];
  month: string;
  savingId: string | null;
  dayName: (day: string, options: DayFormat) => string;
  onDrop: (post: PostView, day: string) => void;
}) {
  const [dragged, setDragged] = useState<PostView | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const last = addDays(today, POST_LIMITS.daysAhead);
  const end = ({ active, over }: DragEndEvent) => {
    setDragged(null);
    const day = over && String(over.id);
    const from = [...byDay].find(([, posts]) => posts.some((post) => post.id === active.id));
    const post = from?.[1].find((one) => one.id === active.id);
    if (day && from && post && from[0] !== day) onDrop(post, day);
  };
  return (
    // The drag is for the mouse only and its result is said by the page, so dnd-kit's own (English) announcements stay out.
    <DndContext id="post-calendar" sensors={sensors} accessibility={{ announcements: silent, screenReaderInstructions: { draggable: '' } }}
      onDragStart={({ active }) => setDragged([...byDay.values()].flat().find((post) => post.id === active.id) ?? null)} onDragEnd={end} onDragCancel={() => setDragged(null)}>
      <div className="overflow-hidden rounded-2xl bg-card ring-1 ring-separator">
        <table className="w-full table-fixed border-collapse">
          <thead>
            <tr>{days.slice(0, 7).map((day) => (
              <th key={day} scope="col" abbr={dayName(day, { weekday: 'long' })} className="px-2 py-1.5 text-start text-xs font-medium text-muted-foreground">{dayName(day, { weekday: 'short' })}</th>
            ))}</tr>
          </thead>
          <tbody>
            {Array.from({ length: days.length / 7 }, (_, week) => (
              <tr key={week} className="border-t border-separator">
                {days.slice(week * 7, week * 7 + 7).map((day) => (
                  <DayCell key={day} day={day} inMonth={day.startsWith(month)} today={day === today} dropAllowed={day >= today && day <= last} posts={byDay.get(day) ?? []}
                    movable={movable} savingId={savingId} fullDay={fullDay} onOpen={onOpen} onAsk={onAsk} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <DragOverlay dropAnimation={null}>{dragged && <div className="rounded-lg bg-card shadow-lg ring-1 ring-separator"><ChipFace post={dragged} /></div>}</DragOverlay>
    </DndContext>
  );
}

function DayCell({ day, inMonth, today, dropAllowed, posts, movable, savingId, fullDay, onOpen, onAsk }: Omit<DaysProps, 'today' | 'byDay'> & {
  day: string; inMonth: boolean; today: boolean; dropAllowed: boolean; posts: PostView[]; savingId: string | null;
}) {
  const t = useTranslations('InstagramPosts.calendar');
  const { setNodeRef, isOver } = useDroppable({ id: day, disabled: !dropAllowed });
  const [all, setAll] = useState(false);
  const shown = all ? posts : posts.slice(0, PER_DAY);
  return (
    <td ref={setNodeRef} data-day={day} aria-current={today ? 'date' : undefined}
      className={cn('h-28 border-separator p-1 align-top transition-colors not-first:border-s', !inMonth && 'bg-muted/40', isOver && 'bg-primary/10 ring-2 ring-primary/50 ring-inset')}>
      <time dateTime={day} className={cn('mb-1 grid size-6 place-items-center rounded-full text-xs tabular-nums',
        today ? 'bg-primary font-semibold text-primary-foreground' : inMonth ? 'text-foreground' : 'text-muted-foreground')}>
        <span aria-hidden>{Number(day.slice(8))}</span><span className="sr-only">{fullDay(day)}</span>
      </time>
      {posts.length > 0 && (
        <ul className="space-y-1">
          {shown.map((post) => <Chip key={post.id} post={post} movable={movable(post)} saving={savingId === post.id} onOpen={() => onOpen(post.id)} onAsk={() => onAsk(post)} />)}
        </ul>
      )}
      {posts.length > PER_DAY && (
        <button type="button" aria-expanded={all} onClick={() => setAll((on) => !on)}
          className="mt-1 w-full rounded-md px-1.5 py-1 text-start text-xs font-medium text-primary outline-none hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring/50">
          {all ? t('less') : t('more', { count: posts.length - PER_DAY })}
        </button>
      )}
    </td>
  );
}

function ChipFace({ post }: { post: PostView }) {
  const t = useTranslations('InstagramPosts');
  const { formatDate } = useWorkspaceTime();
  const status = shownStatus(post, new Date());
  const Icon = ICONS[status];
  const bad = status === 'failed' || status === 'needs_look';
  return (
    <span className={cn('block px-1.5 py-1 text-xs', status === 'cancelled' && 'text-muted-foreground')}>
      <span className="flex items-center gap-1 text-muted-foreground tabular-nums">
        <Icon className={cn('size-3 shrink-0', bad ? 'text-destructive' : status === 'published' && 'text-primary')} aria-hidden />
        <span className="truncate">{formatDate(postMoment(post), 'time')}</span>
        <span className="sr-only">{t(`status.${status}`)}</span>
      </span>
      <span dir="auto" className={cn('block truncate font-medium', status === 'cancelled' && 'line-through')}>{usePostName()(post)}</span>
    </span>
  );
}

function Chip({ post, movable, saving, onOpen, onAsk }: { post: PostView; movable: boolean; saving: boolean; onOpen: () => void; onAsk: () => void }) {
  const t = useTranslations('InstagramPosts.calendar');
  const name = usePostName()(post);
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: post.id, disabled: !movable || saving });
  return (
    <li ref={setNodeRef} data-post={post.id} aria-busy={saving || undefined}
      className={cn('group/chip relative rounded-lg bg-muted transition-opacity hover:bg-foreground/10', (isDragging || saving) && 'opacity-50')}>
      <button type="button" onClick={onOpen} {...listeners} title={name}
        className={cn('block w-full rounded-lg text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/50', movable && 'cursor-grab')}>
        <ChipFace post={post} />
      </button>
      {movable && (
        <button type="button" aria-label={t('moveNamed', { post: name })} title={t('move')} onClick={onAsk}
          className="absolute end-0.5 top-0.5 grid size-6 place-items-center rounded-md bg-card text-foreground opacity-0 shadow-sm outline-none group-focus-within/chip:opacity-100 group-hover/chip:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50">
          <CalendarClock className="size-3.5" aria-hidden />
        </button>
      )}
    </li>
  );
}
