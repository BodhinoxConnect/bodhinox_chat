'use client';

/**
 * The large photo of a product. With several photos it is a row that is swiped (the browser's own scrolling with snap points), with the
 * photo's number, arrow buttons and the arrow keys; `column` and `grid` show all photos at once on wide screens and the same row on phones.
 * On phones the edge of the next photo can be seen beside it ("next"), and dots can take the place of the number.
 * The page owns the photo's number, so small photos, the zoom and the chosen option move the row, and a swipe tells the page.
 * Unless all photos are shown, the server draws only the photo that counts and the row takes its place in the browser: the photo of the
 * first option is there from the start, and a shop that chose nothing has the HTML it always had.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { Play, ZoomIn } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { ProductVideo } from '@/lib/commerce/catalogue/product-video';
import type { DesignOf } from '@/lib/commerce/shop-design';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import { useArrows } from './shop-slider';

export type PhotoShow = NonNullable<DesignOf<'photos'>['show']>;
export const showsAllPhotos = (show: PhotoShow | undefined): boolean => show === 'column' || show === 'grid';

const never = () => () => {};
/** On wide screens all photos can be there at once, and a window that is closed has no width: nothing to move. */
const movable = (node: HTMLElement) => node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1;
/** From one photo of the row to the next. With the next one's edge in view that is less than the row's width. */
const stepOf = (node: HTMLElement) => (node.dataset.peek ? (node.children[1] as HTMLElement).offsetLeft - (node.children[0] as HTMLElement).offsetLeft : 0) || node.clientWidth;
const ALL = { column: '@3xl:grid-cols-1', grid: '@3xl:grid-cols-2' };
const ARROW = 'absolute top-1/2 z-10 size-11 -translate-y-1/2 place-items-center';
/** The edge of a photo: around each one where several are in view, else around the row. */
const EDGE = {
  all: 'border-[length:var(--shop-photo-border)] border-[color:var(--shop-photo-line)]',
  phone: '@max-3xl:border-[length:var(--shop-photo-border)] @max-3xl:border-[color:var(--shop-photo-line)]',
  wide: '@3xl:border-[length:var(--shop-photo-border)] @3xl:border-[color:var(--shop-photo-line)]',
};
/** As wide as a photo can be that is no higher than the screen below the shop's header; two in a row can be twice that. */
const LOW = {
  square: ['@3xl:max-w-[calc(100dvh-8rem)]', '@3xl:max-w-[calc((100dvh-8rem)*2)]'],
  portrait: ['@3xl:max-w-[calc((100dvh-8rem)*0.75)]', '@3xl:max-w-[calc((100dvh-8rem)*1.5)]'],
};
/** More dots than this do not fit beside each other: then it is the number. */
const MOST_DOTS = 12;

interface Media {
  /** The seller's words for a photo, by its address. */
  alts?: Record<string, string>;
  video?: ProductVideo;
}
const MediaContext = createContext<Media>({});

/** What the product page knows about its photos beyond their addresses; the gallery under it reads it. */
export function ProductMedia({ alts, video, children }: Media & { children: ReactNode }) {
  return <MediaContext.Provider value={{ alts, video }}>{children}</MediaContext.Provider>;
}

const TILE = 'inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] px-4 text-sm font-medium text-[var(--shop-text)] shadow-sm ring-1 ring-black/5';

/**
 * The video under the photos: nothing of it is fetched before the buyer taps. A file then plays here (the buyer starts it, so no sound
 * comes unasked); a YouTube or Vimeo video opens on its own site.
 */
function VideoTile({ video, name }: { video: ProductVideo; name: string }) {
  const t = useTranslations('ShopPublic');
  const [open, setOpen] = useState(false);
  if (video.kind !== 'file') return (
    <a href={video.url} target="_blank" rel="noopener noreferrer" className={TILE}>
      <Play className="size-4" aria-hidden />{t(video.kind === 'youtube' ? 'playOnYouTube' : 'watchOnVimeo')}
    </a>
  );
  return open
    ? <video src={video.url} controls playsInline preload="metadata" aria-label={name} className="w-full rounded-[var(--shop-radius)] bg-black" />
    : <button type="button" onClick={() => setOpen(true)} className={TILE}><Play className="size-4" aria-hidden />{t('playVideo')}</button>;
}

export function ProductGallery({ images, name, index, onIndex, lead = 0, show, whole = false, look = {}, portrait, sizes, onZoom }: {
  images: string[]; name: string;
  /** The photo that is shown, and how another one is asked for. */
  index: number; onIndex: (index: number) => void;
  /** The photo of the chosen option: the first one where all photos are shown. */
  lead?: number;
  show?: PhotoShow;
  /** The whole photo in its frame instead of one that fills it. */
  whole?: boolean;
  /** The rest of the shop's design of its photos. */
  look?: Pick<DesignOf<'photos'>, 'phone' | 'low' | 'corners' | 'border'>;
  portrait: boolean; sizes: string;
  /** Opens the full-screen photo; left out, a photo cannot be pressed. */
  onZoom?: (index: number) => void;
}) {
  const t = useTranslations('ShopPublic');
  const { alts, video } = useContext(MediaContext);
  const withVideo = (photos: ReactNode) => (video ? <div className="flex flex-col gap-2">{photos}<VideoTile video={video} name={name} /></div> : photos);
  const inBrowser = useSyncExternalStore(never, () => true, () => false);
  const track = useRef<HTMLDivElement>(null);
  /** Where the row is being moved to by the page; until it is there, its scrolling is not the buyer's. */
  const target = useRef<number | null>(null);
  /** How wide the row was when its photo was last put in place: 0 while it is not drawn, as in a window that opens. */
  const width = useRef(0);
  const total = images.length;
  const all = showsAllPhotos(show);
  const row = total > 1 && (all || inBrowser);
  const { Back, On, sign, box } = useArrows();
  const peek = look.phone === 'next';

  useLayoutEffect(() => {
    const node = track.current;
    if (!row || !node) return;
    const drawn = width.current > 0;
    width.current = node.clientWidth;
    if (!movable(node)) return;
    const from = Math.round(node.scrollLeft / stepOf(node));
    if (from === index && target.current === null) return;
    const jump = !drawn || Math.abs(from - index) > 1 || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.current = index;
    node.scrollTo({ left: index * stepOf(node), behavior: jump ? 'instant' : 'smooth' });
  }, [index, row]);
  // Drawn at last, or of another width (a turned phone): the same photo is put in place without any movement.
  useEffect(() => {
    const node = track.current;
    if (!row || !node) return;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === width.current) return;
      width.current = node.clientWidth;
      target.current = null;
      if (movable(node)) node.scrollTo({ left: index * stepOf(node), behavior: 'instant' });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [index, row]);

  const aspect = portrait ? 'aspect-[3/4]' : 'aspect-square';
  const corners = look.corners === undefined ? '' : ' [--shop-radius:var(--shop-photo-corners)]', edged = !!look.border;
  const low = look.low ? ` w-full @3xl:mx-auto ${LOW[portrait ? 'portrait' : 'square'][show === 'grid' && total > 1 ? 1 : 0]}` : '';
  const frame = `${aspect} overflow-hidden rounded-[var(--shop-radius)] bg-black/5${corners}${edged ? ` ${EDGE.all}` : ''}${low}`;
  /** One photo in its frame, pressed to open it over the whole screen. */
  const framed = (i: number, look: string, extra: object = {}) => {
    const photo = images[i]
      // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
      ? <img src={images[i]} srcSet={imageSrcSet(images[i])} sizes={show === 'grid' && i !== lead ? '(min-width: 768px) 25vw, 100vw' : sizes} alt={alts?.[images[i]] || name} {...extra} className={`size-full ${whole ? 'object-contain' : 'object-cover'}`} />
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
  if (!row) return withVideo(framed(index, frame));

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
  const arrow = `${ARROW} ${box} ${all ? 'grid @3xl:hidden' : show === 'none' || show === 'dots' ? 'grid'
    : 'hidden opacity-0 transition-opacity focus-visible:opacity-100 group-hover/photos:opacity-100 group-focus-within/photos:opacity-100 [@media(hover:hover)]:grid'}`;
  // Which photo it is: on phones always, on wide screens where there are no small photos to show it.
  const few = total <= MOST_DOTS;
  const onPhone = few && (look.phone ?? show) === 'dots' ? 'dots' : 'number';
  const onWide = show === 'dots' ? (few ? 'dots' : 'number') : show === 'none' ? 'number' : null;
  const place = (kind: 'dots' | 'number', where: string) => (
    <p className={`pointer-events-none absolute bottom-3 ${kind === 'dots' ? 'left-1/2 flex -translate-x-1/2 gap-1.5 rounded-full bg-black/65 p-2' : 'left-3 rounded-full bg-black/65 px-2.5 py-1 text-xs tabular-nums text-white'}${where}`} aria-live="polite">
      {kind === 'dots' ? images.map((_, i) => <span key={i} aria-hidden className={`size-1.5 rounded-full ${i === index ? 'bg-white' : 'bg-white/50'}`} />) : <span aria-hidden>{index + 1} / {total}</span>}
      <span className="sr-only">{t('zoom.photo', { n: index + 1, total })}</span>
    </p>
  );
  const [around, each] = all && peek ? [null, EDGE.all] : all ? [EDGE.phone, EDGE.wide] : peek ? [EDGE.wide, EDGE.phone] : [EDGE.all, null];
  return withVideo(
    <div className={`group/photos relative${corners}${low}`}>
      <div ref={track} data-peek={peek || undefined} role="group" aria-label={name} tabIndex={onZoom || all ? undefined : 0} onKeyDown={onKeyDown} onPointerDown={mine}
        onWheel={(e) => { if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) mine(); }}
        onScroll={(e) => {
          // A row that was just made wider or narrower is put in place first.
          if (e.currentTarget.clientWidth !== width.current) return;
          const at = Math.round(e.currentTarget.scrollLeft / stepOf(e.currentTarget));
          if (target.current !== null) { if (at === target.current) mine(); return; }
          if (at !== index && at >= 0 && at < total) onIndex(at);
        }}
        className={`flex snap-x snap-mandatory overflow-x-auto overscroll-x-contain ${peek ? '@max-3xl:gap-2 @3xl:rounded-[var(--shop-radius)]' : 'rounded-[var(--shop-radius)]'} -outline-offset-2! [scrollbar-width:none] [&::-webkit-scrollbar]:hidden${edged && around ? ` ${around}` : ''}${all ? ` @3xl:grid @3xl:gap-3 @3xl:overflow-visible ${ALL[show as keyof typeof ALL]}` : ''}`}>
        {images.map((src, i) => framed(i, `${aspect} shrink-0 ${peek ? 'basis-[88%] snap-start @max-3xl:rounded-[var(--shop-radius)] @3xl:basis-full' : 'basis-full snap-center'} snap-always overflow-hidden bg-black/5 -outline-offset-2!${edged && each ? ` ${each}` : ''}${all
          ? ` @3xl:rounded-[var(--shop-radius)]${i === lead ? ` @3xl:order-first${show === 'grid' && total % 2 ? ' @3xl:col-span-2' : ''}` : ''}` : peek ? '' : ' w-full'}`, {
          // The ones beside it are there before they are swiped to.
          ...(Math.abs(i - index) > 1 && { loading: 'lazy' }), ...(i === index && { decoding: 'sync' }), ...(i > 0 && !alts?.[src] && { alt: `${name}, ${t('imageN', { n: i + 1 })}` }),
        }))}
      </div>
      {place(onPhone, onWide === onPhone ? '' : ' @3xl:hidden')}
      {onWide && onWide !== onPhone && place(onWide, ' @max-3xl:hidden')}
      <button type="button" aria-label={t('zoom.previous')} onClick={() => go(-1)} className={`${arrow} left-2`}><Back className={sign} aria-hidden /></button>
      <button type="button" aria-label={t('zoom.next')} onClick={() => go(1)} className={`${arrow} right-2`}><On className={sign} aria-hidden /></button>
    </div>,
  );
}
