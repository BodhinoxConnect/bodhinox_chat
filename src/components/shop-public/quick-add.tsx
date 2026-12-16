'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Plus } from 'lucide-react';
import { addToCart } from './cart-store';

/**
 * A product card's quick add: one tap puts one of the product's only variant
 * in the browser cart (names and prices still come from the server at the
 * cart). Shown only for an in-stock product without options to choose.
 */
export function QuickAdd({ handle, variantId, available, label, addedLabel, round = false }: {
  handle: string; variantId: string;
  /** Stock left for the variant (null = not tracked): the cart never holds more, as on the product page. */
  available: number | null;
  label: string; addedLabel: string; round?: boolean;
}) {
  const t = useTranslations('ShopPublic.buy');
  const [result, setResult] = useState<'added' | 'full' | null>(null);
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(null), result === 'full' ? 4000 : 1500);
    return () => window.clearTimeout(timer);
  }, [result]);
  const added = result === 'added';
  const Icon = added ? Check : Plus;
  return (
    <button type="button" onClick={(e) => {
        // The builder's preview shows the button; it never fills a cart.
        if (e.currentTarget.closest('[data-preview]')) return;
        setResult(addToCart(handle, variantId, 1, available) ? 'added' : 'full');
      }}
      aria-label={added ? addedLabel : label}
      className={`${result === 'full' ? 'relative ' : ''}${round
        ? 'grid size-11 shrink-0 place-items-center rounded-full bg-[var(--shop-primary)] text-[var(--shop-on-primary)]'
        : 'flex h-11 w-full items-center justify-center gap-1 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-3 text-sm font-semibold text-[var(--shop-on-primary)]'}`}>
      <Icon className="size-4" aria-hidden />
      {!round && <span aria-hidden>{added ? addedLabel : label}</span>}
      <span className="sr-only" aria-live="polite">{added ? addedLabel : result === 'full' ? t('allInCart') : ''}</span>
      {/* The cart already holds all there is: said above the button. */}
      {result === 'full' && <span aria-hidden className="absolute bottom-full right-0 z-10 mb-1 w-40 rounded-lg bg-[var(--shop-text)] p-2 text-left text-xs font-normal normal-case text-[var(--shop-bg)]">{t('allInCart')}</span>}
    </button>
  );
}
