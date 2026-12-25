'use client';

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useLongPathname } from './shop-nav';
import css from './shop-frame.module.css';

/** A finger that rests on the page moves it by less than this. */
const SMALL_MOVE = 6;

/** The logo, left out on the home page, where the shop's name is only read out. `shownHome`: in the builder, whether this is the home page. */
export function HomeLogo({ home, shownHome, name, children }: { home: string; shownHome?: boolean; name: string; children: ReactNode }) {
  const here = useLongPathname();
  // The box keeps its place in the row.
  return (shownHome ?? here === home) ? <div className="min-w-0"><span className="sr-only">{name}</span></div> : children;
}

/**
 * The header when it goes away while the page scrolls down (`back`: it comes back going up), or when it may lie see-through over the home page's first section, or with `elsewhere` over that of any other page (shop-frame.module.css does the drawing). It only tells the
 * styles what they cannot know: its real height, whether the page has scrolled under it, and which way it last went. Before that, and without JavaScript, it
 * scrolls away with the page, so light words never end up on the sections below.
 */
export function HeaderBar({ home, over: first, elsewhere = false, back = false, className, children }: {
  /** The home page's address; null in the builder, which only gives `over` on the home page. */
  home: string | null;
  /** On the home page. `shade`: light words on a picture. `room`: where the section makes room for it. */
  over: { text: string; shade: boolean; room: string; /** The shop has a light logo, which is not for dark words. */ dark?: boolean } | null;
  /** The other pages say themselves what they start with (leadAttributes in shop-frame.tsx). */
  elsewhere?: boolean; back?: boolean; className: string; children: ReactNode;
}) {
  const here = useLongPathname();
  const onHome = home === null ? !!first : here === home;
  const top = onHome ? first : null, over = !!top || (!onHome && elsewhere);
  const bar = useRef<HTMLElement>(null);
  const mark = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = bar.current, start = mark.current, frame = el?.parentElement;
    if (!over || !el || !start || !frame) return;
    el.dataset.at = 'top';
    // Once the header stands still at the top of what scrolls (the window, or the builder's canvas), its mark is above it.
    const passed = new IntersectionObserver(() => { el.dataset.at = el.getBoundingClientRect().top > start.getBoundingClientRect().top + 0.25 ? 'away' : 'top'; });
    passed.observe(start);
    const size = new ResizeObserver(() => frame.style.setProperty('--shop-header', `${el.offsetHeight}px`));
    size.observe(el);
    return () => { passed.disconnect(); size.disconnect(); delete el.dataset.at; };
  }, [over]);
  useEffect(() => {
    const el = bar.current, frame = el?.parentElement;
    if (!back || !el || !frame) return;
    // Measured on the frame, so it is the same where the window scrolls and where the builder's canvas does.
    const at = () => -frame.getBoundingClientRect().top;
    let last = at();
    const move = ({ target }: Event) => {
      // Past the end of the page (it bounces back there on iPhones) nobody is going up.
      const page = target instanceof Document ? target.scrollingElement : target as Element;
      if (page && page.scrollTop + page.clientHeight > page.scrollHeight + 1) return;
      const now = at();
      if (Math.abs(now - last) < SMALL_MOVE) return;
      el.toggleAttribute('data-gone', now > last && now > el.offsetHeight * 2);
      last = now;
    };
    document.addEventListener('scroll', move, { capture: true, passive: true });
    return () => { document.removeEventListener('scroll', move, true); el.removeAttribute('data-gone'); };
  }, [back]);
  return (
    <>
      <span ref={mark} aria-hidden className="pointer-events-none absolute size-px" />
      <header ref={bar} data-part="header" data-room={top?.room} data-picture={top?.shade || undefined} data-words={top?.dark ? 'dark' : undefined}
        style={top ? { '--over': top.text } as CSSProperties : undefined} className={over ? `${className} ${top ? css.over : css.pageOver}` : className}>{children}</header>
    </>
  );
}

/** The widest a panel gets (w-72), and the room it keeps to the edge of the screen. */
const PANEL = 288 + 8;
const CLOSE_MS = 180;
/** A wide panel hangs under the whole header, so the mouse has a way to go before it gets there. */
const WIDE_CLOSE_MS = 320;
/** The least a panel gets, however low the window is. */
const LEAST_ROOM = 120;

/** How tall a panel that starts at `top` can be so that its end is in view above `end`, in the shop's own pixels (`scale`: how large the builder draws them). */
export const panelRoom = (top: number, end: number, scale: number): number => Math.max(LEAST_ROOM, Math.floor((end - top) / scale));

/** Closes what is open beside this menu entry. The focus of a panel that goes away stays at its entry. */
export function closeOthers(entry: HTMLDetailsElement): void {
  for (const other of entry.parentElement?.querySelectorAll<HTMLDetailsElement>(':scope > details[open]') ?? []) {
    if (other === entry) continue;
    if (other.contains(document.activeElement)) other.querySelector('summary')?.focus({ preventScroll: true });
    other.open = false;
  }
}

/**
 * A top menu link with more links under it, on wide screens. A plain <details>, so it opens by click, touch, Enter and Space even without
 * JavaScript; this adds opening under a mouse, and closing with Escape, a press outside it, leaving it or following a link. `wide`: what opens hangs under the whole header, as wide as the shop, instead of under the link.
 */
export function MenuDrop({ label, className, wide = false, children }: { label: ReactNode; className: string; wide?: boolean; children: ReactNode }) {
  const box = useRef<HTMLDetailsElement>(null);
  const timer = useRef<number | undefined>(undefined);
  /** Opened by the mouse only being there: the first click then keeps it open instead of closing it. */
  const pointed = useRef(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const press = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (box.current?.contains(document.activeElement)) box.current.querySelector('summary')?.focus();
      setOpen(false);
    };
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', press, true); document.removeEventListener('keydown', key, true); };
  }, [open]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  /** A panel that would pass the right edge hangs from the link's other end, and a wide one ends where the window does. Measured before it opens, in the shop's own pixels (the builder draws it scaled). */
  const place = () => {
    const el = box.current, frame = el?.closest<HTMLElement>('[data-template]');
    if (!el || !frame) return;
    const edge = frame.getBoundingClientRect(), scale = edge.width / frame.offsetWidth || 1;
    if (wide) {
      const top = el.closest('header')?.getBoundingClientRect().bottom ?? 0;
      const end = Math.min(window.innerHeight, frame.closest('[data-canvas]')?.getBoundingClientRect().bottom ?? Infinity);
      el.style.setProperty('--shop-panel-room', `${panelRoom(top, end, scale)}px`);
    }
    el.toggleAttribute('data-end', (edge.right - el.getBoundingClientRect().left) / scale < PANEL);
  };
  return (
    <details ref={box} open={open} className={wide ? undefined : 'relative'} onToggle={(e) => { setOpen(e.currentTarget.open); if (e.currentTarget.open) place(); else pointed.current = false; }}
      onPointerDownCapture={place} onFocus={place}
      onBlur={(e) => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse') return;
        window.clearTimeout(timer.current);
        if (!open) { closeOthers(e.currentTarget); place(); pointed.current = true; setOpen(true); }
      }}
      onPointerLeave={(e) => { if (e.pointerType === 'mouse' && pointed.current) timer.current = window.setTimeout(() => setOpen(false), wide ? WIDE_CLOSE_MS : CLOSE_MS); }}>
      <summary className={`${className} relative flex cursor-pointer list-none items-center gap-1 after:absolute after:inset-x-0 after:-inset-y-1`}
        onClick={(e) => { if (open && pointed.current) { e.preventDefault(); pointed.current = false; } }}>
        {label}<ChevronDown className={`size-4 shrink-0 transition ${open ? 'rotate-180' : ''}`} aria-hidden />
      </summary>
      {/* The space above the panel belongs to it, so the mouse can cross it. */}
      <div className={wide ? 'absolute inset-x-0 top-full z-30' : `${css.panel} absolute top-full z-30 pt-2`} onClick={(e) => { if ((e.target as HTMLElement).closest('a')) setOpen(false); }}>{children}</div>
    </details>
  );
}

/** The folded menu: a plain <details> that also closes when a link in it is followed, by Escape and by a press outside, so it never stays over what the link led to. */
export function MenuFold({ className, children }: { className: string; children: ReactNode }) {
  const box = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => { if (box.current) box.current.open = false; };
    const press = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (box.current?.contains(document.activeElement)) box.current.querySelector('summary')?.focus();
      close();
    };
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', press, true); document.removeEventListener('keydown', key, true); };
  }, [open]);
  return (
    <details ref={box} className={className} onToggle={(e) => { if (e.target === e.currentTarget) setOpen(e.currentTarget.open); }}
      onClick={(e) => { if ((e.target as HTMLElement).closest('a') && box.current) box.current.open = false; }}>{children}</details>
  );
}
