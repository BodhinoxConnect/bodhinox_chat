'use client';

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight } from 'lucide-react';
import { useDesignExtras } from './design-context';
import css from './shop.module.css';

/** What stands behind an arrow; with nothing there it is white with a dark edge, to be seen on any picture. */
const BOXES = {
  circle: 'rounded-full bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-md ring-1 ring-black/10',
  square: 'rounded-md bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-md ring-1 ring-black/10',
  none: 'text-white [filter:drop-shadow(0_0_1px_#000)_drop-shadow(0_0_3px_rgb(0_0_0/0.8))]',
};
/** The arrows of sliders, product photos and the slideshow as the shop chose them (design.photos). What is pressed keeps its size. */
export function useArrows() {
  const { arrow, arrowBox = 'circle' } = useDesignExtras().photos ?? {};
  const [Back, On] = arrow === 'arrow' || arrow === 'largeArrow' ? [ArrowLeft, ArrowRight] : [ChevronLeft, ChevronRight];
  return { Back, On, sign: arrow?.startsWith('large') ? 'size-8' : 'size-5', box: BOXES[arrowBox] };
}

/**
 * A row of cards that scrolls sideways: swiped on phones (the next card peeks in), with arrow buttons on wide screens. It is a
 * plain scroller, so it works without JavaScript and by keyboard; the arrows only appear when there is more to see.
 */
export function ShopSlider({ columns, label, labels, gap, children }: { columns: number; /** Between the cards, in pixels; left out, the usual room. */ gap?: number; label: string; labels: { previous: string; next: string }; children: ReactNode }) {
  const track = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ back: false, on: false });
  useEffect(() => {
    const node = track.current;
    if (!node) return;
    const measure = () => {
      const back = node.scrollLeft > 4;
      const on = node.scrollLeft + node.clientWidth < node.scrollWidth - 4;
      setMore((m) => (m.back === back && m.on === on ? m : { back, on }));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    node.addEventListener('scroll', measure, { passive: true });
    return () => { observer.disconnect(); node.removeEventListener('scroll', measure); };
  }, [children]);
  const step = (direction: 1 | -1) => {
    const node = track.current;
    if (!node) return;
    node.scrollBy({ left: direction * node.clientWidth, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  };
  const { Back, On, sign, box } = useArrows();
  const arrow = `absolute top-[38%] z-10 hidden size-11 place-items-center ${box} disabled:pointer-events-none disabled:opacity-0 @3xl:grid`;
  return (
    <div className="relative">
      <div ref={track} role="group" aria-label={label} tabIndex={more.back || more.on ? 0 : undefined} className={`${css.slider} -mx-4 scroll-px-4 px-4 @3xl:mx-0 @3xl:scroll-px-0 @3xl:px-0`} style={{ '--cols': columns, ...(gap !== undefined && { '--between': `${gap}px`, '--between-low': `min(${gap}px, 5cqw)` }) } as CSSProperties}>
        {children}
      </div>
      {(more.back || more.on) && (
        <>
          <button type="button" aria-label={labels.previous} disabled={!more.back} onClick={() => step(-1)} className={`${arrow} -left-3`}><Back className={sign} aria-hidden /></button>
          <button type="button" aria-label={labels.next} disabled={!more.on} onClick={() => step(1)} className={`${arrow} -right-3`}><On className={sign} aria-hidden /></button>
        </>
      )}
    </div>
  );
}
