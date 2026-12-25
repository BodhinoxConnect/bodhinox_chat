'use client';

// Turns every plain `title` hint in the app into the app's own tooltip: a soft
// card that fades in under (or above) the element, instead of the browser's
// black box. Mounted once in the dashboard shell; components keep writing
// `title=` as before. While the pointer is over an element its title moves to
// data-tt-title (so the browser shows nothing) and comes back when it leaves,
// so screen readers and tests still find it. `data-native-title` opts out.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';

type Tip = { text: string; x: number; y: number; side: 'top' | 'bottom' };

const SHOW_DELAY_MS = 350;

const norm = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
/** A hint that only repeats the words already on screen adds nothing, unless they are cut off. */
export function repeatsVisibleText(el: HTMLElement, text: string): boolean {
  const shown = norm(el.innerText || '');
  if (!shown || !shown.includes(norm(text))) return false;
  const truncated = [el, ...el.querySelectorAll<HTMLElement>('*')].some((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflow !== 'visible');
  return !truncated;
}

const GAP = 8;

export function TitleTooltips() {
  const [tip, setTip] = useState<Tip | null>(null);
  const [visible, setVisible] = useState(false);
  const current = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const observer = useRef<MutationObserver | null>(null);

  useEffect(() => {
    const clearTimer = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
    // Put the title back on the element we were showing.
    const release = () => {
      clearTimer();
      observer.current?.disconnect();
      const el = current.current;
      if (el?.dataset.ttTitle !== undefined) {
        if (!el.hasAttribute('title')) el.setAttribute('title', el.dataset.ttTitle);
        delete el.dataset.ttTitle;
      }
      current.current = null;
      setVisible(false);
    };
    const place = (el: HTMLElement, text: string) => {
      const r = el.getBoundingClientRect();
      const below = r.bottom + GAP + 40 < window.innerHeight;
      setTip({ text, x: r.left + r.width / 2, y: below ? r.bottom + GAP : r.top - GAP, side: below ? 'bottom' : 'top' });
      setVisible(true);
    };
    // Hide the browser's own tooltip by holding the title aside while hovered.
    const capture = (el: HTMLElement) => {
      const title = el.getAttribute('title');
      if (title !== null) {
        el.dataset.ttTitle = title;
        el.removeAttribute('title');
      }
      return el.dataset.ttTitle ?? '';
    };

    const onOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const el = (event.target as Element | null)?.closest?.('[title], [data-tt-title]') as HTMLElement | null;
      if (!el || el.closest('[data-native-title]') || el instanceof SVGElement) return;
      if (el === current.current) return;
      release();
      const text = capture(el).trim();
      // Tracked even when nothing shows, so leaving puts the title back.
      current.current = el;
      // A component that re-renders a new title while hovered: take that one instead.
      observer.current = new MutationObserver(() => {
        if (current.current !== el || !el.hasAttribute('title')) return;
        const next = capture(el).trim();
        if (next && !repeatsVisibleText(el, next)) place(el, next);
      });
      observer.current.observe(el, { attributes: true, attributeFilter: ['title'] });
      // No hint when it only repeats the label on screen (the browser's is held back too).
      if (!text || repeatsVisibleText(el, text)) return;
      timer.current = setTimeout(() => {
        if (current.current === el && el.isConnected) place(el, text);
      }, SHOW_DELAY_MS);
    };
    const onOut = (event: PointerEvent) => {
      const el = current.current;
      if (!el) return;
      const to = event.relatedTarget as Node | null;
      if (to && el.contains(to)) return;
      release();
    };

    document.addEventListener('pointerover', onOver, true);
    document.addEventListener('pointerout', onOut, true);
    document.addEventListener('pointerdown', release, true);
    document.addEventListener('scroll', release, true);
    window.addEventListener('blur', release);
    return () => {
      release();
      document.removeEventListener('pointerover', onOver, true);
      document.removeEventListener('pointerout', onOut, true);
      document.removeEventListener('pointerdown', release, true);
      document.removeEventListener('scroll', release, true);
      window.removeEventListener('blur', release);
    };
  }, []);

  if (!tip || typeof document === 'undefined') return null;
  return createPortal(
    <div
      role="tooltip"
      data-title-tooltip
      style={{
        left: Math.min(Math.max(tip.x, 12), window.innerWidth - 12),
        top: tip.y,
      }}
      className={cn(
        'pointer-events-none fixed z-[100] w-max max-w-[min(20rem,calc(100vw-24px))] -translate-x-1/2 rounded-lg px-2.5 py-1.5',
        'bg-popover/95 text-popover-foreground ring-border/70 text-xs leading-snug font-medium break-words whitespace-pre-line ring-1 backdrop-blur-md',
        'shadow-[0_8px_24px_-6px_rgb(0_0_0/0.18),0_2px_6px_-2px_rgb(0_0_0/0.08)]',
        'transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none',
        tip.side === 'top' && '-translate-y-full',
        visible ? 'scale-100 opacity-100' : 'scale-95 opacity-0',
      )}
    >
      {tip.text}
    </div>,
    document.body,
  );
}
