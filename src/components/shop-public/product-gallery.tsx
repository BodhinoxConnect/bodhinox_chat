'use client';

/**
 * The large photo of a product. With several photos it is a row that is swiped (the browser's own scrolling with snap points), with the
 * photo's number, arrow buttons and the arrow keys; `column` and `grid` show all photos at once on wide screens and the same row on phones.
 * The page owns the photo's number, so small photos, the zoom and the chosen option move the row, and a swipe tells the page.
 * Unless all photos are shown, the server draws only the photo that counts and the row takes its place in the browser: the photo of the
 * first option is there from the start, and a shop that chose nothing has the HTML it always had.
 */
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight, ZoomIn } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { DesignOf } from '@/lib/commerce/shop-design';
import { imageSrcSet } from '@/lib/commerce/shop-images';

export type PhotoShow = NonNullable<DesignOf<'photos'>['show']>;
export const showsAllPhotos = (show: PhotoShow | undefined): boolean => show === 'column' || show === 'grid';

const never = () => () => {};
/** On wide screens all photos can be there at once, and a window that is closed has no width: nothing to move. */
const movable = (node: HTMLElement) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1;
const ALL = { column: '@3xl:grid-cols-1', grid: '@3xl:grid-cols-2' };
const ARROW = 'absolute top-1/2 z-10 size-11 -translate-y-1/2 place-items-center rounded-full bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-md ring-1 ring-black/10';

export function ProductGallery({ images, name, index, onIndex, lead = 0, show, whole = false, portrait, sizes, onZoom }: {
  images: string[]; name: string;
  /** The photo that is shown, and how another one is asked for. */
  index: number; onIndex: (index: number) => void;
  /** The photo of the chosen option: the first one where all photos are shown. */
  lead?: number;
  show?: PhotoShow;
  /** The whole photo in its frame instead of one that fills it. */
  whole?: boolean;
  portrait: boolean; sizes: string;
  /** Opens the full-screen photo; left out, a photo cannot be pressed. */
  onZoom?: (index: number) => void;
}) {
  const t = useTranslations('ShopPublic');
  const inBrowser = useSyncExternalStore(never, () => true, () => false);
  const track = useRef<HTMLDivElement>(null);
  /** Where the row is being moved to by the page; until it is there, its scrolling is not the buyer's. */
  const target = useRef<number | null>(null);
  /** How wide the row was when its photo was last put in place: 0 while it is not drawn, as in a window that opens. */
  const width = useRef(0);
  const total = images.length;
  const all = showsAllPhotos(show);
  const row = total > 1 && (all || inBrowser);

  useLayoutEffect(() => {
    const node = track.current;
    if (!row || !node) return;
    const drawn = width.current > 0;
    width.current = node.clientWidth;
    if (!movable(node)) return;
    const from = Math.round(node.scrollLeft / node.clientWidth);
    if (from === index && target.current === null) return;
    const jump = !drawn || Math.abs(from - index) > 1 || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.current = index;
    node.scrollTo({ left: index * node.clientWidth, behavior: jump ? 'instant' : 'smooth' });
  }, [index, row]);
  // Drawn at last, or of another width (a turned phone): the same photo is put in place without any movement.
  useEffect(() => {
    const node = track.current;
    if (!row || !node) return;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === width.current) return;
      width.current = node.clientWidth;
      target.current = null;
      if (movable(node)) node.scrollTo({ left: index * node.clientWidth, behavior: 'instant' });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [index, row]);

  const aspect = portrait ? 'aspect-[3/4]' : 'aspect-square';
  const frame = `${aspect} overflow-hidden rounded-[var(--shop-radius)] bg-black/5`;
  /** One photo in its frame, pressed to open it over the whole screen. */
  const framed = (i: number, look: string, extra: object = {}) => {
    const photo = images[i]
      // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
      ? <img src={images[i]} srcSet={imageSrcSet(images[i])} sizes={show === 'grid' && i !== lead ? '(min-width: 768px) 25vw, 100vw' : sizes} alt={name} {...extra} className={`size-full ${whole ? 'object-contain' : 'object-cover'}`} />
      : <div className="grid size-full place-items-center text-6xl opacity-30" aria-hidden>{name.slice(0, 1)}</div>;
    return onZoom && images[i] ? (
      <button key={i} type="button" onClick={() => onZoom(i)} aria-label={t('zoom.open', { n: i + 1, total })}
        className={`relative block w-full cursor-zoom-in ${look}`}>
        {photo}
        <span data-module="photo_zoom" className="absolute bottom-3 right-3 grid size-9 place-items-center rounded-full bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-sm">
          <ZoomIn className="size-4" aria-hidden />
        </span>
      </button>
    ) : <div key={i} className={look}>{photo}</div>;
  };
  if (!row) return framed(index, frame);

  // Round and round, so the button in use is never switched off under the finger.
  const go = (step: number) => onIndex((index + step + total) % total);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const node = e.currentTarget;
    if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || !movable(node)) return;
    e.preventDefault();
    const step = e.key === 'ArrowLeft' ? -1 : 1;
    // A photo that can be pressed hands the focus on to the next one.
    if (document.activeElement !== node) (node.children[(index + step + total) % total] as HTMLElement).focus({ preventScroll: true });
    go(step);
  };
  const mine = () => { target.current = null; };
  // Without small photos beside them the arrows are always there; otherwise only under a mouse and for the keyboard.
  const arrow = `${ARROW} ${all ? 'grid @3xl:hidden' : show === 'none' ? 'grid'
    : 'hidden opacity-0 transition-opacity focus-visible:opacity-100 group-hover/photos:opacity-100 group-focus-within/photos:opacity-100 [@media(hover:hover)]:grid'}`;
  return (
    <div className="group/photos relative">
      <div ref={track} role="group" aria-label={name} tabIndex={onZoom || all ? undefined : 0} onKeyDown={onKeyDown} onPointerDown={mine}
        onWheel={(e) => { if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) mine(); }}
        onScroll={(e) => {
          // A row that was just made wider or narrower is put in place first.
          if (e.currentTarget.clientWidth !== width.current) return;
          const at = Math.round(e.currentTarget.scrollLeft / e.currentTarget.clientWidth);
          if (target.current !== null) { if (at === target.current) mine(); return; }
          if (at !== index && at >= 0 && at < total) onIndex(at);
        }}
        className={`flex snap-x snap-mandatory overflow-x-auto overscroll-x-contain rounded-[var(--shop-radius)] -outline-offset-2! [scrollbar-width:none] [&::-webkit-scrollbar]:hidden${all ? ` @3xl:grid @3xl:gap-3 @3xl:overflow-visible ${ALL[show as keyof typeof ALL]}` : ''}`}>
        {images.map((src, i) => framed(i, `${aspect} shrink-0 basis-full snap-center snap-always overflow-hidden bg-black/5 -outline-offset-2!${all
          ? ` @3xl:rounded-[var(--shop-radius)]${i === lead ? ` @3xl:order-first${show === 'grid' && total % 2 ? ' @3xl:col-span-2' : ''}` : ''}` : ' w-full'}`, {
          // The ones beside it are there before they are swiped to.
          ...(Math.abs(i - index) > 1 && { loading: 'lazy' }), ...(i === index && { decoding: 'sync' }), ...(i > 0 && { alt: `${name}, ${t('imageN', { n: i + 1 })}` }),
        }))}
      </div>
      <p className={`pointer-events-none absolute bottom-3 left-3 rounded-full bg-black/65 px-2.5 py-1 text-xs tabular-nums text-white${show === 'none' ? '' : ' @3xl:hidden'}`} aria-live="polite">
        <span aria-hidden>{index + 1} / {total}</span><span className="sr-only">{t('zoom.photo', { n: index + 1, total })}</span>
      </p>
      <button type="button" aria-label={t('zoom.previous')} onClick={() => go(-1)} className={`${arrow} left-2`}><ChevronLeft className="size-5" aria-hidden /></button>
      <button type="button" aria-label={t('zoom.next')} onClick={() => go(1)} className={`${arrow} right-2`}><ChevronRight className="size-5" aria-hidden /></button>
    </div>
  );
}
