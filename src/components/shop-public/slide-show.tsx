'use client';

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Pause, Play } from 'lucide-react';
import { useArrows } from './shop-slider';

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

const next = (now: number, all: number) => (now + 1) % all, back = (now: number, all: number) => (now - 1 + all) % all;

/**
 * The slideshow's moving parts around the same swiped row of slides: arrows, and changing by itself until the visitor pauses it, points at
 * it, tabs into it, swipes or leaves the tab. With reduced motion it never moves by itself. It only scrolls its own row, never the page.
 */
export function SlideShow({ className, seconds, arrows, mark, total = 0, preview, labels, children }: {
  className: string; /** Null: it does not change by itself. */ seconds: number | null; arrows: boolean;
  /** The place among the slides: as dots to press, or as "2 / 5", which is only to be seen: every slide says its number to screen readers itself. */
  mark?: 'dots' | 'count'; total?: number;
  /** In the builder it stands still, so words can be typed. */ preview?: boolean;
  labels: { previous: string; next: string; play: string; pause: string; /** The name of each slide's dot. */ slides: string[] }; children: ReactNode;
}) {
  const row = useRef<HTMLDivElement>(null);
  const reduced = useSyncExternalStore(subscribe, () => window.matchMedia(REDUCED).matches, () => false);
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState(false);
  const [at, setAt] = useState(0);
  const show = (which: (now: number, all: number) => number) => {
    const node = row.current;
    if (!node) return;
    const slides = [...node.children] as HTMLElement[];
    const slide = slides[which(shown(node), slides.length)];
    if (slide) node.scrollTo({ left: slide.offsetLeft - node.offsetLeft - (node.clientWidth - slide.offsetWidth) / 2, behavior: window.matchMedia(REDUCED).matches ? 'auto' : 'smooth' });
  };
  const running = seconds !== null && !preview && !paused && !held && !reduced;
  useEffect(() => {
    if (!running || seconds === null) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') show(next); }, seconds * 1000);
    return () => window.clearInterval(timer);
  }, [running, seconds]);
  const { Back, On, sign, box } = useArrows();
  const control = `grid size-11 place-items-center ${box} focus-visible:!-outline-offset-4`;
  return (
    <div className="relative" onPointerEnter={(e) => { if (e.pointerType === 'mouse') setHeld(true); }} onPointerLeave={() => setHeld(false)}
      onFocus={(e) => { if (e.target.matches(':focus-visible')) setHeld(true); }} onBlur={() => setHeld(false)}>
      {/* A finger on it means the visitor is in charge from now on. */}
      <section ref={row} aria-roledescription="carousel" className={className} onTouchStart={() => setPaused(true)} onScroll={mark && ((e) => setAt(shown(e.currentTarget)))}>{children}</section>
      {mark === 'dots' && (
        // Each dot has the room of a fingertip. Where they do not fit beside the pause button they take a second line.
        <div onTouchStart={() => setPaused(true)} className={`absolute bottom-5 left-4 isolate z-10 flex flex-wrap ${seconds === null ? 'max-w-[calc(100%-1rem)]' : 'max-w-[calc(100%-5.25rem)]'}`}>
          <span aria-hidden className="absolute inset-x-1 inset-y-2 -z-10 rounded-full bg-black/65" />
          {labels.slides.map((name, i) => (
            <button key={i} type="button" data-preview-control aria-label={name} aria-current={i === at || undefined} onClick={() => show(() => i)} className="grid size-11 cursor-pointer place-items-center rounded-full focus-visible:!-outline-offset-4">
              <span className={`h-2 rounded-full transition-[width] motion-reduce:transition-none ${i === at ? 'w-5 bg-white' : 'w-2 bg-white/60'}`} />
            </button>
          ))}
        </div>
      )}
      {mark === 'count' && (
        <div aria-hidden className="pointer-events-none absolute bottom-5 left-4 z-10 flex h-11 items-center">
          <p className="flex items-center gap-1.5 rounded-full bg-black/65 px-3 py-1.5 text-sm tabular-nums text-white">
            {`${at + 1} / ${total}`}
          </p>
        </div>
      )}
      <div className="absolute bottom-5 right-4 z-10 flex gap-2">
        {arrows && <button type="button" data-preview-control aria-label={labels.previous} onClick={() => show(back)} className={`${control} @max-3xl:hidden`}><Back className={sign} aria-hidden /></button>}
        {seconds !== null && !reduced && (
          <button type="button" data-preview-control aria-label={paused ? labels.play : labels.pause} onClick={() => setPaused((on) => !on)} className={control}>
            {paused ? <Play className="size-4" aria-hidden /> : <Pause className="size-4" aria-hidden />}
          </button>
        )}
        {arrows && <button type="button" data-preview-control aria-label={labels.next} onClick={() => show(next)} className={`${control} @max-3xl:hidden`}><On className={sign} aria-hidden /></button>}
      </div>
    </div>
  );
}
