import { Fragment, type ComponentProps, type CSSProperties, type ReactNode } from 'react';
import Link from '@/components/shop-public/shop-nav';
import { LinkPageAnchor } from './link-page-anchor';
import { ChevronRight } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { CARD_IMAGE_SIZES, imageSrcSet } from '@/lib/commerce/shop-images';
import { productPath } from '@/lib/commerce/shop-paths';
import { isColorOption, swatchOf } from '@/lib/commerce/shop-colors';
import { USUAL_PARTS, type CardDesign, type CardPart } from '@/lib/commerce/shop-design';
import { SHADOWS } from '@/lib/commerce/shop-design-css';
import { readableOn, type CardLook, type DrawnLayout } from '@/lib/commerce/shop-templates';
import { SecondPicture } from './card-second';
import { SwipePhotos } from './product-swipe';
import { Stars } from './product-reviews';
import { QuickAdd } from './quick-add';
import { QuickView } from './quick-view';
import { percentOff, priceText } from './price-text';
import { PriceWord } from './price-word';
import type { ShopT } from './shop-link';

/**
 * Card texts. `sale`, `add` and `added` are optional so older callers keep
 * working; without `add` a card shows no quick add, without `sale` no sale badge.
 */
export interface CardLabels { soldOut: string; from: string; sale?: (percent: number) => string; add?: string; added?: string; /** For a product with options, where the shop's design shows the button on every card. */ choose?: string }

/** Every card text from the shop's translations. */
export const cardLabels = (t: ShopT): Required<CardLabels> => ({
  soldOut: t('soldOut'), from: t('from'), sale: (percent) => t('card.sale', { percent }), add: t('addOne'), added: t('card.added'), choose: t('card.choose'),
});
/** Those of the button alone, for cards that have none of their own: only when the shop's design shows it on every card. */
export const buttonLabels = (t: ShopT, layout: DrawnLayout): Pick<CardLabels, 'add' | 'added' | 'choose'> =>
  (layout.look?.card?.button === 'show' ? { add: t('addOne'), added: t('card.added'), choose: t('card.choose') } : {});

const WEIGHTS = { normal: 400, medium: 500, bold: 700 };
const PLACES = { 'top-left': 'left-2 top-2', 'top-right': 'right-2 top-2', 'bottom-left': 'bottom-2 left-2', 'bottom-right': 'bottom-2 right-2' };
const ALIGN = { left: ['text-left', 'justify-start'], center: ['text-center', 'justify-center'], right: ['text-right', 'justify-end'] };
/** Two cards stand side by side on a phone, so letters get smaller there with the screen. */
const letters = (px: number | undefined): string | undefined => (px === undefined ? undefined : px <= 16 ? `${px}px` : `min(${px}px, max(16px, 4.8cqw))`);
/** No style at all rather than an empty one: the card is then drawn as it always was. */
const styled = (style: CSSProperties): CSSProperties | undefined => {
  const set = Object.entries(style).filter(([, value]) => value !== undefined);
  return set.length ? Object.fromEntries(set) : undefined;
};

/** The layout for cards in a row that is swiped itself: photos that are swiped would keep it from moving. */
export const inSlider = (layout: DrawnLayout): DrawnLayout => (layout.look?.card?.swipe ? { ...layout, look: { ...layout.look, card: { ...layout.look.card, swipe: undefined } } } : layout);

/** Behind a photo that does not fill its frame, and solid, for a second one lies on the first. */
const QUIET = 'bg-[var(--shop-surface)] bg-[linear-gradient(rgb(0_0_0/0.05),rgb(0_0_0/0.05))]';

/** The product's colors as small circles, for those with a name we know the color of. `like`: as the circles of its page are, or the photos of the variants. */
function Colors({ product, className, like }: { product: PublicProduct; className: string; like?: CardDesign['dots'] }) {
  const option = [...new Set(product.variants.flatMap((v) => Object.keys(v.options)))].find((name) => isColorOption(name));
  const names = option ? [...new Set(product.variants.map((v) => v.options[option]).filter(Boolean))] : [];
  const photoOf = (name: string) => (like === 'photo' && product.variants.filter((v) => v.options[option!] === name && v.imageIndex !== null).map((v) => product.images[v.imageIndex!]).find(Boolean)) || null;
  const faces = names.flatMap((name) => { const photo = photoOf(name), face = swatchOf(name, []); return photo || face ? [{ name, face, photo }] : []; });
  if (!faces.length) return null;
  const shown = faces.slice(0, 5);
  return (
    <p className={`flex flex-wrap items-center gap-1 text-xs ${className}`}>
      <span className="sr-only">{names.join(', ')}</span>
      {shown.map(({ name, face, photo }) => {
        const paint = face && { background: face.color2 ? `linear-gradient(90deg, ${face.color} 50%, ${face.color2} 50%)` : face.color };
        if (!like) return <span key={name} aria-hidden title={name} className="size-4 rounded-full border border-current/30" style={paint ?? undefined} />;
        // Smaller than on the product's page, and its corners and edge with it.
        const look = { borderRadius: `calc(var(--shop-circle-corners, ${photo ? '8px' : '40px'}) * 0.65)`, borderWidth: 'min(var(--shop-circle-border, 1px), 2px)', borderColor: 'var(--shop-circle-line, color-mix(in srgb, currentColor 30%, transparent))' };
        return photo
          // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
          ? <img key={name} src={imageSrcSet(photo) ? `${photo}?w=320` : photo} alt="" title={name} loading="lazy" className="size-7 object-cover" style={look} />
          : <span key={name} aria-hidden title={name} className={like === 'photo' ? 'size-7' : 'size-5'} style={{ ...paint, ...look }} />;
      })}
      {names.length > shown.length && <span aria-hidden>+{names.length - shown.length}</span>}
    </p>
  );
}

/** The one place a card builds its product link. */
const productHref = (handle: string, product: PublicProduct) => productPath(handle, product);

/** The card's link: next/link, or (v2.4-e2, the link page's click redirect) a plain anchor that nothing prefetches. */
function CardLink({ tracked, ...rest }: ComponentProps<typeof Link> & { tracked: boolean }) {
  return tracked ? <LinkPageAnchor href={String(rest.href)} className={rest.className}>{rest.children}</LinkPageAnchor> : <Link {...rest} />;
}

/**
 * One product in a grid, drawn the template's way (layout.card): `plain`
 * (image, name and price below), `bordered` (a bordered card with a quick add
 * button), `overlay` (name and price over the image) or `row` (a compact row
 * with a round + button, for long grocery lists). Lowest price with the
 * compare-at price struck through, a sale badge, sold out, the rating.
 * What a card does under the pointer is the shop's choice (a class on
 * the frame); shop-frame.module.css finds the cards by data-product-card.
 * With `choose` every kind of card has its button, and a product with
 * options to choose gets one with these words, to its page, or to a
 * window with the options where the shop's design says so (quick-view.tsx).
 * The shop's own design (layout.look, shop-design.ts) changes what is in
 * the card, its colors, edge, letters and badge, and wins over all of this.
 */
export function ProductCard({ handle, product, currency, layout, locale, labels, choose: asked, phone, trackedHref }: {
  handle: string; product: PublicProduct; currency: string | null; layout: DrawnLayout; locale: string; labels: CardLabels;
  choose?: string;
  /** The card fills the row on phones (ProductGrid), so its picture is asked for twice as wide there. */
  phone?: 1;
  /** v2.4-e2: the link page's redirect for this product, opened through a plain anchor. */
  trackedHref?: string;
}) {
  const cheapest = [...product.variants].sort((a, b) => a.priceMinor - b.priceMinor)[0];
  const varied = new Set(product.variants.map((v) => v.priceMinor)).size > 1;
  const soldOut = product.variants.every((v) => !v.inStock);
  const money = (minor: number) => priceText(minor, currency, locale, layout.look?.code);
  const onSale = !!cheapest && cheapest.compareAtMinor !== null && cheapest.compareAtMinor > cheapest.priceMinor;
  const percent = onSale ? percentOff(cheapest.priceMinor, cheapest.compareAtMinor) : 0;
  // Quick add only when there is nothing to choose: one variant, in stock.
  const only = product.variants.length === 1 && product.variants[0].inStock ? product.variants[0] : null;
  const quick = only && labels.add ? { variantId: only.id, available: only.available, label: labels.add, added: labels.added ?? labels.add } : null;
  const { card: own = {}, badge = {}, paint } = layout.look ?? {};
  // The design says whether cards have a button; left open, the look and the list do.
  const choose = own.button === 'hide' ? undefined : own.button === 'show' ? asked || labels.choose : asked;
  const withButton = own.button === 'hide' ? false : own.button === 'show' || !!choose;
  const pick = choose && !soldOut && product.variants.length > 1 ? choose : null;
  const href = trackedHref ?? productHref(handle, product);
  const tracked = trackedHref !== undefined;
  const card = layout.card;
  // The link looks like QuickAdd, which is client code and so cannot lend its classes.
  const press = (round: boolean, note?: 'left' | 'right' | 'before') => (quick
    ? <QuickAdd handle={handle} variantId={quick.variantId} available={quick.available} label={round ? `${quick.label}: ${product.name}` : quick.label} addedLabel={quick.added} round={round} note={note} />
    : pick && (own.view ? (
      <QuickView handle={handle} product={{ name: product.name, images: product.images, variants: product.variants, digital: product.digital, imageAlts: product.imageAlts }} currency={currency}
        href={href} portrait={layout.image === 'portrait'} label={pick} round={round} />
    ) : (
      <CardLink tracked={tracked} href={href} aria-label={`${pick}: ${product.name}`} className={round
        ? 'grid size-11 shrink-0 place-items-center rounded-full bg-[var(--shop-primary)] text-[var(--shop-on-primary)]'
        : 'flex h-11 w-full items-center justify-center rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-3 text-center text-sm font-semibold leading-tight text-[var(--shop-on-primary)]'}>
        {round ? <ChevronRight className="size-4" aria-hidden /> : pick}
      </CardLink>
    )));
  // The button's own colors take the place of the main color and of the shop's main button, for it alone.
  const { buttonFill, buttonText = buttonFill && readableOn(buttonFill) } = own;
  const buttonStyle = styled({ ...(buttonFill && { '--shop-primary': buttonFill, '--shop-main-fill': buttonFill }), ...(buttonText && { '--shop-on-primary': buttonText, '--shop-main-text': buttonText }) } as CSSProperties);
  // Measured on the whole shop (globals.css): a narrow column on a computer is no phone.
  const onPhones = own.buttonPhone === 'hide' ? ' @max-2xl/shop:hidden' : '';
  const button = (round: boolean, note?: 'left' | 'right' | 'before') => {
    const it = press(round, note);
    return it && (buttonStyle || onPhones) ? <div style={buttonStyle} className={`contents${onPhones}`}>{it}</div> : it;
  };

  // Over the photo the words take its lower part, so a badge for the bottom goes to the top there.
  const corner = badge.place ?? 'top-left';
  const place = PLACES[card === 'overlay' ? corner.replace('bottom', 'top') as typeof corner : corner];
  const letterCase = badge.letterCase && (badge.letterCase === 'upper' ? 'uppercase' : 'none');
  const badgeStyle = (fill: string | undefined, text: string | undefined) => styled({
    background: fill, color: text ?? (fill && readableOn(fill)), borderRadius: badge.corners === undefined ? undefined : `${badge.corners}px`, textTransform: letterCase,
  });
  const badges = (
    <>
      {soldOut && <span style={badgeStyle(badge.soldFill, badge.soldText)} className={`absolute ${place} rounded-full bg-black/75 px-2 py-0.5 text-xs font-medium text-white`}>{labels.soldOut}</span>}
      {!soldOut && onSale && percent > 0 && labels.sale && (
        <span style={badgeStyle(badge.saleFill, badge.saleText)} className={`absolute ${place} rounded-full bg-[var(--shop-accent)] px-2 py-0.5 text-xs font-semibold text-[var(--shop-on-accent)]`}>{labels.sale(percent)}</span>
      )}
    </>
  );
  const sizes = card === 'row' ? '80px' : phone ? CARD_IMAGE_SIZES.replace(/50vw$/, '100vw') : CARD_IMAGE_SIZES;
  // Only where the photo stands above the words: one behind them, or a small one beside them, leaves no room for a finger.
  const swiped = own.swipe && (card === 'plain' || card === 'bordered') && product.images.length > 1;
  const whole = own.fit === 'whole' && card !== 'overlay', quiet = whole ? QUIET : 'bg-black/5';
  const second = product.images[1] && <SecondPicture src={product.images[1]} srcSet={imageSrcSet(product.images[1])} sizes={sizes} whole={whole ? QUIET : undefined} />;
  const picture = (look: string, className = whole ? look.replace('object-cover', 'object-contain') : look) => (swiped ? (
    <>
      <SwipePhotos total={product.images.length} wide={own.swipeWide} left={badge.place === 'bottom-right'}>
        {product.images.map((src, i) => (
          // eslint-disable-next-line @next/next/no-img-element -- as below
          <img key={i} src={src} srcSet={imageSrcSet(src)} sizes={sizes} alt={i ? '' : product.imageAlts?.[0] || product.name} loading="lazy" className={`${className} shrink-0 snap-center snap-always ${i && !own.swipeWide ? '@2xl:hidden' : ''}`} />
        ))}
      </SwipePhotos>
      {!own.swipeWide && <span className="hidden @2xl:contents">{second}</span>}
    </>
  ) : product.images[0]
    ? (
      <>
        {/* eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL */}
        <img src={product.images[0]} srcSet={imageSrcSet(product.images[0])} sizes={sizes} alt={product.imageAlts?.[0] || product.name} loading="lazy" className={className} />
        {second}
      </>
    ) : <div className="grid size-full place-items-center text-3xl opacity-30" aria-hidden>{product.name.slice(0, 1)}</div>);
  // A card that has an edge or a color around it keeps its words away from that edge.
  const bordered = card === 'bordered', boxed = bordered || !!own.fill || !!own.border || (!!own.shadow && own.shadow !== 'none');
  // Without a color behind it a card takes the section's: there its own text colors are used where they can be read (buttonFit).
  const bare = card === 'plain' && !own.fill;
  const [aligned, lined] = own.align ? ALIGN[own.align] : [];
  const lineUp = lined ? ` ${lined}` : '';
  const oldFirst = onSale && layout.look?.oldFirst;
  const before = onSale && <s className="text-xs opacity-70">{oldFirst && <PriceWord kind="old" />}{money(cheapest.compareAtMinor!)}</s>;
  const price = (tone: string) => cheapest && (
    <p style={styled({ fontSize: letters(own.priceSize) })} className={`flex flex-wrap items-baseline gap-x-2 text-sm${lineUp}`}>
      {oldFirst && before}
      <span style={styled({ color: own.priceColor && (!own.fill && card !== 'overlay' ? 'var(--shop-card-price, var(--shop-primary))' : own.priceColor) })} className={`font-semibold ${tone}`}>{oldFirst && <PriceWord kind="now" />}{varied ? `${labels.from} ` : ''}{money(cheapest.priceMinor)}</span>
      {!oldFirst && before}
    </p>
  );
  const rating = product.rating && (
    <p className={`flex items-center gap-1 text-xs @2xl:text-sm${lineUp}`}>
      <Stars value={product.rating.average} label={`${product.rating.average}/5`} look={layout.look?.stars} />
      {!layout.look?.noCount && <span className="opacity-70">({product.rating.count})</span>}
    </p>
  );
  const aspect = layout.image === 'portrait' ? 'aspect-[3/4]' : 'aspect-square';
  const name = (className: string) => (
    <h3 style={styled({ fontSize: letters(own.nameSize), ...(own.nameSize !== undefined && { lineHeight: 1.35, overflowWrap: 'anywhere' }), fontWeight: own.nameWeight && WEIGHTS[own.nameWeight] })} className={className}>{product.name}</h3>
  );
  /** The words in the shop's own order, or the look's. */
  const parts: readonly CardPart[] = own.parts ?? USUAL_PARTS[card];
  const other = (part: CardPart) => (part === 'category' ? product.categoryName && <p className="text-xs opacity-70">{product.categoryName}</p>
    : part === 'rating' ? rating : <Colors product={product} className={lined ?? ''} like={own.dots} />);
  const words = (draw: Partial<Record<CardPart, ReactNode>>) => parts.map((part) => (
    // On a phone there is room on the photo for the name and the price alone.
    part in draw ? <Fragment key={part}>{draw[part]}</Fragment> : card === 'overlay' ? <div key={part} className="hidden @2xl:block">{other(part)}</div> : <Fragment key={part}>{other(part)}</Fragment>
  ));
  const wordsStyle = styled({ gap: own.gap === undefined ? undefined : `${own.gap}px`, padding: own.pad === undefined ? undefined : card === 'overlay' ? `min(${own.pad}px, 4cqw)` : `${own.pad}px` });
  const overlay = card === 'overlay';
  // The corners of a card without an edge are those of its photo.
  const photoCorners = card === 'plain' && !boxed ? own.corners : own.photoCorners;
  const photoStyle = styled({ borderRadius: photoCorners === undefined ? undefined : `${photoCorners}px` });
  const edge: CSSProperties = {
    ...(own.border !== undefined && { border: own.border ? `${own.border}px solid ${own.borderColor ?? 'color-mix(in srgb, currentColor 22%, transparent)'}` : 'none' }),
    ...(own.corners !== undefined && (card !== 'plain' || boxed) && { borderRadius: `${own.corners}px` }), 
    // The line that a look has anyway is a ring, which is a shadow too: it stays beside a chosen shadow, and one of the shop's own takes its place.
    ...((own.shadow || own.border !== undefined) && { boxShadow: `${own.border === undefined ? 'var(--tw-ring-shadow, 0 0 #0000)' : '0 0 #0000'}, ${SHADOWS[own.shadow ?? 'none']}` }),
  };
  const boxStyle = styled({ ...(bare && own.text ? { color: 'var(--shop-card-text, inherit)' } : !overlay && (own.fill || own.text) && { ...paint, color: 'var(--shop-text)', ...(own.fill && { background: own.fill }) }), ...edge } as CSSProperties);

  if (card === 'row') return (
    <div data-product-card style={boxStyle} className="flex items-center gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-2 ring-1 ring-black/5">
      <CardLink tracked={tracked} href={href} className="flex min-w-0 flex-1 items-center gap-3">
        <div style={photoStyle} className={`relative size-20 shrink-0 overflow-hidden rounded-[var(--shop-radius)] ${quiet}`}>{picture('size-full object-cover')}</div>
        <div style={wordsStyle} className={`flex min-w-0 ${aligned ? `flex-1 ${aligned} ` : ''}flex-col gap-0.5`}>
          {words({ name: name('line-clamp-2 text-sm font-medium'), price: price('text-[var(--shop-primary)]') })}
          {soldOut ? <span style={styled({ textTransform: letterCase })} className="text-xs opacity-70">{labels.soldOut}</span>
            : onSale && percent > 0 && labels.sale && <span style={styled({ textTransform: letterCase })} className="text-xs font-semibold text-[var(--shop-primary)]">{labels.sale(percent)}</span>}
        </div>
      </CardLink>
      {own.button !== 'hide' && button(true, 'before')}
    </div>
  );

  if (overlay) {
    const inside = (
      <>
        <div className="absolute inset-0 -z-10">{picture('size-full object-cover transition group-hover:scale-[1.03]')}</div>
        <div className="absolute inset-0 -z-10 bg-gradient-to-t from-black/75 via-black/20 to-transparent" />
        {badges}
        <div style={wordsStyle} className={`flex flex-col gap-0.5 p-3 text-white${aligned ? ` ${aligned}` : ''}`}>
          {words({ name: name(own.nameSize === undefined ? 'line-clamp-2 text-sm font-semibold @2xl:text-base' : 'line-clamp-1 @2xl:line-clamp-2 text-sm font-semibold @2xl:text-base'), price: price('text-white') })}
        </div>
      </>
    );
    // The button lies beside the link, never inside it. It is at the top: the name and the price are at the bottom.
    if (withButton && (quick || pick)) return (
      <div data-product-card style={boxStyle} className={`group relative flex ${aspect} rounded-[var(--shop-radius)]`}>
        <CardLink tracked={tracked} href={href} style={own.corners === undefined ? undefined : { borderRadius: 'inherit' }} className="relative isolate flex w-full min-w-0 flex-col justify-end overflow-hidden rounded-[var(--shop-radius)] bg-black/5">{inside}</CardLink>
        <div className={`absolute ${corner.endsWith('right') ? 'left-2' : 'right-2'} top-2`}>{button(true, corner.endsWith('right') ? 'left' : 'right')}</div>
      </div>
    );
    return (
      <CardLink tracked={tracked} href={href} data-product-card style={boxStyle} className={`group relative isolate flex ${aspect} flex-col justify-end overflow-hidden rounded-[var(--shop-radius)] bg-black/5`}>{inside}</CardLink>
    );
  }

  const framed = (photo: ReactNode) => (own.photoPad ? <div style={{ padding: `${own.photoPad}px ${own.photoPad}px 0` }}>{photo}</div> : photo);
  return (
    <div data-product-card style={boxStyle} className={`group flex flex-col overflow-hidden ${bordered
      ? 'rounded-[var(--shop-radius)] bg-[var(--shop-surface)] ring-1 ring-black/10 transition hover:shadow-md' : boxed ? 'rounded-[var(--shop-radius)]' : ''}`}>
      <CardLink tracked={tracked} href={href} className="flex flex-1 flex-col">
        {framed(
          <div style={photoStyle} className={`relative w-full overflow-hidden ${quiet} ${aspect} ${boxed && !own.photoPad ? '' : 'rounded-[var(--shop-radius)]'}`}>
            {picture('size-full object-cover transition group-hover:scale-[1.03]')}
            {badges}
          </div>)}
        <div style={wordsStyle} className={`flex flex-1 flex-col gap-1 ${boxed ? 'p-3' : 'px-0.5 pt-2'}${aligned ? ` ${aligned}` : ''}`}>
          {words({
            name: name('line-clamp-2 text-sm font-medium @2xl:text-base'),
            // The last line of the cards in a row stands at the same height.
            price: parts.at(-1) === 'price' ? <div className="mt-auto">{price('text-[var(--shop-primary)]')}</div> : price('text-[var(--shop-primary)]'),
          })}
        </div>
      </CardLink>
      {(withButton || (bordered && own.button !== 'hide')) && (quick || pick) && <div style={styled({ padding: own.pad === undefined || !boxed ? undefined : `0 ${own.pad}px ${own.pad}px` })} className={`${boxed ? 'px-3 pb-3' : 'px-1 pb-1 pt-2'}${onPhones}`}>{button(false)}</div>}
    </div>
  );
}

/**
 * The product grid. Phones show two cards a row; a `row` card template (data-card on the shop frame) shows
 * one row a line on phones, two on tablets and three on wide screens.
 * `look`: the shop's own room between the cards. `phone`: one card a row on phones. `beside`: a column of filters stands next to the grid, so each step comes later.
 */
export function ProductGrid({ children, columns, look, phone, beside = false }: { children: React.ReactNode; columns: 2 | 3 | 4 | 5; look?: CardLook; phone?: 1; beside?: boolean }) {
  const wide = beside
    ? { 2: '', 3: '@4xl:grid-cols-3', 4: '@4xl:grid-cols-3 @5xl:grid-cols-4', 5: '@4xl:grid-cols-3 @5xl:grid-cols-4 @6xl:grid-cols-5' }[columns]
    : { 2: '', 3: '@3xl:grid-cols-3', 4: '@3xl:grid-cols-3 @5xl:grid-cols-4', 5: '@3xl:grid-cols-4 @5xl:grid-cols-5' }[columns];
  const rows = beside
    ? '@2xl:[[data-card=row]_&]:grid-cols-2 @3xl:[[data-card=row]_&]:grid-cols-1 @4xl:[[data-card=row]_&]:grid-cols-2 @6xl:[[data-card=row]_&]:grid-cols-3'
    : '@2xl:[[data-card=row]_&]:grid-cols-2 @3xl:[[data-card=row]_&]:grid-cols-2 @5xl:[[data-card=row]_&]:grid-cols-3';
  const { across, down } = look?.card ?? {};
  return (
    <div style={styled({ columnGap: across === undefined ? undefined : `min(${across}px, 5cqw)`, rowGap: down === undefined ? undefined : `min(${down}px, 10cqw)` })} className={`grid ${phone ? 'grid-cols-1 @lg:grid-cols-2' : 'grid-cols-2'} gap-3 @2xl:gap-4 ${wide}
      [[data-card=row]_&]:grid-cols-1 ${rows}`}>
      {children}
    </div>
  );
}
