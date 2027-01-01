import type { PublicGalleryItem } from '@/lib/commerce/link-page';
import { imageSrcSet } from '@/lib/commerce/shop-images';

/** Backlog 302: the link page's own pictures and videos. Two pictures a row; a video, or a picture left alone, takes the whole row. */
export function LinkPageGallery({ items, labels }: { items: PublicGalleryItem[]; labels: { heading: string; picture: (n: number) => string; video: (n: number) => string } }) {
  if (!items.length) return null;
  return (
    <section className="w-full" aria-labelledby="gallery-heading">
      <h2 id="gallery-heading" className="mb-3 text-lg font-semibold" style={{ fontFamily: 'var(--shop-font-heading)' }}>{labels.heading}</h2>
      <ul className="grid grid-cols-2 gap-2">
        {items.map((item, i) => {
          // Pictures right before this one, back to the last video.
          const before = i - 1 - items.slice(0, i).map((x) => x.kind).lastIndexOf('video');
          const wide = item.kind === 'video' || (before % 2 === 0 && items[i + 1]?.kind !== 'image');
          const box = 'block w-full overflow-hidden rounded-[var(--shop-radius)]';
          return (
            <li key={item.id} className={wide ? 'col-span-2' : undefined}>
              <figure>
                {item.kind === 'video'
                  // The start of the file only; the fragment makes an iPhone draw the first picture.
                  ? <video src={`${item.url}#t=0.001`} controls playsInline preload="metadata" aria-label={item.alt ?? labels.video(i + 1)} className={`${box} max-h-[70svh] bg-black`} />
                  : <a href={item.url} target="_blank" rel="noopener noreferrer" className={`${box} bg-black/5 ${wide ? '' : 'aspect-square'}`}>
                      {/* eslint-disable-next-line @next/next/no-img-element -- our own media route */}
                      <img src={item.url} srcSet={imageSrcSet(item.url)} sizes={wide ? '(min-width: 480px) 448px, 100vw' : '(min-width: 480px) 224px, 50vw'}
                        alt={item.alt ?? labels.picture(i + 1)} loading="lazy" className={wide ? 'h-auto w-full' : 'size-full object-cover'} />
                    </a>}
                {/* Read out above already. */}
                {item.alt && <figcaption aria-hidden className="mt-1 break-words text-sm opacity-80">{item.alt}</figcaption>}
              </figure>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
