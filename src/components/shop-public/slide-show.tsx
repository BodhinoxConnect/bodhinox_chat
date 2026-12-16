'use client';

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';

const REDUCED = '(prefers-reduced-motion: reduce)';
const subscribe = (onChange: () => void) => {
  const query = window.matchMedia(REDUCED);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};

/** The slide in the middle of the row. */
const shown = (node: HTMLElement) => {
  const slides = [...node.children] as HTMLElement[], middle = node.scrollLeft + node.clientWidth / 2;
  const found = slides.findIndex((s) => s.offsetLeft - node.offsetLeft + s.offsetWidth > middle);
  return found < 0 ? slides.length - 1 : found;
};

/**
 * The slideshow's moving parts around the same swiped row of slides: arrows, and changing by itself until the visitor pauses it, points at
 * it, tabs into it, swipes or leaves the tab. With reduced motion it never moves by itself. It only scrolls its own row, never the page.
 */
export function SlideShow({ className, seconds, arrows, mark, total = 0, preview, labels, children }: {
  className: string; /** Null: it does not change by itself. */ seconds: number | null; arrows: boolean;
  /** The place among the slides, as dots or as "2 / 5". Only to be seen: every slide says its number to screen readers itself. */
  mark?: 'dots' | 'count'; total?: number;
  /** In the builder it stands still, so words can be typed. */ preview?: boolean;
  labels: { previous: string; next: string; play: string; pause: string }; children: ReactNode;
}) {
  const row = useRef<HTMLDivElement>(null);
  const reduced = useSyncExternalStore(subscribe, () => window.matchMedia(REDUCED).matches, () => false);
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState(false);
  const [at, setAt] = useState(0);
  const go = (way: 1 | -1) => {
    const node = row.current;
    if (!node) return;
    const slides = [...node.children] as HTMLElement[];
    const next = slides[(shown(node) + way + slides.length) % slides.length];
    if (next) node.scrollTo({ left: next.offsetLeft - node.offsetLeft - (node.clientWidth - next.offsetWidth) / 2, behavior: window.matchMedia(REDUCED).matches ? 'auto' : 'smooth' });
  };
  const running = seconds !== null && !preview && !paused && !held && !reduced;
  useEffect(() => {
    if (!running || seconds === null) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') go(1); }, seconds * 1000);
    return () => window.clearInterval(timer);
  }, [running, seconds]);
  const control = 'grid size-11 place-items-center rounded-full bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-md ring-1 ring-black/10 focus-visible:!-outline-offset-4';
  return (
    <div className="relative" onPointerEnter={(e) => { if (e.pointerType === 'mouse') setHeld(true); }} onPointerLeave={() => setHeld(false)}
      onFocus={(e) => { if (e.target.matches(':focus-visible')) setHeld(true); }} onBlur={() => setHeld(false)}>
      {/* A finger on it means the visitor is in charge from now on. */}
      <section ref={row} aria-roledescription="carousel" className={className} onTouchStart={() => setPaused(true)} onScroll={mark && ((e) => setAt(shown(e.currentTarget)))}>{children}</section>
      {mark && (
        <div aria-hidden className="pointer-events-none absolute bottom-5 left-4 z-10 flex h-11 items-center">
          <p className="flex items-center gap-1.5 rounded-full bg-black/65 px-3 py-1.5 text-sm tabular-nums text-white">
            {mark === 'count' ? `${at + 1} / ${total}` : Array.from({ length: total }, (_, i) => <span key={i} className={`h-2 rounded-full transition-[width] ${i === at ? 'w-5 bg-white' : 'w-2 bg-white/60'}`} />)}
          </p>
        </div>
      )}
      <div className="absolute bottom-5 right-4 z-10 flex gap-2">
        {arrows && <button type="button" data-preview-control aria-label={labels.previous} onClick={() => go(-1)} className={`${control} max-@3xl:hidden`}><ChevronLeft className="size-5" aria-hidden /></button>}
        {seconds !== null && !reduced && (
          <button type="button" data-preview-control aria-label={paused ? labels.play : labels.pause} onClick={() => setPaused((on) => !on)} className={control}>
            {paused ? <Play className="size-4" aria-hidden /> : <Pause className="size-4" aria-hidden />}
          </button>
        )}
        {arrows && <button type="button" data-preview-control aria-label={labels.next} onClick={() => go(1)} className={`${control} max-@3xl:hidden`}><ChevronRight className="size-5" aria-hidden /></button>}
      </div>
    </div>
  );
}
