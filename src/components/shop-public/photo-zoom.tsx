'use client';

/**
 * A product photo over the whole screen (the photo_zoom module). It opens fitted; a tap, or the + and - buttons, switch to
 * 2.5 times as large and back. The large photo is moved by the browser's own scrolling (touch, wheel, arrow keys) and by
 * dragging with the mouse. The page and this window share one photo number, so the page shows the photo seen last.
 */
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { ChevronLeft, ChevronRight, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { imageSrcSet } from '@/lib/commerce/shop-images';

const LARGE = 2.5;
const ICON_BUTTON = 'grid size-11 shrink-0 place-items-center rounded-full hover:bg-black/5 disabled:opacity-30';

export function PhotoZoom({ images, index, onIndex, name, onClose }: {
  images: string[]; index: number; onIndex: (index: number) => void;
  /** The product's name: what the photos show. */
  name: string; onClose: () => void;
}) {
  const t = useTranslations('ShopPublic');
  const dialog = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const [large, setLarge] = useState(false);
  // Width over height, known once the photo has loaded: the box is the photo itself, so no empty edges can be scrolled to.
  const [ratio, setRatio] = useState(1);
  const src = images[index];
  const total = images.length;

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (!node.open) node.showModal();
    const root = document.documentElement;
    const before = root.style.overflow;
    root.style.overflow = 'hidden';
    return () => { root.style.overflow = before; if (node.open) node.close(); };
  }, []);

  /** Switches the size around a point of the screen (the middle when none is given), which stays where it is. */
  const resize = (to: boolean, point?: { x: number; y: number }) => {
    const box = scroller.current;
    const img = picture.current;
    if (!box || !img) return;
    const view = box.getBoundingClientRect();
    const was = img.getBoundingClientRect();
    const x = point?.x ?? view.left + view.width / 2;
    const y = point?.y ?? view.top + view.height / 2;
    flushSync(() => setLarge(to));
    const is = img.getBoundingClientRect();
    box.scrollLeft += is.left + ((x - was.left) / was.width) * is.width - x;
    box.scrollTop += is.top + ((y - was.top) / was.height) * is.height - y;
    // The arrow keys move the large photo, and the button just pressed is off now.
    box.focus({ preventScroll: true });
  };
  // Round and round, so the button in use is never switched off under the finger.
  const go = (step: number) => { setLarge(false); onIndex((index + step + total) % total); };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const from = drag.current;
    if (!from || !(e.buttons & 1)) return;
    const dx = e.clientX - from.x;
    const dy = e.clientY - from.y;
    if (!from.moved) {
      if (Math.hypot(dx, dy) < 5) return;
      from.moved = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    e.currentTarget.scrollTo(from.left - dx, from.top - dy);
  };

  return (
    <dialog ref={dialog} aria-label={name} onClose={() => { if (!dialog.current?.open) onClose(); }}
      onKeyDown={(e) => {
        if (large || total < 2 || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
        e.preventDefault();
        go(e.key === 'ArrowLeft' ? -1 : 1);
      }}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none flex-col overflow-hidden bg-[var(--shop-surface)] p-0 text-[var(--shop-text)] open:flex">
      <div className="flex items-center justify-between gap-2 px-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
        <p className="px-2 text-sm tabular-nums" role="status">{total > 1 && t('zoom.photo', { n: index + 1, total })}</p>
        <button type="button" aria-label={t('close')} onClick={() => dialog.current?.close()} className={ICON_BUTTON}><X className="size-5" aria-hidden /></button>
      </div>
      <div className="relative my-2 min-h-0 flex-1 [container-type:size]">
        <div ref={scroller} role="group" aria-label={t('zoom.photo', { n: index + 1, total })} tabIndex={large ? 0 : -1}
          onPointerDown={(e) => {
            // A finger scrolls by itself; the mouse drags.
            drag.current = large && e.pointerType === 'mouse' && e.button === 0
              ? { x: e.clientX, y: e.clientY, left: e.currentTarget.scrollLeft, top: e.currentTarget.scrollTop, moved: false } : null;
          }}
          onPointerMove={onPointerMove}
          className={`absolute inset-0 overscroll-contain -outline-offset-2! ${large ? 'overflow-auto' : 'overflow-hidden'}`}>
          <div className="grid size-max min-h-full min-w-full place-items-center">
            {/* eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL */}
            <img key={src} ref={picture} src={src} srcSet={large ? undefined : imageSrcSet(src)} sizes="100vw" alt={name} draggable={false}
              onLoad={(e) => { const { naturalWidth: w, naturalHeight: h } = e.currentTarget; if (w && h) setRatio(w / h); }}
              onClick={(e) => { if (!drag.current?.moved) resize(!large, { x: e.clientX, y: e.clientY }); }}
              style={{ width: `calc(min(100cqw, 100cqh * ${ratio}) * ${large ? LARGE : 1})`, aspectRatio: ratio }}
              className={`block h-auto max-w-none select-none object-contain ${large ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'}`} />
          </div>
        </div>
      </div>
      <div className="flex items-center justify-center gap-3 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        {total > 1 && <button type="button" aria-label={t('zoom.previous')} onClick={() => go(-1)} className={ICON_BUTTON}><ChevronLeft className="size-5" aria-hidden /></button>}
        <button type="button" aria-label={t('zoom.out')} disabled={!large} onClick={() => resize(false)} className={ICON_BUTTON}><ZoomOut className="size-5" aria-hidden /></button>
        <button type="button" aria-label={t('zoom.in')} disabled={large} onClick={() => resize(true)} className={ICON_BUTTON}><ZoomIn className="size-5" aria-hidden /></button>
        {total > 1 && <button type="button" aria-label={t('zoom.next')} onClick={() => go(1)} className={ICON_BUTTON}><ChevronRight className="size-5" aria-hidden /></button>}
      </div>
    </dialog>
  );
}
