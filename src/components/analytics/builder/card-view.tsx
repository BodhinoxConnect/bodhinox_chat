'use client';

/** One chart of a member's dashboard: its name, the chart-type button, the menu, the chart and what a reader has to know about it. */

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { ArrowLeft, ArrowRight, ChevronLeft, Copy, Download, Ellipsis, ImageDown, Maximize2, Pencil, Trash2, UnfoldVertical, FoldVertical, StretchHorizontal, UnfoldHorizontal } from 'lucide-react';
import { toast } from 'sonner';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { downloadCsv } from '@/components/analytics/insights/csv';
import { useAnalyticsFilters } from '@/components/analytics/insights/context';
import { Loadable } from '@/components/analytics/insights/parts';
import type { ChartPoint } from '@/components/analytics/insights/point-sheet';
import { Viz } from '@/components/analytics/viz/viz';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub,
  DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useAuth } from '@/hooks/use-auth';
import { MAX_FILTER_KEYS, MAX_FILTERS, MAX_ROWS, MEASURES, SOURCES, type MeasureId } from '@/lib/analytics/explore/catalogue';
import { CARD_WIDTHS, type CardFilter, type CardSize, type DashboardCard } from '@/lib/analytics/explore/dashboard';
import { setKind, shapeOf } from '@/lib/analytics/explore/dashboard-ops';
import { appliedTo, drilled, insideOf, markFilter, type DrillStep } from '@/lib/analytics/explore/drill';
import { MAX_HEIGHT, MIN_HEIGHT, ROW } from '@/lib/analytics/explore/layout';
import type { ExploreAnswer, ExploreFilter } from '@/lib/analytics/explore/types';
import { bestKind, misfit, type VizData, type VizKind } from '@/lib/analytics/viz';
import { hasMinRole } from '@/lib/auth/roles';
import { cn } from '@/lib/utils';
import { FocusView } from './focus-view';
import { KindMenu } from './kind-menu';
import { useMarkMenu } from './mark-menu';
import { savePicture } from './picture';
import { bucketOf, toCsvRows, toViz } from './to-viz';
import { queryOf, questionKey, withChannel, type ExploreState } from './use-explore';
import { useExploreWords, useVizFormat } from './words';

export type PickedPoint = ChartPoint & { expected?: number };

export interface CardViewProps {
  card: DashboardCard;
  answer: ExploreAnswer | undefined;
  state: Pick<ExploreState, 'range' | 'loading' | 'refreshing' | 'error' | 'retry'>;
  /** The filters of the page. */
  page?: readonly CardFilter[];
  onPage?: (page: CardFilter[]) => void;
  /** The marks opened one inside the other. */
  steps?: readonly DrillStep[];
  onSteps?: (steps: DrillStep[]) => void;
  /** Nothing about the chart can be changed; looking into it still works. */
  locked?: boolean;
  first?: boolean;
  last?: boolean;
  onChange: (card: DashboardCard) => void;
  onEdit: () => void;
  /** Missing when the dashboard is full. */
  onDuplicate?: () => void;
  onRemove: () => void;
  onMove: (by: -1 | 1) => void;
  /** Widens the card over the empty space beside it. */
  onFill: () => void;
  onPick: (point: PickedPoint) => void;
}

/** The chat figures whose chats can be listed. */
const POINTS: Partial<Record<MeasureId, ChartPoint['metric']>> = {
  'chats.new': 'new', 'chats.resolved': 'resolved', 'chats.firstReply': 'firstReply', 'chats.failed': 'failed',
};

/** What a click on a row opens, or null when there is nothing behind it that can be listed. */
export function pointOf(card: DashboardCard, data: VizData, key: string, figure: string, where: ExploreFilter[] = []): PickedPoint | null {
  const metric = POINTS[card.measures[0]];
  const row = data.rows.find((r) => r.key === key);
  if (!metric || !row || key === 'other') return null;
  // Split parts add up to the figure; other columns are figures of their own.
  // With only the result of a calculation on show, the first column is not the figure.
  const hidden = !!card.calc?.only && !card.split;
  const value = card.split ? row.values.reduce<number>((sum, v) => sum + (v ?? 0), 0) : row.values[0];
  if (!hidden && !value) return null;
  return {
    metric, group: card.group, key, ...(where.length > 0 && { where }), title: `${figure} · ${row.long ?? row.label}`, channel: card.channel,
    // A first reply is a time and a failure is a message, so neither says how many chats to expect.
    expected: value && !hidden && (metric === 'new' || metric === 'resolved') ? value : undefined,
  };
}

/** Nothing happened in the period. A number, a gauge and a table still say "0", which is an answer. */
export function isQuiet(kind: VizKind, data: VizData): boolean {
  const values = data.rows.flatMap((r) => r.values);
  if (kind === 'number' || kind === 'gauge') return [...values, ...data.totals].every((v) => v == null);
  return kind === 'table' ? values.every((v) => v == null) : !values.some(Boolean);
}

/** The type a card is drawn as: its own, or the nearest that fits what came back. */
export function drawnKind(card: DashboardCard, shape: Parameters<typeof misfit>[1]) {
  const why = misfit(card.kind, shape);
  return { kind: why ? bestKind(shape) : card.kind, why };
}

const NONE: never[] = [];
const GRAB = 'min-[1000px]:cursor-grab min-[1000px]:select-none';

export function CardView(props: CardViewProps) {
  return props.card.note === null ? <ChartCard {...props} /> : <NoteCard {...props} note={props.card.note} />;
}

/** A card of words: a heading, an explanation, a reminder. */
function NoteCard({ card, note, locked, onChange, ...menu }: CardViewProps & { note: string }) {
  const words = useExploreWords();
  const title = words.cardTitle(card);
  return (
    <section aria-label={title} className={cn(GROUP_SURFACE, 'flex h-full flex-col gap-1 p-4')}>
      <div className="flex min-h-7 items-start gap-1">
        <div data-way="move" className={cn('min-w-0 flex-1 self-stretch py-1', !locked && GRAB)}>
          {card.title && <h2 className="text-title-3 [overflow-wrap:anywhere]">{card.title}</h2>}
        </div>
        {!locked && <div className="-me-1.5"><CardMenu card={card} title={title} onChange={onChange} {...menu} /></div>}
      </div>
      {note && <div className="min-h-0 flex-1 text-sm leading-6 whitespace-pre-wrap [overflow-wrap:anywhere] min-[1000px]:slim-scroll min-[1000px]:overflow-y-auto"><p className="max-w-prose">{note}</p></div>}
    </section>
  );
}

function ChartCard({ card: saved, answer, state, page = NONE, onPage, steps = NONE, onSteps, locked = false, onChange, onPick, ...menu }: CardViewProps) {
  const t = useTranslations('Analytics.builder.card');
  const channel = useTranslations('Analytics.channel');
  const words = useExploreWords();
  const format = useVizFormat(answer?.currency ?? null);
  const dates = useFormatter();
  const whole = useAnalyticsFilters();
  const marks = useMarkMenu();
  const paper = useRef<HTMLElement>(null);
  const [large, setLarge] = useState(false);
  const card = drilled(saved, steps);
  const title = saved.title || words.cardTitle(card);
  const applied = appliedTo(card, page);
  const asking = questionKey(queryOf(card, page));
  // After an edit the old answer stays until the new one is here, drawn as the question it was given to.
  const [kept, setKept] = useState<{ card: DashboardCard; answer: ExploreAnswer; asking: string; where: ExploreFilter[]; channel: string; number: string } | null>(null);
  // Used in this very pass too, or the new rows would be read as the old question once.
  const asked = answer && kept?.answer !== answer ? { card, answer, asking, where: applied.where, channel: whole.channel, number: whole.number } : kept;
  if (asked !== kept) setKept(asked);
  // A calculation waits for the answer that has both of its figures.
  const both = !!asked && !!card.calc && [card.calc.a, card.calc.b].every((m) => asked.card.measures.includes(m));
  const drawn = asked ? { ...card, measures: asked.card.measures, group: asked.card.group, split: asked.card.split, channel: asked.card.channel, outlook: asked.card.outlook && card.outlook, calc: both ? card.calc : null } : card;
  // A new question that failed must not leave the figures of another one under its name.
  const failed = state.error && !state.refreshing && !!asked && asked.asking !== asking;
  // Another card's failure says nothing about one that is still on its way.
  const waiting = !answer && (state.loading || !state.error);
  const days = state.range?.range.days;
  const picked = applied.picked?.values.map((v) => v.key);
  const view = answer?.status === 'ok' ? toViz(drawn, answer, words, days, picked) : null;
  const quiet = !!view && isQuiet(card.kind, view.data);
  // An empty answer has no rows, which says nothing about the types that fit.
  const shape = view && !quiet ? view.shape : shapeOf(drawn);
  const { kind, why } = drawnKind(drawn, shape);
  const odd = view?.data.outlook?.odd.length ?? 0;
  const said = (f: CardFilter) => `${words.group(f.group)}: ${f.values.length > 2 ? t('chosen', { count: f.values.length }) : f.values.map((v) => words.value(f.group, v, null).long).join(', ')}`;
  const notes = !view || quiet || failed ? [] : [
    // Inside a value the app picked the way to look, not the member.
    why && !steps.length && t('shownAs', { kind: words.kind(kind), reason: words.misfit(why) }),
    // A split with one part looks like no split at all, unless the type names its only colour or the line under the name does.
    drawn.split && view.data.columns.length === 1 && !saved.where.some((f) => f.group === drawn.split) && !(card.legend && (kind === 'stackedBars' || kind === 'ribbon')) && `${words.group(drawn.split)}: ${view.data.columns[0].name}`,
    odd > 0 && t('oddDays', { count: odd }),
    answer?.otherCurrencies && t('otherCurrencies'),
    answer?.more && t('more', { count: MAX_ROWS }),
  ].filter((note) => typeof note === 'string');
  if (applied.skipped.length) notes.push(t('notFiltered', { groups: applied.skipped.map(words.group).join(', ') }));
  const saveCsv = view && !quiet ? () => {
    const { columns, rows } = toCsvRows(view.data, format);
    // The export leaves the first heading open: the grouping is the card's.
    downloadCsv([title, state.range?.range.startDay, state.range?.range.endDay].filter(Boolean).join(' '), [words.group(drawn.group), ...columns.slice(1)], rows);
  } : undefined;

  // Not while other figures are on their way: the line in the picture names the filters of the ones it shows.
  const savePng = view && asked && !quiet && asked.asking === asking ? async () => {
    if (!paper.current) return;
    const range = state.range?.range;
    const day = (d: string) => new Date(`${d}T00:00:00Z`);
    // What the menus above the page were when these figures were asked for. Only chats and campaigns follow them.
    const { channel: on } = withChannel(queryOf(asked.card, page), asked.channel);
    const follow = card.measures.filter((m) => SOURCES[MEASURES[m].source].filtered);
    const number = asked.number && follow.length > 0 && on !== 'instagram' && (whole.numbers.find((n) => n.id === asked.number)?.label || t('oneNumber'));
    const caption = [
      range && dates.dateTimeRange(day(range.startDay), day(range.endDay), { dateStyle: 'medium', timeZone: 'UTC' }),
      !card.channel && on && channel(on),
      number && (follow.length < card.measures.length ? `${follow.map((m) => words.measure(m)).join(', ')}: ${number}` : number),
      // The chart's own filters are under its name already.
      ...page.filter((f) => f !== applied.picked && !applied.skipped.includes(f.group) && !card.where.some((own) => own.group === f.group)).map(said),
    ].filter(Boolean).join(' · ');
    if (!await savePicture(paper.current, caption, [title, range?.startDay, range?.endDay].filter(Boolean).join(' '))) toast.error(t('pictureFailed'));
  } : undefined;

  /** A click on a mark: the menu, or the one thing there is to do. */
  const onMark = (key: string, also: string[] = []) => {
    const row = view?.data.rows.find((r) => r.key === key);
    // Figures that are being replaced belong to another question.
    if (!view || !row || !asked || asked.asking !== asking) return;
    const name = row.long ?? row.label;
    const mark = markFilter(drawn.group, key, name, bucketOf(drawn.group, key, days));
    // Other spellings of the same state.
    for (const r of view.data.rows) if (mark && also.includes(r.key) && mark.values.length < MAX_FILTER_KEYS) mark.values.push({ key: r.key, name: r.long ?? r.label });
    const point = pointOf(drawn, view.data, key, words.measure(drawn.measures[0]), asked.where);
    const others = mark ? page.filter((f) => f.group !== mark.group) : [];
    const on = !!mark && applied.picked?.group === mark.group && applied.picked.values.some((v) => v.key === mark.values[0].key);
    const inside = mark && onSteps ? insideOf(card, mark) : [];
    // Inside a mark the page would be filtered by half of what the chart shows.
    const onFilter = mark && onPage && !steps.length && (on || others.length < MAX_FILTERS) ? () => onPage(on ? others : [...others, { ...mark, from: saved.id }]) : undefined;
    const onChats = point ? () => onPick(point) : undefined;
    if (!onFilter && !inside.length) return onChats?.();
    marks.show({
      title: mark?.values.map((v) => v.name).join(', ') ?? name, picked: on, onFilter, onChats, inside,
      onInside: (to) => mark && onSteps?.([...steps, { filter: mark, to }]),
    });
  };
  const chart = (height: number, as: VizKind = kind) => view && (
    <Viz kind={as} label={title} data={view.data} format={format} height={height} values={card.values} legend={card.legend} target={card.target}
      lines={card.lines} share={card.share} cells={card.cells} split={drawn.split !== null} onPick={onMark} />
  );
  const { box, inner, plot, over } = useFit(saved.h);
  return (
    <section ref={paper} aria-label={title} className={cn(GROUP_SURFACE, 'flex h-full flex-col gap-3 p-4')} {...marks.listen}>
      <header className="flex items-start gap-1">
        <div data-way="move" className={cn('min-w-0 flex-1 py-1', !locked && GRAB)}>
          <h2 title={title} className="line-clamp-2 text-[15px] leading-5 font-semibold [overflow-wrap:anywhere]">{title}</h2>
          {(card.channel || saved.where.length > 0) && (
            <p className="truncate text-[13px] text-muted-foreground">{[card.channel && channel(card.channel), ...saved.where.map(said)].filter(Boolean).join(' · ')}</p>
          )}
        </div>
        <div className="-me-1.5 flex shrink-0">
          {/* Inside a mark the types are those of another question; one chosen there would not fit the saved card. */}
          {!locked && !steps.length && <KindMenu kind={kind} shape={shape} title={title} onPick={(next) => onChange(setKind(saved, next))} />}
          <CardMenu card={saved} title={title} locked={locked} onChange={onChange} onCsv={saveCsv} onPicture={savePng} onLarge={view && !quiet ? () => setLarge(true) : undefined} {...menu} />
        </div>
      </header>
      {steps.length > 0 && (
        <div className="-my-1 flex min-w-0 items-center gap-1 text-[13px]">
          <Button type="button" variant="ghost" size="sm" className="-ms-2 shrink-0" onClick={() => onSteps?.(steps.slice(0, -1))}><ChevronLeft className="rtl:-scale-x-100" />{t('back')}</Button>
          <p className="min-w-0 truncate text-muted-foreground">{steps.map((s) => said(s.filter)).join(' › ')}</p>
        </div>
      )}
      <div data-refreshing={(state.refreshing && !!answer) || undefined} aria-busy={state.refreshing || waiting || undefined}
        ref={box} data-scrolls="" className={cn('-mx-1 min-h-0 min-w-0 flex-1 px-1', over && 'min-[1000px]:slim-scroll min-[1000px]:overflow-y-auto')}>
        <div ref={inner} style={{ '--plot': `${plot}px` } as CSSProperties}>
        <Loadable loading={waiting} error={failed || !answer || answer.status === 'error'} onRetry={state.retry} height="h-(--plot)">
          {!view ? <Closed card={card} status={answer?.status} />
            : quiet ? <Note text={t('empty')} hint={t('emptyHint')} />
              : chart(plot)}
        </Loadable>
        </div>
      </div>
      {notes.length > 0 && <div className="space-y-0.5 text-xs text-muted-foreground">{notes.map((note) => <p key={note}>{note}</p>)}</div>}
      {marks.menu}
      {view && <FocusView title={title} open={large} onClose={() => setLarge(false)} chart={(height) => chart(height)} table={kind === 'table' ? undefined : chart(400, 'table')}
        notes={notes.length > 0 ? <div className="space-y-0.5 text-xs text-muted-foreground">{notes.map((note) => <p key={note}>{note}</p>)}</div> : undefined} />}
    </section>
  );
}

/** Rows of a card that are not the plot: its title, edges and the gap around it. */
const AROUND = 13;

/**
 * The height left for the plot. A card has a fixed height on a wide page, so the plot gives way to names and notes; what still
 * does not fit scrolls. Where the card is as high as its content, the plot follows the card's own rows.
 */
function useFit(rows: number) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const start = Math.max(96, (rows - AROUND) * ROW);
  const [fit, setFit] = useState({ rows, plot: start, over: false });
  if (fit.rows !== rows) setFit({ rows, plot: start, over: false });
  const { plot, over } = fit;
  useEffect(() => {
    const [outside, content] = [box.current, inner.current];
    if (!outside || !content) return;
    const update = () => {
      const room = outside.clientHeight, used = content.offsetHeight;
      const next = Math.max(96, Math.floor(room - Math.max(0, used - plot)));
      const settled = Math.abs(next - plot) <= 1;
      const more = settled && used > room + 2;
      if (!settled || more !== over) setFit({ rows, plot: settled ? plot : next, over: more });
    };
    const observer = new ResizeObserver(update);
    observer.observe(outside);
    observer.observe(content);
    return () => observer.disconnect();
  }, [rows, plot, over]);
  return { box, inner, plot, over };
}

function Note({ text, hint, children }: { text: string; hint?: string; children?: ReactNode }) {
  return (
    <div role="status" className="space-y-1 py-4 text-sm">
      <p className="font-medium">{text}</p>
      {hint && <p className="text-muted-foreground">{hint}</p>}
      {children}
    </div>
  );
}

/** Why a card has no figures: the plan, the member's role, or a feature that is switched off. */
function Closed({ card, status }: { card: DashboardCard; status: ExploreAnswer['status'] | undefined }) {
  const t = useTranslations('Analytics.builder.card');
  const plan = useTranslations('Plan');
  const names = useTranslations('Settings.plan.features');
  const { accountRole } = useAuth();
  if (status === 'role') return <Note text={t('role')} hint={t('roleHint')} />;
  if (status !== 'locked') return <Note text={t('off')} hint={t('offHint')} />;
  const feature = card.measures.map((m) => SOURCES[MEASURES[m].source].feature).find(Boolean);
  const canUpgrade = !!accountRole && hasMinRole(accountRole, 'admin');
  return (
    <Note text={feature ? plan('lockedTitle', { feature: names(feature) }) : t('locked')} hint={canUpgrade ? undefined : plan('lockedAskAdmin')}>
      {canUpgrade && (
        <Link href="/settings?tab=plan" className="inline-flex items-center rounded-md font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
          {plan('lockedCta')}
        </Link>
      )}
    </Note>
  );
}

const SIZES = Object.keys(CARD_WIDTHS) as CardSize[];

function CardMenu({ card, title, locked = false, first, last, onChange, onEdit, onDuplicate, onRemove, onMove, onFill, onCsv, onPicture, onLarge }: Pick<CardViewProps, 'card' | 'first' | 'last' | 'onChange' | 'onEdit' | 'onDuplicate' | 'onRemove' | 'onMove' | 'onFill'> & {
  title: string;
  /** Missing when there are no figures to save. */
  onCsv?: () => void;
  onPicture?: () => void;
  onLarge?: () => void;
  locked?: boolean;
}) {
  const t = useTranslations('Analytics.builder.card');
  const words = card.note !== null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon-sm" aria-label={t('menu', { title })} />}><Ellipsis /></DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {!words && <DropdownMenuItem disabled={!onLarge} onClick={onLarge}><Maximize2 />{t('large')}</DropdownMenuItem>}
        {!locked && <>
        {!words && <DropdownMenuSeparator />}
        <DropdownMenuItem onClick={onEdit}><Pencil />{t('edit')}</DropdownMenuItem>
        <DropdownMenuItem disabled={!onDuplicate} onClick={onDuplicate}><Copy />{t('duplicate')}</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger><StretchHorizontal />{t('size')}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-40">
            <DropdownMenuRadioGroup value={SIZES.find((size) => CARD_WIDTHS[size] === card.w) ?? ''} onValueChange={(size: CardSize) => onChange({ ...card, w: CARD_WIDTHS[size] })}>
              {SIZES.map((size) => <DropdownMenuRadioItem key={size} value={size} closeOnClick>{t(`sizes.${size}`)}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuItem className="max-[999px]:hidden" onClick={onFill}><UnfoldHorizontal />{t('fill')}</DropdownMenuItem>
        {/* The menu stays open, so the height can be stepped. */}
        <DropdownMenuItem closeOnClick={false} disabled={card.h >= MAX_HEIGHT} onClick={() => onChange({ ...card, h: card.h + 6 })}><UnfoldVertical />{t('taller')}</DropdownMenuItem>
        <DropdownMenuItem closeOnClick={false} disabled={card.h <= MIN_HEIGHT} onClick={() => onChange({ ...card, h: card.h - 6 })}><FoldVertical />{t('shorter')}</DropdownMenuItem>
        <DropdownMenuItem disabled={first} onClick={() => onMove(-1)}><ArrowLeft className="rtl:-scale-x-100" />{t('earlier')}</DropdownMenuItem>
        <DropdownMenuItem disabled={last} onClick={() => onMove(1)}><ArrowRight className="rtl:-scale-x-100" />{t('later')}</DropdownMenuItem>
        <DropdownMenuSeparator />
        </>}
        {!words && <DropdownMenuItem disabled={!onPicture} onClick={onPicture}><ImageDown />{t('picture')}</DropdownMenuItem>}
        {!words && <DropdownMenuItem disabled={!onCsv} onClick={onCsv}><Download />{t('csv')}</DropdownMenuItem>}
        {!locked && <DropdownMenuItem variant="destructive" onClick={onRemove}><Trash2 />{t('remove')}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
