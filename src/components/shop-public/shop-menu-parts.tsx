/** The pieces of the top menu: the words of an entry with its badge, the one picture an entry can have, and the wide panel under the header. Drawn by shop-frame.tsx. */
import type { ReactNode } from 'react';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import type { MenuExtras, MenuPicture } from '@/lib/commerce/shop-menu';
import { ShopLink } from './shop-link';
import frame from './shop-frame.module.css';

/** The words of an entry. The badge is part of them, so it is read out too. */
export function MenuWords({ link: { label, badge } }: { link: { label: string } & Pick<MenuExtras, 'badge'> }) {
  if (!badge) return label;
  return (
    <span className="min-w-0">{label}{' '}
      <span className="ml-0.5 inline-block max-w-full rounded-full bg-[var(--shop-accent)] px-2 align-middle text-xs font-semibold leading-5 tracking-normal text-[var(--shop-on-accent)]">{badge}</span>
    </span>
  );
}

/** The picture with its words, all of it one link. `name`: what the link is called when the picture has no words. */
export function PictureCard({ picture, src, name, base, className }: { picture: MenuPicture; src: string | null; name: string; base: string; className: string }) {
  const { title, text, link } = picture;
  if (!src && !title && !text) return null;
  return (
    <ShopLink link={link} base={base} className={`group/picture flex flex-col gap-1 rounded-[var(--shop-radius)] text-sm normal-case tracking-normal ${className}`}>
      {src && (
        // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
        <img src={src} srcSet={imageSrcSet(src)} sizes="288px" alt={title || text ? '' : name} loading="lazy" className="mb-1 aspect-[4/3] w-full rounded-[var(--shop-radius)] object-cover" />
      )}
      {title && <span className={`font-semibold${link ? ' group-hover/picture:underline' : ''}`}>{title}</span>}
      {text && <span className="opacity-80">{text}</span>}
    </ShopLink>
  );
}

/** What opens under the whole header: the links side by side, the picture after them. It carries the classes the shop's own panel design looks for. */
export function WidePanel({ links, picture }: { links: ReactNode; picture: ReactNode }) {
  return (
    <div className={`${frame.wide} border-t border-black/10 bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-lg`}>
      <div className="mx-auto flex max-w-[var(--shop-width)] items-start gap-8 px-4 py-6">
        <div className="grid min-w-0 flex-1 grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] content-start gap-x-4">{links}</div>
        {picture}
      </div>
    </div>
  );
}
