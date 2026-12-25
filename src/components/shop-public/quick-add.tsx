'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Plus } from 'lucide-react';
import { addToCart } from './cart-store';

/** Beside a round button, over its card: never wider than the smallest card, and inside a row of cards that cuts off what stands out of it. */
const NOTES = { left: 'left-0 top-full mt-1', right: 'right-0 top-full mt-1', before: 'right-full top-1/2 mr-2 -translate-y-1/2' } as const;

/**
 * A product card's quick add: one tap puts one of the product's only variant
 * in the browser cart (names and prices still come from the server at the
 * cart). Shown only for an in-stock product without options to choose.
 */
export function QuickAdd({ handle, variantId, available, ...look }: {
  handle: string; variantId: string;
  /** Stock left for the variant (null = not tracked): the cart never holds more, as on the product page. */
  available: number | null;
} & Look) {
  const [result, setResult] = useState<Result>(null);
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(null), result === 'full' ? 4000 : 1500);
    return () => window.clearTimeout(timer);
  }, [result]);
  return <QuickAddButton {...look} result={result} onAdd={() => setResult(addToCart(handle, variantId, 1, available) ? 'added' : 'full')} />;
}

type Result = 'added' | 'full' | null;
interface Look {
  label: string; addedLabel: string; round?: boolean;
  /** Where a round button says that the cart is full: under it from its left or right edge, or before it. */
  note?: keyof typeof NOTES;
}

/** The button and what pressing it did. It stays the same button all the while, so it keeps the focus. */
export function QuickAddButton({ label, addedLabel, round = false, note = 'right', result, onAdd }: Look & { result: Result; onAdd: () => void }) {
  const t = useTranslations('ShopPublic.buy');
  const added = result === 'added';
  const Icon = added ? Check : Plus;
  return (<>
    <button type="button" onClick={(e) => {
        // The builder's preview shows the button; it never fills a cart.
        if (e.currentTarget.closest('[data-preview]')) return;
        onAdd();
      }}
      aria-label={added ? addedLabel : label}
      className={`${result === 'full' && round ? 'relative ' : ''}${round
        ? 'grid size-11 shrink-0 place-items-center rounded-full bg-[var(--shop-primary)] text-[var(--shop-on-primary)]'
        : 'flex h-11 w-full items-center justify-center gap-1 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-3 text-sm font-semibold text-[var(--shop-on-primary)]'}`}>
      <Icon className="size-4" aria-hidden />
      {!round && <span aria-hidden>{added ? addedLabel : label}</span>}
      <span className="sr-only" aria-live="polite">{added ? addedLabel : result === 'full' ? t('allInCart') : ''}</span>
      {/* The cart already holds all there is. A card with a round button has room for a few words only. */}
      {result === 'full' && round && <span aria-hidden className={`absolute z-10 w-28 rounded-lg bg-[var(--shop-text)] p-1.5 text-left text-xs font-normal normal-case text-[var(--shop-bg)] ${NOTES[note]}`}>{t('noMoreAdded')}</span>}
    </button>
    {result === 'full' && !round && <p aria-hidden className="mt-2 text-left text-xs">{t('allInCart')}</p>}
  </>);
}
