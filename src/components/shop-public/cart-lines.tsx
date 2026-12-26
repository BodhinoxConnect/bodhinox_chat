'use client';

/**
 * What the cart page (shop-cart.tsx) and the side cart (side-cart.tsx) share: the lines with their server prices, and the
 * list that shows them. Prices are asked for while `live`, and again each time the cart changes; nothing is stored there.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from './shop-nav';
import { useLocale, useTranslations } from 'next-intl';
import { Minus, Plus, Trash2 } from 'lucide-react';
import type { CartPreview, CartPreviewLine } from '@/lib/commerce/public-shop';
import { formatShipDate } from '@/lib/commerce/selling-rules';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import { CART_EVENT, cleanCart, MAX_QTY, readCart, setLineQty, writeCart, type BrowserCartLine } from './cart-store';
import { shopPostJson } from './shop-post';

/** The cart page's estimate: sent with every request once applied. */
export interface EstimateFor { pincode: string | null; coupon: string | null }

export function useCartPreview(handle: string, { one = null, live = true, wait = 0, onFail }: {
  /** "Buy now": only this line, kept here. The browser cart is then neither read nor written. */
  one?: BrowserCartLine | null;
  live?: boolean;
  /** Milliseconds to gather quick changes into one request. */
  wait?: number;
  onFail?: (code: string) => void;
} = {}) {
  const [own] = useState(one);
  const [lines, setLines] = useState<BrowserCartLine[] | null>(own ? [own] : null);
  const [preview, setPreview] = useState<CartPreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);
  // Something was taken out since the cart was opened; `preview.removed` is empty again once the cart without it is priced.
  const [removed, setRemoved] = useState(false);
  // Only the answer to the last question counts: an earlier one can arrive after it.
  const turn = useRef(0);
  const estimate = useRef<EstimateFor>({ pincode: null, coupon: null });

  const refresh = useCallback(async (current: BrowserCartLine[], estimateFor?: EstimateFor) => {
    if (estimateFor) estimate.current = estimateFor;
    const mine = ++turn.current;
    if (!current.length) { setPreview(null); setFailed(null); setLoading(false); return; }
    setLoading(true);
    const { pincode, coupon } = estimate.current;
    const result = await shopPostJson<CartPreview>(`/api/public/store/${handle}/cart`, { lines: current, ...(pincode ? { pincode } : {}), ...(coupon ? { coupon } : {}) });
    if (mine !== turn.current) return;
    setLoading(false);
    setFailed(result.ok ? null : result.code);
    if (!result.ok) { onFail?.(result.code); return; }
    setPreview(result.data);
    // Drop what is no longer on sale, so the code and WhatsApp paths get a clean cart.
    if (result.data.removed.length && !own) {
      setRemoved(true);
      writeCart(handle, current.filter((l) => !result.data.removed.includes(l.variantId)));
    }
  }, [handle, own, onFail]);

  useEffect(() => {
    if (!live) return;
    let timer = 0;
    const load = () => { const current = own ? [own] : readCart(handle); setLines(current); void refresh(current); };
    const change = () => {
      if (!wait) { load(); return; }
      turn.current += 1;
      setLines(readCart(handle)); setLoading(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(load, wait);
    };
    load();
    if (!own) window.addEventListener(CART_EVENT, change);
    return () => {
      window.removeEventListener(CART_EVENT, change);
      window.clearTimeout(timer);
      turn.current += 1;
      setRemoved(false);
    };
  }, [live, wait, own, handle, refresh]);

  const setQty = (variantId: string, qty: number) => {
    if (!own) { setLineQty(handle, variantId, qty); return; }
    const next = cleanCart([{ variantId, qty: Math.min(MAX_QTY, qty) }]);
    setLines(next);
    void refresh(next);
  };
  return { lines, preview, loading, failed, removed, refresh, setQty };
}

/** The lines with name, options, price, quantity and remove. A null total is one the server has not answered yet. */
export function CartLines({ handle, lines, money, onQty, preview = false }: {
  handle: string;
  lines: Array<Omit<CartPreviewLine, 'lineTotalMinor'> & { lineTotalMinor: number | null }>;
  money: (minor: number) => string;
  onQty: (variantId: string, qty: number) => void;
  /** Sample lines in the builder: their links lead to no product. */
  preview?: boolean;
}) {
  const t = useTranslations('ShopPublic');
  const locale = useLocale();
  return (
    <ul className="flex flex-col gap-3">
      {lines.map((line) => (
        <li key={line.variantId} className="flex gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-3 ring-1 ring-black/5">
          {line.image
            // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
            ? <img src={imageSrcSet(line.image) ? `${line.image}?w=320` : line.image} alt="" loading="lazy" className="size-14 shrink-0 rounded-[var(--shop-radius)] object-cover" />
            : line.image === null && <div className="grid size-14 shrink-0 place-items-center rounded-[var(--shop-radius)] bg-black/5 opacity-40" aria-hidden>{line.name.slice(0, 1)}</div>}
          {/* On a narrow phone the total and the buttons go under the name. */}
          <div className="flex min-w-0 flex-1 flex-wrap justify-between gap-x-3 gap-y-2">
          <div className="flex min-w-32 flex-1 flex-col gap-1 [overflow-wrap:anywhere]">
            <Link href={`/s/${handle}/p/${line.productId}`} prefetch={preview ? false : undefined} className="font-medium hover:underline">{line.name}</Link>
            {Object.keys(line.options).length > 0 && <p className="text-xs opacity-70">{Object.values(line.options).join(' · ')}</p>}
            <p className="text-sm">{money(line.unitPriceMinor)}</p>
            {line.shipsBy && <p className="text-xs font-medium">{t('shipsBy', { date: formatShipDate(line.shipsBy, locale) })}</p>}
            {line.digital && <p className="text-xs opacity-70">{t('digitalNote')}</p>}
            {line.available !== null && line.available < line.qty && <p className="text-xs text-red-700">{t('onlyLeft', { count: Math.max(0, line.available) })}</p>}
          </div>
          <div className="ml-auto flex flex-col items-end justify-between gap-2">
            <p className="font-semibold">{line.lineTotalMinor === null ? '…' : money(line.lineTotalMinor)}</p>
            <div className="flex items-center gap-1">
              <button type="button" className="grid size-11 place-items-center rounded-full hover:bg-black/5" aria-label={t('decrease')}
                onClick={() => onQty(line.variantId, line.qty - 1)}><Minus className="size-4" aria-hidden /></button>
              <span className="w-6 text-center tabular-nums">{line.qty}</span>
              <button type="button" className="grid size-11 place-items-center rounded-full hover:bg-black/5 disabled:opacity-30" aria-label={t('increase')}
                disabled={line.available !== null && line.qty >= line.available}
                onClick={() => onQty(line.variantId, line.qty + 1)}><Plus className="size-4" aria-hidden /></button>
              <button type="button" className="grid size-11 place-items-center rounded-full hover:bg-black/5" aria-label={t('remove')}
                onClick={() => onQty(line.variantId, 0)}><Trash2 className="size-4" aria-hidden /></button>
            </div>
          </div>
          </div>
        </li>
      ))}
    </ul>
  );
}
