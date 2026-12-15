'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronRight, Pause, Play } from 'lucide-react';
import { ShopLink } from './shop-link';

const REDUCED = '(prefers-reduced-motion: reduce)';
const subscribe = (onChange: () => void) => {
  const query = window.matchMedia(REDUCED);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};
const EVERY_MS = 5000;

/**
 * One to four short lines above the header, one at a time. They change every few seconds until the visitor pauses them, points
 * at them or tabs into them; with reduced motion they only change when asked. Every line keeps its place, so nothing jumps.
 */
export function PromoBar({ lines, base }: { lines: Array<{ index: number; text: string; link: string | null }>; base: string }) {
  const t = useTranslations('ShopPublic');
  const reduced = useSyncExternalStore(subscribe, () => window.matchMedia(REDUCED).matches, () => false);
  const [at, setAt] = useState(0);
  const [paused, setPaused] = useState(false);
  const [held, setHeld] = useState(false);
  const many = lines.length > 1;
  const running = many && !paused && !held && !reduced;
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') setAt((n) => n + 1); }, EVERY_MS);
    return () => window.clearInterval(timer);
  }, [running]);
  const shown = at % lines.length;
  const Icon = reduced ? ChevronRight : paused ? Play : Pause;
  return (
    <section aria-label={t('promo.label')} data-module="promo_bar" className="bg-[var(--shop-text)] text-[var(--shop-bg)]"
      onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
      <div className="mx-auto flex min-h-10 max-w-[var(--shop-width)] items-center px-4">
        {many && <span aria-hidden className="hidden w-11 shrink-0 @2xl:block" />}
        <div className="grid min-w-0 flex-1 text-center text-xs font-medium @2xl:text-sm">
          {lines.map((l, i) => (
            <p key={l.index} data-item={l.index} className={`col-start-1 row-start-1 self-center transition-opacity duration-500 ${i === shown ? '' : 'invisible opacity-0'}`}>
              <ShopLink link={l.link} base={base} className={`inline-flex min-h-10 items-center py-1 ${l.link ? 'underline underline-offset-4' : ''}`}>{l.text}</ShopLink>
            </p>
          ))}
        </div>
        {many && (
          <button type="button" aria-label={t(reduced ? 'promo.next' : paused ? 'promo.play' : 'promo.pause')} onClick={() => (reduced ? setAt((n) => n + 1) : setPaused((p) => !p))}
            className="-mr-2 grid size-11 shrink-0 place-items-center rounded-full"><Icon className="size-4" aria-hidden /></button>
        )}
      </div>
    </section>
  );
}
