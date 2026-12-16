'use client';

import { useState, type ReactNode } from 'react';

/**
 * The photos of a product on its card, swiped on phones (design.card.swipe): the browser's own scrolling with snap points, so it works
 * without JavaScript too, and a swipe never opens the product. Wide screens show the first photo alone; the others are hidden there by
 * product-card.tsx, so they are not loaded either. The keyboard reaches all photos on the product's page.
 */
export function SwipePhotos({ total, left, children }: { total: number; /** The number stands on the left: the badge is on the right. */ left: boolean; children: ReactNode }) {
  const [at, setAt] = useState(0);
  return (
    <>
      <div tabIndex={-1} onScroll={({ currentTarget: row }) => setAt(Math.min(total - 1, Math.round(row.scrollLeft / (row.clientWidth || 1))))}
        className="flex size-full snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden @2xl:overflow-hidden">{children}</div>
      <p aria-hidden className={`pointer-events-none absolute bottom-2 ${left ? 'left-2' : 'right-2'} rounded-full bg-black/65 px-2 py-0.5 text-xs tabular-nums text-white @2xl:hidden`}>{at + 1} / {total}</p>
    </>
  );
}
