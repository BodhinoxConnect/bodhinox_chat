'use client';

/**
 * The page of a dashboard. From 1000px every chart sits where it was put and has its own size: drag its title or the bar on top
 * to move it, pull an edge or the corner to stretch it. Narrower pages list the charts in reading order.
 */

import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { useDirection } from '@/components/app-direction';
import type { DashboardCard } from '@/lib/analytics/explore/dashboard';
import { COLUMNS, fillSides, nudge, place, ROW, type Place } from '@/lib/analytics/explore/layout';
import { cn } from '@/lib/utils';
import { useExploreWords } from './words';

type Way = 'move' | 'width' | 'height' | 'both';
interface Drag {
  id: string;
  way: Way;
  /** The page as it would be if the chart were let go now. */
  cards: DashboardCard[];
  /** Where a moved chart is under the pointer, in pixels. */
  left: number;
  top: number;
}

const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const share = (columns: number) => `${(columns / COLUMNS) * 100}%`;
const styleOf = ({ x, y, w, h }: Place) => ({ '--x': share(x), '--y': `${y * ROW}px`, '--w': share(w), '--h': `${h * ROW}px` }) as CSSProperties;
const PLACED = 'min-[1000px]:absolute min-[1000px]:start-(--x) min-[1000px]:top-(--y) min-[1000px]:h-(--h) min-[1000px]:w-(--w)';

/** The part of the page that scrolls. */
function scrollerOf(node: HTMLElement): HTMLElement | null {
  let at = node.parentElement;
  while (at && !/auto|scroll/.test(getComputedStyle(at).overflowY)) at = at.parentElement;
  return at;
}

export function CardGrid({ cards, locked = false, onChange, children }: {
  cards: DashboardCard[];
  /** Nothing can be moved or stretched. */
  locked?: boolean;
  onChange: (cards: DashboardCard[]) => void;
  children: (card: DashboardCard, index: number) => ReactNode;
}) {
  const t = useTranslations('Analytics.builder.page.layout');
  const words = useExploreWords();
  const rtl = useDirection() === 'rtl';
  const page = useRef<HTMLUListElement>(null);
  const grab = useRef({ x: 0, y: 0 });
  const [drag, setDrag] = useState<Drag | null>(null);
  const [said, setSaid] = useState('');
  const titleOf = (card: DashboardCard) => card.title || words.cardTitle(card);
  const shown = drag?.cards ?? cards;
  // Moving the pointer moves the cards; what is in them stays as it is.
  const inside = useMemo(() => cards.map((card, i) => children(card, i)), [cards, children]);

  /** The pointer on the page, counted from the side reading starts at. */
  const pointer = (e: PointerEvent) => {
    const box = page.current!.getBoundingClientRect();
    return { x: rtl ? box.right - e.clientX : e.clientX - box.left, y: e.clientY - box.top, unit: box.width / COLUMNS };
  };
  const start = (e: PointerEvent<HTMLLIElement>, card: DashboardCard) => {
    const target = e.target as HTMLElement;
    const handle = target.closest<HTMLElement>('[data-way]');
    const way = handle?.dataset.way as Way | undefined;
    // A finger on the title scrolls the page; the bar and the corner are for it.
    if (locked || !way || e.button !== 0 || (e.pointerType !== 'mouse' && !target.closest('button')) || !window.matchMedia('(min-width: 1000px)').matches) return;
    const at = pointer(e);
    grab.current = way === 'move' ? { x: at.x - card.x * at.unit, y: at.y - card.y * ROW } : { x: at.x, y: at.y };
    // The handle takes the pointer, not the chart: a double-click goes to whoever has it.
    handle!.setPointerCapture(e.pointerId);
    setDrag({ id: card.id, way, cards, left: card.x * at.unit, top: card.y * ROW });
  };
  const move = (e: PointerEvent, card: DashboardCard) => {
    if (drag?.id !== card.id) return;
    const { way } = drag;
    const scroller = scrollerOf(page.current!);
    if (scroller && e.clientY > window.innerHeight - 56) scroller.scrollBy(0, 16);
    else if (scroller && way === 'move' && e.clientY < 150) scroller.scrollBy(0, -16);
    const at = pointer(e), dx = at.x - grab.current.x, dy = at.y - grab.current.y;
    if (way === 'move') return setDrag({ ...drag, left: dx, top: dy, cards: place(cards, { ...card, x: dx / at.unit, y: dy / ROW }) });
    const w = way === 'height' ? card.w : Math.min(COLUMNS - card.x, card.w + dx / at.unit);
    const h = way === 'width' ? card.h : card.h + dy / ROW;
    setDrag({ ...drag, cards: place(cards, { ...card, w, h }) });
  };
  const same = (next: DashboardCard[]) => next.every((n) => { const c = cards.find((old) => old.id === n.id); return c && c.x === n.x && c.y === n.y && c.w === n.w && c.h === n.h; });
  const put = (next: DashboardCard[], id: string) => {
    if (same(next)) return;
    onChange(next);
    const at = next.findIndex((c) => c.id === id);
    setSaid(t('placed', { name: titleOf(next[at]), place: at + 1, count: next.length, width: Math.round((next[at].w / COLUMNS) * 100) }));
  };
  const drop = () => {
    if (!drag) return;
    put(drag.cards, drag.id);
    setDrag(null);
  };
  const onKeyDown = (e: KeyboardEvent, card: DashboardCard) => {
    if (e.key === 'Escape' && drag) return setDrag(null);
    const way = (e.target as HTMLElement).closest<HTMLElement>('button[data-way]')?.dataset.way;
    const arrow = ARROWS[e.key];
    if (!way || !arrow) return;
    e.preventDefault();
    const dx = rtl ? -arrow[0] : arrow[0], dy = arrow[1];
    put(way === 'move' ? nudge(cards, card.id, dx, dy) : place(cards, { ...card, w: Math.min(COLUMNS - card.x, card.w + dx), h: card.h + dy * 2 }), card.id);
  };

  const target = drag?.way === 'move' ? shown.find((c) => c.id === drag.id) : undefined;
  return (
    <>
      <ul ref={page} style={{ '--page': `${Math.max(0, ...shown.map((c) => c.y + c.h)) * ROW}px` } as CSSProperties}
        className={cn('relative -mx-2 grid grid-cols-1 min-[560px]:grid-cols-2 min-[1000px]:block min-[1000px]:h-(--page)', drag && 'select-none')}>
        {target && <li aria-hidden style={styleOf(target)} className={cn('hidden p-2 min-[1000px]:block', PLACED)}><div className="h-full rounded-group border-2 border-dashed border-primary/50 bg-primary/5" /></li>}
        {/* The order stays while a chart is dragged, so it never loses the pointer. */}
        {cards.map((card, i) => {
          const name = titleOf(card), active = drag?.id === card.id, lifted = active && drag.way === 'move';
          const style = styleOf(shown.find((c) => c.id === card.id) ?? card);
          return (
            <li key={card.id} id={`card-${card.id}`} style={lifted ? { ...style, '--x': `${drag.left}px`, '--y': `${drag.top}px` } as CSSProperties : style}
              onPointerDown={(e) => start(e, card)} onPointerMove={(e) => move(e, card)} onPointerUp={drop} onPointerCancel={() => setDrag(null)}
              onKeyDown={(e) => onKeyDown(e, card)}
              className={cn('group/card relative min-w-0 scroll-mt-20 p-2', PLACED, card.w >= 12 && 'min-[560px]:col-span-2',
                active ? 'z-10' : 'min-[1000px]:motion-safe:transition-[top,inset-inline-start,width,height] min-[1000px]:motion-safe:duration-200 min-[1000px]:motion-safe:ease-out',
                lifted && 'cursor-grabbing [&>section]:shadow-xl')}>
              {inside[i]}
              {!locked && <>
              <button type="button" data-way="move" aria-label={t('move', { name })}
                className={cn(HANDLE, 'start-1/2 top-2 h-4 w-14 -translate-x-1/2 cursor-grab place-items-center active:cursor-grabbing rtl:translate-x-1/2')}>
                <span className="h-1 w-9 rounded-full bg-muted-foreground/60" />
              </button>
              <div data-way="width" onDoubleClick={() => put(place(cards, fillSides(cards, card)), card.id)} title={t('edge')} className="absolute inset-y-6 end-0 hidden w-4 cursor-ew-resize touch-none min-[1000px]:block" />
              <div data-way="height" className="absolute inset-x-6 bottom-0 hidden h-4 cursor-ns-resize touch-none min-[1000px]:block" />
              <button type="button" data-way="both" aria-label={t('resize', { name })}
                className={cn(HANDLE, 'end-1 bottom-1 size-6 cursor-nwse-resize place-items-end p-1.5 rtl:cursor-nesw-resize')}>
                <span className="size-3 rounded-ee-md border-e-2 border-b-2 border-muted-foreground/70" />
              </button>
              </>}
            </li>
          );
        })}
      </ul>
      <p role="status" className="sr-only">{said}</p>
    </>
  );
}

/** Shown while the chart is under the pointer or in use, and always where there is no pointer to hover with. */
const HANDLE = 'absolute hidden touch-none rounded-md opacity-0 outline-none transition-opacity duration-150 group-hover/card:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50 '
  + 'min-[1000px]:grid pointer-coarse:opacity-100';
