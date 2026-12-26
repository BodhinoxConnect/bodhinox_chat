'use client';

import { useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useArrows } from './shop-slider';

/**
 * The photos of a product on its card, swiped on phones (design.card.swipe): the browser's own scrolling with snap points, so it works
 * without JavaScript too, and a swipe never opens the product. Wide screens show the first photo alone, unless `wide`; the others are hidden
 * there by product-card.tsx, so they are not loaded either. With `wide` a mouse has arrows, which are no buttons: they lie in the card's link. The keyboard reaches all photos on the product's page.
 */
export function SwipePhotos({ total, left, wide = false, children }: { total: number; wide?: boolean; /** The number stands on the left: the badge is on the right. */ left: boolean; children: ReactNode }) {
  const [at, setAt] = useState(0);
  const row = useRef<HTMLDivElement>(null);
  const { Back, On, sign, box } = useArrows();
  // Round and round, as on the product's page. The link around it is not followed.
  const go = (step: number) => (e: MouseEvent) => {
    e.preventDefault();
    const node = row.current;
    node?.scrollTo({ left: ((at + step + total) % total) * node.clientWidth, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  };
  const arrow = `absolute top-1/2 hidden size-11 -translate-y-1/2 place-items-center opacity-0 transition-opacity group-hover:opacity-100 @2xl:[@media(hover:hover)]:grid ${box}`;
  return (
    <>
      <div ref={row} tabIndex={-1} onScroll={({ currentTarget: row }) => setAt(Math.min(total - 1, Math.round(row.scrollLeft / (row.clientWidth || 1))))}
        className={`flex size-full snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden${wide ? '' : ' @2xl:overflow-hidden'}`}>{children}</div>
      <p aria-hidden className={`pointer-events-none absolute bottom-2 ${left ? 'left-2' : 'right-2'} rounded-full bg-black/65 px-2 py-0.5 text-xs tabular-nums text-white${wide ? '' : ' @2xl:hidden'}`}>{at + 1} / {total}</p>
      {wide && (
        <>
          <span aria-hidden onClick={go(-1)} className={`${arrow} left-1`}><Back className={sign} /></span>
          <span aria-hidden onClick={go(1)} className={`${arrow} right-1`}><On className={sign} /></span>
        </>
      )}
    </>
  );
}
