'use client';

import { useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import Link from './shop-nav';
import { X } from 'lucide-react';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import css from './shop.module.css';

/** One product marked on the picture, with everything its card shows already worked out. `index` is the block's place in the section. */
export interface LookPoint { index: number; x: number; y: number; name: string; price: string; before: string | null; href: string; image: string | null }

/** A picture with numbered points; a point opens a small card with the product's picture, price and link. Escape or the cross closes it. */
export function Lookbook({ points, dot, labels, children }: { points: LookPoint[]; /** The points' own colors; an open one has the shop's. */ dot?: { background: string; color: string }; labels: { view: string; close: string }; children: ReactNode }) {
  const uid = useId();
  const [open, setOpen] = useState<number | null>(null);
  const buttons = useRef<Record<number, HTMLButtonElement | null>>({});
  const shown = points.find((p) => p.index === open);
  const close = () => { if (open !== null) buttons.current[open]?.focus(); setOpen(null); };
  return (
    <div className="relative" onKeyDown={(e) => { if (e.key === 'Escape' && shown) { e.stopPropagation(); close(); } }}>
      {children}
      {points.map((p, i) => (
        <button key={p.index} type="button" data-item={p.index} ref={(node) => { buttons.current[p.index] = node; }}
          aria-expanded={open === p.index} aria-controls={`${uid}-card`} aria-label={`${p.name}, ${p.price}`}
          onClick={() => setOpen((o) => (o === p.index ? null : p.index))} style={{ left: `${p.x}%`, top: `${p.y}%` }}
          className="group absolute z-[1] grid size-11 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full">
          <span aria-hidden style={open === p.index ? undefined : dot} className={`grid size-7 place-items-center rounded-full text-xs font-bold shadow-md ring-4 ring-white/50 transition group-hover:scale-110 ${open === p.index
            ? 'bg-[var(--shop-primary)] text-[var(--shop-on-primary)]' : 'bg-white text-black'}`}>{i + 1}</span>
        </button>
      ))}
      <div id={`${uid}-card`} aria-live="polite">
        {shown && (
          <div className={`${css.card} flex items-center gap-3 rounded-[min(var(--shop-radius),16px)] bg-[var(--shop-surface)] p-3 text-[var(--shop-text)] shadow-xl ring-1 ring-black/10`}
            style={{ '--x': `${shown.x}%`, '--y': `${shown.y}%` } as CSSProperties} data-low={shown.y > 55 || undefined} data-right={shown.x > 50 || undefined}>
            {shown.image && (
              // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
              <img src={imageSrcSet(shown.image) ? `${shown.image}?w=320` : shown.image} alt="" className="size-16 shrink-0 rounded-[min(var(--shop-radius),10px)] object-cover" />
            )}
            <div className="min-w-0 flex-1 text-sm">
              <p className="line-clamp-2 font-medium">{shown.name}</p>
              <p className="mt-0.5 flex flex-wrap items-baseline gap-x-2"><span className="font-semibold">{shown.price}</span>{shown.before && <s className="text-xs opacity-70">{shown.before}</s>}</p>
              <Link href={shown.href} className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4">{labels.view}</Link>
            </div>
            <button type="button" aria-label={labels.close} onClick={close} className="grid size-11 shrink-0 place-items-center self-start rounded-full hover:bg-black/5"><X className="size-4" aria-hidden /></button>
          </div>
        )}
      </div>
    </div>
  );
}
