'use client';

/**
 * Buying right on a section: the options and quantity of a featured product, and the rows of a quick order. Both put variant ids and
 * quantities in the browser's cart (cart-store.ts); names and prices are read again by the server at the cart. The builder's preview can be
 * tried out, but never fills a cart.
 */
import { useId, useState } from 'react';
import Link from './shop-nav';
import { useLocale, useTranslations } from 'next-intl';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import { addToCart, cartRoom } from './cart-store';
import { priceText } from './price-text';
import { clampQty, qtyCap, variantFor } from './product-options';
import { AddedLine, DeliveryNotes, OptionPickers, optionNamesOf, PriceLine, QuantityPicker, type AddResult } from './product-parts';

const inPreview = (node: Element): boolean => !!node.closest('[data-preview]');
const BUTTON = 'h-12 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-6 font-semibold text-[var(--shop-on-primary)] disabled:opacity-50';

export function FeaturedBuy({ handle, product, currency, code }: { handle: string; product: PublicProduct; currency: string | null; /** The currency code beside prices. */ code?: boolean }) {
  const t = useTranslations('ShopPublic');
  const locale = useLocale();
  const names = optionNamesOf(product.variants);
  const first = product.variants.find((v) => v.inStock) ?? product.variants[0];
  const [picked, setPicked] = useState<Record<string, string>>(first?.options ?? {});
  const [wanted, setWanted] = useState(1);
  const [added, setAdded] = useState<AddResult>(null);
  const variant = variantFor(product.variants, names, picked);
  const qty = clampQty(wanted, variant?.available);
  return (
    <div className="flex w-full flex-col items-start gap-3">
      <OptionPickers product={product} names={names} picked={picked} onPick={(next) => { setPicked(next); setAdded(null); }} />
      {variant && product.variants.length > 1 && <PriceLine variant={variant} money={(minor) => priceText(minor, currency, locale, code)} />}
      <DeliveryNotes variant={variant} digital={product.digital} />
      <div className="flex w-full flex-wrap items-center gap-3">
        {variant?.inStock && <QuantityPicker qty={qty} cap={qtyCap(variant.available)} onQty={setWanted} />}
        <button type="button" disabled={!variant?.inStock} className={`grow basis-40 ${BUTTON}`}
          onClick={(e) => { if (variant && !inPreview(e.currentTarget)) setAdded(addToCart(handle, variant.id, qty, variant.available) ? 'added' : 'full'); }}>
          {variant && !variant.inStock ? t('soldOut') : t('addToCart')}
        </button>
      </div>
      <AddedLine handle={handle} result={added} />
    </div>
  );
}

export interface OrderRow {
  id: string;
  name: string;
  image: string | null;
  variants: { id: string; /** Its options in words; empty for a product without any. */ label: string; price: string; inStock: boolean; available: number | null }[];
}

export function QuickOrder({ handle, rows }: { handle: string; rows: OrderRow[] }) {
  const t = useTranslations('ShopPublic');
  const uid = useId();
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [qtys, setQtys] = useState<Record<string, number>>({});
  const [result, setResult] = useState<{ added: number; short: boolean } | null>(null);
  const variantOf = (row: OrderRow) => row.variants.find((v) => v.id === chosen[row.id]) ?? row.variants.find((v) => v.inStock) ?? row.variants[0];

  const add = () => {
    let added = 0, short = false;
    for (const row of rows) {
      const variant = variantOf(row), wanted = qtys[row.id] ?? 0;
      if (!variant?.inStock || wanted < 1) continue;
      const more = Math.min(wanted, cartRoom(handle, variant.id, variant.available));
      if (more > 0 && addToCart(handle, variant.id, more, variant.available)) added += more;
      if (more < wanted) short = true;
    }
    setResult({ added, short });
    if (added) setQtys({});
  };

  return (
    <div className="flex flex-col gap-3">
      <ul className="divide-y divide-black/10 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] text-[var(--shop-text)] ring-1 ring-black/5">
        {rows.map((row) => {
          const variant = variantOf(row), cap = qtyCap(variant?.available);
          return (
            <li key={row.id} className="flex flex-wrap items-end gap-3 p-3">
              <div className="flex min-w-0 grow basis-52 items-center gap-3 self-center">
                {row.image && (
                  // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
                  <img src={imageSrcSet(row.image) ? `${row.image}?w=320` : row.image} alt="" loading="lazy" className="size-14 shrink-0 rounded-[min(var(--shop-radius),10px)] object-cover" />
                )}
                <div className="min-w-0">
                  <p className="font-medium [overflow-wrap:anywhere]">{row.name}</p>
                  <p className="text-sm">{variant?.price}{variant && !variant.inStock && <span className="ms-2 opacity-70">{t('soldOut')}</span>}</p>
                </div>
              </div>
              {row.variants.length > 1 && (
                <label className="flex min-w-0 grow basis-40 flex-col gap-1 text-xs font-medium @3xl:max-w-64">
                  {t('quickOrder.option')}<span className="sr-only">: {row.name}</span>
                  <select value={variant?.id ?? ''} onChange={(e) => { setChosen({ ...chosen, [row.id]: e.target.value }); setResult(null); }}
                    className="h-11 w-full rounded-[var(--shop-radius)] border border-black/15 bg-[var(--shop-surface)] px-3 text-base font-normal [&_option]:bg-white [&_option]:text-black">
                    {row.variants.map((v) => <option key={v.id} value={v.id}>{v.inStock ? v.label : t('buy.soldOutOption', { value: v.label })}</option>)}
                  </select>
                </label>
              )}
              <label htmlFor={`${uid}-${row.id}`} className="ms-auto flex w-24 flex-col gap-1 text-xs font-medium">
                {t('quickOrder.quantity')}<span className="sr-only">: {row.name}</span>
                <input id={`${uid}-${row.id}`} type="number" inputMode="numeric" min={0} max={cap} disabled={!variant?.inStock} value={qtys[row.id] || ''} placeholder="0"
                  onChange={(e) => { setQtys({ ...qtys, [row.id]: Math.max(0, Math.min(cap, Math.floor(Number(e.target.value) || 0))) }); setResult(null); }}
                  className="h-11 w-full rounded-[var(--shop-radius)] border border-black/15 bg-[var(--shop-surface)] px-3 text-base font-normal tabular-nums disabled:opacity-40" />
              </label>
            </li>
          );
        })}
      </ul>
      <button type="button" className={`self-stretch @2xl:self-end ${BUTTON}`} onClick={(e) => { if (!inPreview(e.currentTarget)) add(); }}>{t('addToCart')}</button>
      <div role="status" className="text-sm">
        {result && result.added > 0 && <p>{t('quickOrder.added', { count: result.added })} <Link href={`/s/${handle}/cart`} className="font-semibold underline">{t('viewCart')}</Link></p>}
        {result && result.short && <p>{result.added ? t('quickOrder.fewer') : t('buy.allInCart')}</p>}
        {result && !result.added && !result.short && <p>{t('quickOrder.choose')}</p>}
      </div>
    </div>
  );
}
