'use client';

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import css from './shop.module.css';

/**
 * A row of cards that scrolls sideways: swiped on phones (the next card peeks in), with arrow buttons on wide screens. It is a
 * plain scroller, so it works without JavaScript and by keyboard; the arrows only appear when there is more to see.
 */
export function ShopSlider({ columns, label, labels, children }: { columns: number; label: string; labels: { previous: string; next: string }; children: ReactNode }) {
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
  const arrow = 'absolute top-[38%] z-10 hidden size-11 place-items-center rounded-full bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-md ring-1 ring-black/10 disabled:pointer-events-none disabled:opacity-0 @3xl:grid';
  return (
    <div className="relative">
      <div ref={track} role="group" aria-label={label} tabIndex={more.back || more.on ? 0 : undefined} className={`${css.slider} -mx-4 scroll-px-4 px-4 @3xl:mx-0 @3xl:scroll-px-0 @3xl:px-0`} style={{ '--cols': columns } as CSSProperties}>
        {children}
      </div>
      {(more.back || more.on) && (
        <>
          <button type="button" aria-label={labels.previous} disabled={!more.back} onClick={() => step(-1)} className={`${arrow} -left-3`}><ChevronLeft className="size-5" aria-hidden /></button>
          <button type="button" aria-label={labels.next} disabled={!more.on} onClick={() => step(1)} className={`${arrow} -right-3`}><ChevronRight className="size-5" aria-hidden /></button>
        </>
      )}
    </div>
  );
}
