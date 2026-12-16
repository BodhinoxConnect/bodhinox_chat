/**
 * The options that came to the ready sections later: how many cards stand in a row or whether they slide, the shape of their pictures, the
 * part of a picture that stays in view, and another picture for phones. Without them a section is drawn exactly as before, so every
 * helper is given the section's own classes and only steps in when an option is set. Pure, for the server and the browser.
 */
import type { ReactNode } from 'react';
import { Img, str, type SectionContext } from './section-kit';
import { ShopSlider } from './shop-slider';
import type { FieldValues } from '@/lib/commerce/shop-sections';

const FOCUS: Record<string, string> = { top: 'object-top', bottom: 'object-bottom', left: 'object-left', right: 'object-right' };
/** The part of a picture that stays in view, as a class; nothing for the middle. */
export const focusClass = (values: FieldValues): string => FOCUS[str(values, 'focus') ?? ''] ?? '';

const SHAPES: Record<string, string> = { auto: 'h-auto', square: 'aspect-square', portrait: 'aspect-[3/4]', wide: 'aspect-[16/9]', round: 'aspect-square !rounded-full' };
/** A picture's chosen shape, or the one the section has without a choice. A missing picture has no shape of its own. */
export function shapeClass(values: FieldValues, usual: string, missing = false): string {
  const shape = str(values, 'shape') ?? '';
  return shape === 'auto' && missing ? 'aspect-[4/3]' : SHAPES[shape] ?? usual;
}

/** A picture, and the owner's other one instead of it below the width where the shop's header folds its menu. The one that is not shown is not loaded. */
export function TwoPictures({ values, ctx, src, className, alt = '', eager }: { values: FieldValues; ctx: SectionContext; src: string; className: string; alt?: string; eager?: boolean }) {
  const phone = ctx.image(str(values, 'phoneImage'));
  const look = `${className} ${focusClass(values)}`.trimEnd();
  if (!phone) return <Img src={src} alt={alt} eager={eager} className={look} />;
  return (
    <>
      <Img src={phone} alt={alt} className={`${look} @3xl:hidden`} />
      <Img src={src} alt={alt} className={`${look} max-@3xl:hidden`} />
    </>
  );
}

/** Pictures stand two in a row on phones, cards with words one. */
const PICTURES: Record<string, string> = {
  1: 'grid-cols-1', 2: 'grid-cols-2', 3: 'grid-cols-2 @3xl:grid-cols-3', 4: 'grid-cols-2 @3xl:grid-cols-4', 5: 'grid-cols-2 @3xl:grid-cols-3 @5xl:grid-cols-5', 6: 'grid-cols-2 @3xl:grid-cols-3 @5xl:grid-cols-6',
};
const WORDS: Record<string, string> = {
  1: 'grid-cols-1', 2: '@2xl:grid-cols-2', 3: '@2xl:grid-cols-2 @3xl:grid-cols-3', 4: '@2xl:grid-cols-2 @5xl:grid-cols-4', 5: '@2xl:grid-cols-2 @5xl:grid-cols-5', 6: '@2xl:grid-cols-3 @5xl:grid-cols-6',
};

/**
 * Cards in rows or as a slider. `usual` is the class of the grid without a choice; a chosen number changes only the columns, so `gap` is
 * given apart. `words`: cards with text, which need the width of a phone.
 */
export function CardRows({ values, ctx, label, usual, gap, words = false, usualColumns, children }: {
  values: FieldValues; ctx: SectionContext; label: string; usual: string; gap: string; words?: boolean; /** In view at once in a slider. */ usualColumns: number; children: ReactNode;
}) {
  const own = Number(str(values, 'perRow')) || 0;
  if (str(values, 'view') === 'slider') return (
    // "row" gives a card most of a phone's width, as product cards in a row have.
    <div data-card={words ? 'row' : 'plain'}>
      <ShopSlider columns={own || usualColumns} label={label} labels={{ previous: ctx.t('slider.back'), next: ctx.t('slider.on') }}>{children}</ShopSlider>
    </div>
  );
  return <div className={own ? `grid ${gap} ${(words ? WORDS : PICTURES)[own]}` : usual}>{children}</div>;
}
