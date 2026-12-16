'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import { ShopLink } from './shop-link';

const REDUCED = '(prefers-reduced-motion: reduce)';
const subscribe = (onChange: () => void) => {
  const query = window.matchMedia(REDUCED);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};
const EVERY_SECONDS = 5;

/**
 * One to five short lines above the header, one at a time. They change every few seconds until the visitor pauses them, points
 * at them or tabs into them; with reduced motion they only change when asked. Every line keeps its place, so nothing jumps. `arrows`: buttons to the line before and after. `seconds`: how long each line stays.
 */
export function PromoBar({ lines, base, arrows = false, seconds = EVERY_SECONDS }: { lines: Array<{ index: number; text: string; link: string | null }>; base: string; arrows?: boolean; seconds?: number }) {
  const t = useTranslations('ShopPublic');
  const reduced = useSyncExternalStore(subscribe, () => window.matchMedia(REDUCED).matches, () => false);
  const [at, setAt] = useState(0);
  const [paused, setPaused] = useState(false);
  /** The mouse on it and the keyboard in it each hold the line that is shown. */
  const [pointed, setPointed] = useState(false);
  const [focused, setFocused] = useState(false);
  const many = lines.length > 1;
  const running = many && !paused && !pointed && !focused && !reduced;
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') setAt((n) => n + 1); }, seconds * 1000);
    return () => window.clearInterval(timer);
  }, [running, seconds]);
  const shown = ((at % lines.length) + lines.length) % lines.length;
  const Icon = reduced ? ChevronRight : paused ? Play : Pause;
  const steps = many && arrows;
  const step = (by: 1 | -1) => (
    <button type="button" aria-label={t(by > 0 ? 'promo.next' : 'promo.previous')} onClick={() => setAt((n) => n + by)} className={`grid size-11 shrink-0 place-items-center rounded-full ${by > 0 ? '-mr-2' : '-ml-2'}`}>
      {by > 0 ? <ChevronRight className="size-4" aria-hidden /> : <ChevronLeft className="size-4" aria-hidden />}
    </button>
  );
  return (
    <section aria-label={t('promo.label')} data-module="promo_bar" className="bg-[var(--shop-text)] text-[var(--shop-bg)]"
      onMouseEnter={() => setPointed(true)} onMouseLeave={() => setPointed(false)} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
      <div className="mx-auto flex min-h-10 max-w-[var(--shop-width)] items-center px-4">
        {steps ? step(-1) : many && <span aria-hidden className="hidden w-11 shrink-0 @2xl:block" />}
        {/* The line a visitor asks for is read out; those that come by themselves are not. */}
        <div aria-live={steps ? (running ? 'off' : 'polite') : undefined} className={`grid min-w-0 flex-1 text-center text-xs font-medium @2xl:text-sm${steps ? ' [overflow-wrap:anywhere]' : ''}`}>
          {lines.map((l, i) => (
            <p key={l.index} data-item={l.index} className={`col-start-1 row-start-1 self-center transition-opacity duration-500 ${i === shown ? '' : 'invisible opacity-0'}`}>
              <ShopLink link={l.link} base={base} className={`inline-flex min-h-10 items-center py-1 ${l.link ? 'underline underline-offset-4' : ''}`}>{l.text}</ShopLink>
            </p>
          ))}
        </div>
        {/* With arrows there is nothing left for this button to do where nothing moves by itself. */}
        {many && !(steps && reduced) && (
          <button type="button" aria-label={t(reduced ? 'promo.next' : paused ? 'promo.play' : 'promo.pause')} onClick={() => (reduced ? setAt((n) => n + 1) : setPaused((p) => !p))}
            className={steps ? 'grid size-11 shrink-0 place-items-center rounded-full' : '-mr-2 grid size-11 shrink-0 place-items-center rounded-full'}><Icon className="size-4" aria-hidden /></button>
        )}
        {steps && step(1)}
      </div>
    </section>
  );
}
