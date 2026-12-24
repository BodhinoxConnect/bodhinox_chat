'use client';

import { useEffect, useState } from 'react';
import { ArrowUp } from 'lucide-react';
import css from './shop.module.css';

/** A round button that appears after about one and a half screens and goes back to the top. Always shown in the builder's preview, where it does nothing. */
export function BackToTop({ label, side, preview = false }: { label: string; side: 'left' | 'right'; preview?: boolean }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (preview) return;
    const update = () => setShown(window.scrollY > window.innerHeight * 1.5);
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, [preview]);
  if (!shown && !preview) return null;
  const go = () => {
    if (preview) return;
    window.scrollTo({ top: 0, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    document.getElementById('shop-main')?.focus({ preventScroll: true });
  };
  return (
    <button type="button" data-module="back_to_top" aria-label={label} onClick={go}
      className={`${css.lifted} ${side === 'left' ? 'left-4' : 'right-4'} grid size-12 place-items-center rounded-full bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-lg ring-1 ring-black/10`}>
      <ArrowUp className="size-5" aria-hidden />
    </button>
  );
}
