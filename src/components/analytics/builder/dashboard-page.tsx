'use client';

/**
 * Analytics > My dashboards: charts a member puts together. A first visit starts from ready dashboards; after that the page is
 * one toolbar and the charts, which can be changed, moved and stretched in place. Everything is kept in this browser.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { ChevronDown, Copy, Pencil, Plus, RotateCw, Trash2, Undo2 } from 'lucide-react';
import { toast } from 'sonner';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { useAnalyticsFilters } from '@/components/analytics/insights/context';
import { RangeCaption } from '@/components/analytics/insights/analytics-header';
import { PointSheet } from '@/components/analytics/insights/point-sheet';
import { Skeleton } from '@/components/dashboard/skeleton';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { EmptyState } from '@/components/ui/empty-state';
import { CARD_HEIGHTS, MAX_DASHBOARD_CARDS, MAX_DASHBOARDS, type BoardView, type Bookmark, type Dashboard, type DashboardCard } from '@/lib/analytics/explore/dashboard';
import { newCard, setKind, TEMPLATES } from '@/lib/analytics/explore/dashboard-ops';
import { filtersFor, GROUPS } from '@/lib/analytics/explore/catalogue';
import { drilled, stepsOf, type DrillStep } from '@/lib/analytics/explore/drill';
import { fillSides, gapFor, place, swap } from '@/lib/analytics/explore/layout';
import { cn } from '@/lib/utils';
import { readDashboardFile, saveDashboardFile } from './board-file';
import { BOARD_MENU, BoardMenu } from './board-menu';
import { Bookmarks } from './bookmarks';
import { CardEditor } from './card-editor';
import { CardGrid } from './card-grid';
import { CardView, type PickedPoint } from './card-view';
import { useDashboards } from './dashboard-store';
import { FilterPicker } from './filter-picker';
import { KindIcon } from './kind-menu';
import { NameField } from './name-field';
import { NoteEditor } from './note-editor';
import { Present, usePrint } from './present';
import { queryOf, useExplore, type ExploreState } from './use-explore';
import { useExploreWords } from './words';

type Store = ReturnType<typeof useDashboards>;

// randomUUID is missing on plain http, such as a phone testing over the local network.
const freshId = () => crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** A name nobody has yet: "Sales", then "Sales 2". */
export function freeName(name: string, taken: string[]): string {
  let free = name;
  for (let i = 2; taken.includes(free); i++) free = `${name} ${i}`;
  return free;
}

/** Puts a removed card back where it was. Unchanged when it is already there or the dashboard is full. */
export function putBack(cards: DashboardCard[], card: DashboardCard): DashboardCard[] {
  return cards.length >= MAX_DASHBOARD_CARDS || cards.some((c) => c.id === card.id) ? cards : place(cards, card);
}

export function DashboardPage() {
  const store = useDashboards();
  const [starting, setStarting] = useState(false);
  const { current } = store;
  return (
    <div className="space-y-4" data-wide="" data-support-area="analytics.custom">
      {!store.ready ? <Skeleton className="h-80 w-full rounded-group" />
        : !current || starting ? <StartScreen store={store} onDone={() => setStarting(false)} />
          : <Board key={current.id} store={store} board={current} onNew={() => setStarting(true)} />}
    </div>
  );
}

/* ---- Starting a dashboard ---- */

function StartScreen({ store, onDone }: { store: Store; onDone: () => void }) {
  const t = useTranslations('Analytics.builder.templates');
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 px-1">
        <p className="max-w-prose text-sm text-muted-foreground">{t('intro')}</p>
        {store.current && <Button type="button" variant="outline" onClick={onDone}>{t('cancel')}</Button>}
      </div>
      <ul className="grid gap-4 min-[620px]:grid-cols-2 min-[1200px]:grid-cols-3">
        {TEMPLATES.map(({ key, cards }) => (
          <li key={key} className="flex">
            <button type="button"
              onClick={() => {
                store.create(freeName(t(`${key}.name`), store.dashboards.map((d) => d.name)), cards);
                onDone();
              }}
              className={cn(GROUP_SURFACE, 'flex w-full flex-col gap-4 p-4 text-start outline-none transition-colors duration-150 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50')}>
              <Sketch cards={cards} />
              <span className="mt-auto block space-y-0.5">
                <span className="block text-[15px] font-semibold">{t(`${key}.choice`)}</span>
                <span className="block text-[13px] text-muted-foreground">{t(`${key}.text`)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <SavedHere />
    </div>
  );
}

/** The dashboard in small: its own cards, in their order, widths and chart types. */
function Sketch({ cards }: { cards: DashboardCard[] }) {
  return (
    <span aria-hidden className="grid grid-cols-24 gap-y-1.5 text-muted-foreground">
      {cards.map((card) => (
        <span key={card.id} style={{ gridColumn: `span ${card.w}` }} className="mx-0.75 grid h-9 place-items-center rounded-md bg-muted"><KindIcon kind={card.kind} className="size-5" /></span>
      ))}
      {!cards.length && <span className="col-span-full grid h-20 place-items-center rounded-md border border-dashed border-border"><Plus className="size-5" /></span>}
    </span>
  );
}

function SavedHere() {
  const t = useTranslations('Analytics.builder.page');
  return <p className="px-1 text-xs text-muted-foreground">{t('savedHere')}</p>;
}

/* ---- One dashboard ---- */

function Board({ store, board, onNew }: { store: Store; board: Dashboard; onNew: () => void }) {
  const t = useTranslations('Analytics.builder.page');
  const words = useExploreWords();
  const filters = useAnalyticsFilters();
  const { compare } = filters;
  const [editor, setEditor] = useState<{ card: DashboardCard; isNew: boolean } | null>(null);
  const [point, setPoint] = useState<PickedPoint | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const { cards, where, locked } = board;
  const files = useTranslations('Analytics.builder.board');
  const [presenting, setPresenting] = useState(false);
  const paper = useRef<HTMLDivElement>(null);
  const { printing, print } = usePrint();
  /** The marks opened in each chart. Only looking, so nothing of it is saved. */
  const [steps, setSteps] = useState<Record<string, DrillStep[]>>({});
  /** The bookmark opened last. Kept here, as presenting draws the page anew. */
  const [bookmark, setBookmark] = useState<string | null>(null);
  const queries = useMemo(() => cards.filter((c) => c.note === null).map((c) => queryOf(drilled(c, stepsOf(c, steps[c.id])), where)), [cards, steps, where]);
  // The header's switch only hides the comparison, so it is asked for whenever a card shows one.
  const explore = useExplore(queries, { compare: cards.some((c) => c.compare) });
  // The undo of a toast outlives this render, so it reads the dashboards as they are then.
  const latest = useRef(store);
  useEffect(() => { latest.current = store; });
  useEffect(() => { if (added) document.getElementById(`card-${added}`)?.scrollIntoView({ block: 'nearest' }); }, [added]);

  const full = cards.length >= MAX_DASHBOARD_CARDS;
  const put = (next: DashboardCard[]) => store.setCards(board.id, next);
  const add = () => setEditor({ card: newCard(freshId()), isNew: true });
  const charts = cards.filter((c) => c.note === null);
  // Whatever at least one chart can be filtered by.
  const known = GROUPS.filter((g) => charts.some((c) => filtersFor(c.measures, c.group).includes(g)));
  const openFile = async (file: File) => {
    const read = await readDashboardFile(file);
    const now = latest.current;
    if (!read) toast.error(files('notAFile'));
    else if (!now.open(read, freeName(read.name, now.dashboards.map((d) => d.name)))) toast.error(files('noRoom'));
  };
  const save = (card: DashboardCard) => {
    const old = cards.find((c) => c.id === card.id);
    // A new chart takes the first gap; a number that became a chart gets the room for one.
    put(place(cards, old ? { ...card, h: setKind(old, card.kind).h }
      : { ...card, ...gapFor(cards, { w: card.w, h: card.kind === 'number' || card.note !== null ? CARD_HEIGHTS.number : card.h }) }));
    // Another question has other marks.
    setSteps((all) => ({ ...all, [card.id]: [] }));
    if (editor?.isNew) setAdded(card.id);
    setEditor(null);
  };
  const remove = (card: DashboardCard) => {
    put(cards.filter((c) => c.id !== card.id));
    toast(t('removed', { title: card.title || words.cardTitle(card) }), {
      action: {
        label: t('undo'),
        onClick: () => {
          const now = latest.current.dashboards.find((d) => d.id === board.id);
          if (now) latest.current.setCards(board.id, putBack(now.cards, card));
        },
      },
    });
  };
  const now: BoardView = {
    range: filters.range, channel: filters.channel, number: filters.number, compare, where,
    steps: Object.fromEntries(cards.flatMap((c) => { const open = stepsOf(c, steps[c.id]); return open.length ? [[c.id, [...open]]] : []; })),
  };
  const openView = (view: BoardView) => {
    filters.setRange(view.range);
    filters.setChannel(view.channel);
    filters.setNumber(view.number);
    filters.setCompare(view.compare);
    setSteps(view.steps);
    store.look(board.id, view.where);
  };
  // Read when it is used: the undo of a toast outlives this render.
  const setBookmarks = (change: (all: Bookmark[]) => Bookmark[]) => {
    const found = latest.current.dashboards.find((d) => d.id === board.id);
    if (found) latest.current.change(board.id, { bookmarks: change(found.bookmarks) });
  };
  const removeBookmark = (bookmark: Bookmark) => {
    const at = board.bookmarks.findIndex((b) => b.id === bookmark.id);
    setBookmarks((all) => all.filter((b) => b.id !== bookmark.id));
    toast(t('removed', { title: bookmark.name }), {
      action: { label: t('undo'), onClick: () => setBookmarks((all) => (all.some((b) => b.id === bookmark.id) ? all : [...all.slice(0, at), bookmark, ...all.slice(at)])) },
    });
  };
  const endPresenting = () => {
    setPresenting(false);
    // The button that opened the window went away with the toolbar.
    requestAnimationFrame(() => document.getElementById(BOARD_MENU)?.focus());
  };
  const page = (
    <div ref={paper} className="space-y-4">
      {/* What the page above says on screen. */}
      {printing && <h2 className="text-title-3">{board.name}</h2>}
      {(printing || presenting) && <PeriodCaption />}
      {charts.length > 0 && (
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1 basis-36">
            <FilterPicker label={t('filters')} value={where} groups={known} onChange={(next) => store.change(board.id, { where: next })}
              measureFor={(group) => (charts.find((c) => filtersFor(c.measures, c.group).includes(group)) ?? charts[0]).measures[0]} />
          </div>
          <Bookmarks bookmarks={board.bookmarks} cards={cards} now={now} last={bookmark} onLast={setBookmark} only={presenting} onOpen={openView} onRemove={removeBookmark}
            onAdd={(name) => { const id = freshId(); setBookmarks((all) => [...all, { id, name, view: now }]); return id; }}
            onChange={(id, patch) => setBookmarks((all) => all.map((b) => (b.id === id ? { ...b, ...patch } : b)))} />
        </div>
      )}
      <CardGrid cards={cards} locked={locked || presenting} onChange={put}>
        {(card, i) => (
          <CardView
            card={{ ...card, compare: compare && card.compare, color: card.color ?? board.color }} answer={explore.answers[card.id]} state={explore}
            page={where} onPage={(next) => store.change(board.id, { where: next })}
            steps={stepsOf(card, steps[card.id])} onSteps={(next) => setSteps((all) => ({ ...all, [card.id]: next }))} locked={locked || presenting}
            first={i === 0} last={i === cards.length - 1}
            // The switch above the page and the page's colour are not settings of the card.
            onChange={(next) => put(place(cards, { ...next, compare: card.compare, color: card.color }))}
            onEdit={() => setEditor({ card, isNew: false })}
            onDuplicate={full ? undefined : () => { const id = freshId(); put(place(cards, { ...card, id, ...gapFor(cards, card) })); setAdded(id); }}
            onRemove={() => remove(card)} onMove={(by) => put(swap(cards, card.id, by))} onFill={() => put(place(cards, fillSides(cards, card)))} onPick={setPoint}
          />
        )}
      </CardGrid>
    </div>
  );
  const sheet = <PointSheet point={point} onClose={() => setPoint(null)} />;
  // The same charts, moved into the window, so nothing is drawn or asked for twice.
  if (presenting) return <Present title={board.name} onClose={endPresenting}>{page}{sheet}</Present>;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <NameMenu store={store} board={board} onNew={onNew} />
        {!locked && <Button type="button" disabled={full} onClick={add}><Plus />{t('add')}</Button>}
        {store.undo && <Button type="button" variant="ghost" onClick={store.undo}><Undo2 className="rtl:-scale-x-100" />{t('undo')}</Button>}
        {cards.length > 0 && <Updated explore={explore} />}
        <BoardMenu board={board} full={full || locked} onChange={(patch) => store.change(board.id, patch)} onPresent={() => setPresenting(true)}
          onPrint={() => { if (paper.current) print(paper.current, board.name); }} onSaveFile={() => saveDashboardFile(board)} onOpenFile={(file) => void openFile(file)}
          onAddNote={() => setEditor({ card: newCard(freshId(), { note: '' }), isNew: true })} />
      </div>
      {store.saveFailed && <Notice>{t('saveFailed')}</Notice>}
      {/* Cards without figures say so themselves; this is for old figures that could not be replaced. */}
      {explore.error && Object.keys(explore.answers).length > 0 && (
        <Notice action={<Button type="button" size="sm" variant="outline" onClick={explore.retry}>{t('retry')}</Button>}>{t('stale')}</Notice>
      )}
      {locked && <Notice action={<Button type="button" size="sm" variant="outline" onClick={() => store.change(board.id, { locked: false })}>{t('unlock')}</Button>}>{t('locked')}</Notice>}
      {full && <Notice>{t('full', { count: MAX_DASHBOARD_CARDS })}</Notice>}
      {cards.length > 0 ? page : (
        <div className={GROUP_SURFACE}>
          <EmptyState title={t('emptyTitle')} body={t('emptyBody')} action={<Button type="button" onClick={add}><Plus />{t('add')}</Button>} />
        </div>
      )}
      {cards.length > 0 && !locked && <p className="px-1 text-xs text-muted-foreground max-[999px]:hidden">{t('layout.hint')}</p>}
      <SavedHere />
      <CardEditor card={editor?.card.note === null ? editor.card : null} isNew={editor?.isNew ?? false} onSave={save} onClose={() => setEditor(null)} />
      <NoteEditor card={editor && editor.card.note !== null ? editor.card : null} isNew={editor?.isNew ?? false} onSave={save} onClose={() => setEditor(null)} />
      {sheet}
    </>
  );
}

/** The days and the channel chosen above the page. */
function PeriodCaption() {
  const t = useTranslations('Analytics.channel');
  const { channel } = useAnalyticsFilters();
  return <RangeCaption channelName={t(channel || 'all')} />;
}

function Notice({ action, children }: { action?: ReactNode; children: ReactNode }) {
  return (
    <div role="status" className="flex flex-wrap items-center justify-between gap-2 px-1 text-[13px] text-muted-foreground">
      <p className="min-w-0 flex-1 basis-48">{children}</p>
      {action}
    </div>
  );
}

/* ---- Toolbar ---- */

/** The dashboard's name: a menu to switch, add, rename, copy and delete. Renaming happens in its place. */
function NameMenu({ store, board, onNew }: { store: Store; board: Dashboard; onNew: () => void }) {
  const t = useTranslations('Analytics.builder.page');
  const confirm = useConfirm();
  const [naming, setNaming] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const full = store.dashboards.length >= MAX_DASHBOARDS;
  const names = store.dashboards.map((d) => d.name);
  const finish = (name: string | null, back: boolean) => {
    if (name?.trim()) store.rename(board.id, name);
    setNaming(false);
    if (back) requestAnimationFrame(() => trigger.current?.focus());
  };
  const remove = async () => {
    if (await confirm({ title: t('deleteTitle', { name: board.name }), body: t('deleteBody'), confirmLabel: t('delete'), destructive: true })) store.remove(board.id);
  };
  return (
    <div ref={box} className="-ms-1 flex min-w-0 basis-full min-[620px]:me-auto min-[620px]:basis-auto">
      {naming && <NameField ref={field} label={t('name')} name={board.name} onDone={finish} />}
      <DropdownMenu>
        <DropdownMenuTrigger ref={trigger} aria-label={t('menu', { name: board.name })}
          className={cn('flex max-w-full min-w-0 items-center gap-1.5 rounded-lg px-2 py-0.5 text-title-3 outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 aria-expanded:bg-muted pointer-coarse:min-h-11', naming && 'hidden')}>
          <bdi className="truncate">{board.name}</bdi>
          <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent anchor={box} className="w-64 max-w-[calc(100vw-1.5rem)]" finalFocus={() => field.current ?? true}>
          <DropdownMenuRadioGroup value={board.id} onValueChange={(id: string) => store.select(id)}>
            {store.dashboards.map((d) => <DropdownMenuRadioItem key={d.id} value={d.id} closeOnClick><bdi className="truncate">{d.name}</bdi></DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={full} onClick={onNew}><Plus />{t('new')}</DropdownMenuItem>
          <DropdownMenuItem onClick={() => setNaming(true)}><Pencil />{t('rename')}</DropdownMenuItem>
          <DropdownMenuItem disabled={full} onClick={() => store.duplicate(board.id, freeName(t('copyOf', { name: board.name }), names))}><Copy />{t('duplicate')}</DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onClick={() => void remove()}><Trash2 />{t('delete')}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function Updated({ explore }: { explore: ExploreState }) {
  const t = useTranslations('Analytics.builder.page');
  const format = useFormatter();
  const now = useNow({ updateInterval: 30_000 });
  const busy = explore.loading || explore.refreshing;
  const at = explore.updatedAt;
  return (
    <div className="flex items-center gap-1 text-[13px] text-muted-foreground">
      <span>{busy ? t('updating') : at == null ? '' : now.getTime() - at < 60_000 ? t('updatedNow') : t('updated', { when: format.relativeTime(at, now) })}</span>
      <Button type="button" variant="ghost" size="icon-sm" disabled={busy} aria-label={t('refresh')} title={t('refresh')} onClick={explore.retry}>
        <RotateCw className={cn(busy && 'motion-safe:animate-spin')} />
      </Button>
    </div>
  );
}
