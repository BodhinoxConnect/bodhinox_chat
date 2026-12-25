'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

/**
 * The shop's popup window. On the shop it is the browser's own modal dialog: the rest of the page is inert, the keyboard stays
 * inside, Escape closes it and focus returns to where it was. `strict` (the age check) has no way out but its own buttons.
 * `sheet`: wide, and on phones it comes up from the bottom edge. `drawer`: as tall as the screen, at its right side.
 * In the builder's preview it is an ordinary block inside the shop's frame, so it never locks the builder itself.
 */
export function ShopDialog({ open, onClose, title, closeLabel, strict = false, preview = false, sheet = false, side = false, drawer = false, kept = false, name, children }: {
  open: boolean; onClose: () => void;
  /** The id of the heading inside. */
  title: string; closeLabel: string; strict?: boolean; preview?: boolean; sheet?: boolean;
  /** Wider on computers: a picture stands beside the words. */
  side?: boolean;
  drawer?: boolean;
  /** What is inside is in the page while the window is closed too, so it can be found by search; nobody sees it or gets into it then. */
  kept?: boolean;
  /** The module this window belongs to (the builder finds it by data-module). */
  name: string; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node || preview || !open) return;
    if (!node.open) node.showModal();
    const root = document.documentElement;
    const before = root.style.overflow;
    root.style.overflow = 'hidden';
    return () => { root.style.overflow = before; if (node.open) node.close(); };
  }, [open, preview]);

  const look = drawer ? 'w-[min(26rem,calc(100%-2.5rem))] bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-2xl' : sheet ? 'w-full max-w-none rounded-t-[min(var(--shop-radius),24px)] bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-2xl md:w-[min(56rem,calc(100%-2rem))] md:rounded-[min(var(--shop-radius),24px)]'
    : `w-[min(26rem,calc(100%-2rem))] rounded-[min(var(--shop-radius),24px)] bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-2xl${side ? ' @3xl:w-[min(48rem,calc(100%-2rem))]' : ''}`;
  const cross = !strict && (
    <button type="button" aria-label={closeLabel} onClick={onClose}
      className="absolute right-2 top-2 z-10 grid size-11 place-items-center rounded-full bg-[var(--shop-surface)]/85 hover:bg-[var(--shop-surface)]">
      <X className="size-5" aria-hidden />
    </button>
  );
  if (preview) return open ? (
    <div data-module={name} className={`absolute inset-0 z-40 ${strict ? 'bg-black/95' : 'bg-black/55'}`}>
      <div role="group" aria-labelledby={title} className={`sticky top-16 mx-auto overflow-hidden ${look}`}>{cross}{children}</div>
    </div>
  ) : null;
  return (
    <dialog ref={ref} data-module={name} data-sheet={sheet || undefined} aria-labelledby={title}
      onCancel={(e) => { if (strict) e.preventDefault(); }}
      onClose={() => {
        if (ref.current?.open) return;
        // Some browsers close a modal on a second Escape whatever the page says; a strict one opens again.
        if (strict && open) ref.current?.showModal(); else onClose();
      }}
      onClick={(e) => {
        const target = e.target as HTMLElement;
        if (!strict && (target === e.currentTarget || target.closest('a'))) onClose();
      }}
      className={`${drawer ? 'my-0 ml-auto mr-0 h-dvh max-h-none! motion-safe:animate-in motion-safe:slide-in-from-right-8 motion-safe:fade-in' : sheet ? 'mx-auto mb-0 mt-auto md:my-auto motion-safe:animate-in motion-safe:slide-in-from-bottom-8 motion-safe:fade-in' : 'm-auto'} max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain p-0 ${look} ${strict ? 'backdrop:bg-black/95' : 'backdrop:bg-black/55'}`}>
      {(open || kept) && <div className="relative">{sheet || drawer ? <div className="sticky top-0 z-20 h-0">{cross}</div> : cross}{children}</div>}
    </dialog>
  );
}
