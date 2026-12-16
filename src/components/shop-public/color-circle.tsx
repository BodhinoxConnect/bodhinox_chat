/** A value of the product page's color option as a circle, a square or a photo. The button around it says the name. */
import { Check } from 'lucide-react';
import type { Swatch } from '@/lib/commerce/shop-colors';
import { imageSrcSet } from '@/lib/commerce/shop-images';

export type ColorFace = { photo: string } | Swatch;

export function ColorCircle({ face, square, chosen, crossed }: {
  face: ColorFace; square: boolean; chosen: boolean;
  /** Sold out: faded, with a line through it. */
  crossed: boolean;
}) {
  const photo = 'photo' in face;
  const faded = `absolute inset-0 size-full ${crossed ? 'opacity-40' : ''}`;
  // The ring of the chosen one is an outline of the circle itself; the button keeps its own for the keyboard.
  return (
    <span className={`relative block overflow-hidden border border-current/40 ${photo ? 'size-11' : 'size-8'} ${photo || square ? 'rounded-md' : 'rounded-full'} ${chosen ? 'outline-2 outline-offset-2 outline-[var(--shop-primary)]' : ''}`}>
      {photo
        // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
        ? <img src={imageSrcSet(face.photo) ? `${face.photo}?w=320` : face.photo} alt="" loading="lazy" className={`${faded} object-cover`} />
        : <span className={faded} style={{ background: face.color2 ? `linear-gradient(90deg, ${face.color} 50%, ${face.color2} 50%)` : face.color }} />}
      {crossed && (
        // Dark on light, so the line is seen on any color.
        <svg viewBox="0 0 32 32" className="absolute inset-0 size-full" aria-hidden>
          <path d="M0 32 32 0" stroke="#ffffff" strokeWidth={4} />
          <path d="M0 32 32 0" stroke="#000000" strokeWidth={1.5} />
        </svg>
      )}
      {chosen && (
        // On a spot of its own: two colors or a photo have no one color to be read on.
        <span className="absolute inset-0 m-auto grid size-4 place-items-center rounded-full bg-[var(--shop-primary)] text-[var(--shop-on-primary)]">
          <Check className="size-3" strokeWidth={3} aria-hidden />
        </span>
      )}
    </span>
  );
}
