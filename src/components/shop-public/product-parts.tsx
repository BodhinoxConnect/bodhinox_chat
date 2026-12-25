'use client';

/** What a buyer chooses a product with, drawn the same on its page (product-buy.tsx) and in the window of its card (quick-view.tsx). */
import { useId, useState } from 'react';
import Link from './shop-nav';
import { useLocale, useTranslations } from 'next-intl';
import { Check, Minus, Plus } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { formatShipDate } from '@/lib/commerce/selling-rules';
import { isColorOption, swatchOf } from '@/lib/commerce/shop-colors';
import type { ShopModule } from '@/lib/commerce/shop-sections';
import { ColorCircle, type ColorFace } from './color-circle';
import { useDesignExtras } from './design-context';
import { percentOff } from './price-text';
import { PriceWord } from './price-word';
import { LINE_MAX, movedPicks, pickValue, valueState, type ValueState } from './product-options';
import { str } from './section-kit';

type Variant = PublicProduct['variants'][number];

export const optionNamesOf = (variants: readonly Variant[]): string[] => [...new Set(variants.flatMap((v) => Object.keys(v.options)))];

/** One picker per option. `onPick` is given the picks that always name a real variant. `circles`: the module that draws colors as circles; left out, every value is a word. */
export function OptionPickers({ product, names, picked, onPick, circles }: {
  product: Pick<PublicProduct, 'variants' | 'images'>; names: readonly string[]; picked: Record<string, string>; onPick: (next: Record<string, string>) => void; circles?: ShopModule;
}) {
  const t = useTranslations('ShopPublic');
  const asList = useDesignExtras().optionLook === 'list';
  // A value that does not go with the other picks changes them: which ones, and to what, is said under the options.
  const [moved, setMoved] = useState<ReturnType<typeof movedPicks>>([]);
  const choose = (name: string, value: string) => {
    const next = pickValue(product.variants, names, picked, name, value);
    setMoved(movedPicks(names, picked, next, name));
    onPick(next);
  };
  const circleLook = circles && str(circles.settings, 'circleLook');
  const valuesOf = (name: string) => [...new Set(product.variants.map((v) => v.options[name]).filter(Boolean))];
  /** What a value is drawn as instead of its word: the photo of a variant that has it, or its color. Null keeps the word. */
  const faceOf = (name: string, value: string): ColorFace | null => {
    if (!circles?.on || !isColorOption(name, str(circles.settings, 'option'))) return null;
    const photo = circleLook === 'photo'
      && product.variants.filter((v) => v.options[name] === value && v.imageIndex !== null).map((v) => product.images[v.imageIndex!]).find(Boolean);
    return photo ? { photo } : swatchOf(value, circles.items);
  };
  const pickers = names.map((name) => {
    const values = valuesOf(name).map((value) => ({ value, face: faceOf(name, value) }));
    if (asList && !values.some((v) => v.face)) return (
      <OptionList key={name} name={name} picked={picked[name]} values={values.map(({ value }) => ({ value, state: valueState(product.variants, names, picked, name, value) }))}
        onPick={(value) => choose(name, value)} />
    );
    return (
      <fieldset key={name} className="flex flex-col gap-2">
        {/* Circles do not show their names, so the one that is chosen is written here. */}
        <legend className="mb-2 text-sm font-medium">{picked[name] && values.some((v) => v.face) ? <>{name}<span className="font-normal">: {picked[name]}</span></> : name}</legend>
        <div className="flex flex-wrap gap-2">
          {values.map(({ value, face }) => {
            const on = picked[name] === value;
            // Sold out stays tappable (so "Notify me" can be reached) but reads as unavailable; a value that only goes with other picks changes them; one that cannot be bought at all cannot be picked.
            const state = valueState(product.variants, names, picked, name, value), buyable = state === 'in_stock' || state === 'moves';
            return (
              <button key={value} type="button" aria-pressed={on} disabled={state === 'none' && !on}
                aria-disabled={!buyable || undefined} aria-label={state === 'sold_out' ? t('buy.soldOutOption', { value }) : face ? value : undefined}
                title={face ? value : undefined}
                onClick={() => choose(name, value)}
                className={face
                  // A photo fills 44px by itself, so its button is larger by the ring around the chosen one.
                  ? `grid place-items-center disabled:cursor-not-allowed disabled:opacity-30 ${'photo' in face ? 'size-13 rounded-lg' : circleLook === 'square' ? 'size-11 rounded-lg' : 'size-11 rounded-full'}`
                  : `min-h-11 rounded-[var(--shop-radius)] border px-4 text-sm disabled:cursor-not-allowed disabled:opacity-30 ${on
                    ? 'border-[var(--shop-primary)] bg-[var(--shop-primary)] text-[var(--shop-on-primary)]'
                    : 'border-black/15 bg-[var(--shop-surface)] hover:border-black/40'} ${buyable ? '' : 'line-through opacity-50'}`}>
                {face ? <ColorCircle face={face} square={circleLook === 'square'} chosen={on} crossed={!buyable} /> : value}
              </button>
            );
          })}
        </div>
      </fieldset>
    );
  });
  return (
    <>
      {pickers}
      {moved.length > 0 && <p className="text-sm font-medium" role="status">{moved.map((m) => t('buy.optionMoved', m)).join(' ')}</p>}
    </>
  );
}

/** One option as a dropdown list. A value that is sold out can be picked, as with the buttons, and says so; one that cannot be bought at all cannot. */
function OptionList({ name, picked, values, onPick }: { name: string; picked: string | undefined; values: { value: string; state: ValueState }[]; onPick: (value: string) => void }) {
  const t = useTranslations('ShopPublic');
  const id = useId();
  return (
    <div data-option-list className="flex flex-col gap-2">
      <label htmlFor={id} className="text-sm font-medium">{name}</label>
      <select id={id} value={picked ?? ''} onChange={(e) => onPick(e.target.value)}
        className="h-11 w-full max-w-md rounded-[var(--shop-radius)] border border-black/15 bg-[var(--shop-surface)] px-3 text-base text-[var(--shop-text)] [&_option]:bg-white [&_option]:text-black">
        {!picked && <option value="" disabled>{t('buy.pickOne')}</option>}
        {values.map(({ value, state }) => (
          <option key={value} value={value} disabled={state === 'none' && value !== picked}>
            {state === 'sold_out' ? t('buy.soldOutOption', { value }) : state === 'none' ? t('buy.goneOption', { value }) : value}
          </option>
        ))}
      </select>
    </div>
  );
}

export function PriceLine({ variant, money, space = '' }: { variant: Variant; money: (minor: number) => string; space?: string }) {
  const t = useTranslations('ShopPublic');
  const { compareAtMinor: before, priceMinor: now } = variant;
  const prices = useDesignExtras().prices, percent = prices?.percent ? percentOff(now, before) : 0;
  const cheaper = before !== null && before > now, oldFirst = cheaper && prices?.oldFirst;
  const old = cheaper && <s className="opacity-60">{oldFirst && <PriceWord kind="old" />}{money(before)}</s>;
  return (
    <p className={`${space}flex flex-wrap items-baseline gap-x-3`}>
      {oldFirst && old}
      <span className="text-xl font-semibold text-[var(--shop-primary)]">{oldFirst && <PriceWord kind="now" />}{money(now)}</span>
      {!oldFirst && old}
      {percent > 0 && <span className="self-center rounded-full bg-[var(--shop-accent)] px-2 py-0.5 text-sm font-semibold text-[var(--shop-on-accent)]">{t('buy.percentOff', { percent })}</span>}
    </p>
  );
}

/** Whether what is chosen can be bought; `null` is a choice that names no variant. */
export function StockLine({ variant }: { variant: Variant | null }) {
  const t = useTranslations('ShopPublic');
  const { lowStock: low = 5, few } = useDesignExtras().prices ?? {};
  return (
    <p className="text-sm" role="status">
      {!variant ? t('pickOptions') : !variant.inStock ? t('soldOut')
        : variant.available !== null && variant.available <= low ? few ? t('fewLeft') : t('onlyLeft', { count: variant.available }) : t('inStock')}
    </p>
  );
}

/** When a pre-order ships, and that a download is not sent. */
export function DeliveryNotes({ variant, digital }: { variant: Variant | null; digital: boolean }) {
  const t = useTranslations('ShopPublic');
  const locale = useLocale();
  return (
    <>
      {variant?.shipsBy && variant.inStock && (
        <p className="text-sm font-medium" data-testid="ships-by">{t('shipsBy', { date: formatShipDate(variant.shipsBy, locale) })}</p>
      )}
      {digital && <p className="text-sm opacity-80">{t('digitalNote')}</p>}
    </>
  );
}

export function QuantityPicker({ qty, cap, onQty }: { qty: number; /** The most that can be bought. */ cap: number; onQty: (qty: number) => void }) {
  const t = useTranslations('ShopPublic');
  return (
    <div className="flex items-center rounded-[var(--shop-radius)] border border-black/15 bg-[var(--shop-surface)]">
      <button type="button" className="grid size-11 place-items-center disabled:opacity-30" aria-label={t('decrease')} disabled={qty <= 1}
        onClick={() => onQty(Math.max(1, qty - 1))}>
        <Minus className="size-4" aria-hidden />
      </button>
      <span className="w-8 text-center tabular-nums" aria-live="polite">{qty}</span>
      <button type="button" className="grid size-11 place-items-center disabled:opacity-30" aria-label={t('increase')} disabled={qty >= cap}
        onClick={() => onQty(Math.min(cap, qty + 1))}>
        <Plus className="size-4" aria-hidden />
      </button>
    </div>
  );
}

/** Under the quantity once it is all that can be bought. A shop that chose from when "Only N left" shows is not told a higher number here, and one that leaves out the number is told none. */
export function MostLine({ variant, qty, cap }: { variant: Variant | null; qty: number; cap: number }) {
  const t = useTranslations('ShopPublic');
  const { lowStock: low, few } = useDesignExtras().prices ?? {};
  if (!variant?.inStock || cap <= 0 || qty < cap || cap >= LINE_MAX) return null;
  return <p className="text-xs opacity-70">{few || (low !== undefined && cap > low) ? t('buy.noMore') : t('buy.maxReached', { count: cap })}</p>;
}

/** What pressing "Add to cart" did. */
export type AddResult = 'added' | 'full' | null;

/** `quiet`: a second copy on the same page, which a screen reader does not announce again. */
export function AddedLine({ handle, result, quiet = false }: { handle: string; result: AddResult; quiet?: boolean }) {
  const t = useTranslations('ShopPublic');
  const role = quiet ? undefined : 'status';
  if (!result) return null;
  if (result === 'full') return (
    <p className="text-sm" role={role}>{t('buy.allInCart')} <Link href={`/s/${handle}/cart`} className="font-semibold underline">{t('viewCart')}</Link></p>
  );
  return (
    <p className="flex items-center gap-2 text-sm" role={role}>
      <Check className="size-4" aria-hidden /> {t('added')}
      <Link href={`/s/${handle}/cart`} className="font-semibold underline">{t('viewCart')}</Link>
    </p>
  );
}
