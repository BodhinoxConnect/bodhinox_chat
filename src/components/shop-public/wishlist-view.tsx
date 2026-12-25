'use client';

/**
 * The saved products of the wish list page. The browser holds variant ids (wishlist-store.ts), and `kept` are those saved
 * with the account of a signed-in buyer; names, prices and pictures
 * come from the cart's pricing route, one of each. The list is one for every shop of this address, so what this shop does not
 * sell is left alone, never removed: only the button takes something out.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Trash2 } from 'lucide-react';
import Link from '@/components/shop-public/shop-nav';
import type { CartPreview } from '@/lib/commerce/public-shop';
import { accountApiPath } from '@/lib/commerce/shop-customer-cookie';
import { imageSrcSet } from '@/lib/commerce/shop-images';
import { useDesignExtras } from './design-context';
import { priceText } from './price-text';
import { shopErrorKey, shopPostJson } from './shop-post';
import { subscribeWishlist, toggleWishlist, WISHLIST_LIMIT, wishlistSnapshot } from './wishlist-store';

export function WishlistView({ handle, kept = [] }: { handle: string; kept?: string[] }) {
  const t = useTranslations('ShopPublic');
  const locale = useLocale();
  const { prices = {} } = useDesignExtras();
  // null until the browser's list is read (the server has none).
  const own = useSyncExternalStore<string | null>(subscribeWishlist, wishlistSnapshot, () => null);
  const [account, setAccount] = useState(kept);
  // Priced in one request, which takes as many as one list holds.
  const ids = useMemo(() => (own === null ? null : [...new Set([...own.split(',').filter(Boolean), ...account])].slice(0, WISHLIST_LIMIT).join(',')), [own, account]);
  const [loaded, setLoaded] = useState<CartPreview | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!ids) return;
    // Asked again only for something the last answer did not cover: removing needs no request.
    const answered = new Set([...(loaded?.lines.map((line) => line.variantId) ?? []), ...(loaded?.removed ?? [])]);
    if (ids.split(',').every((id) => answered.has(id))) return;
    let live = true;
    void shopPostJson<CartPreview>(`/api/public/store/${handle}/cart`, { lines: ids.split(',').map((variantId) => ({ variantId, qty: 1 })) })
      .then((result) => {
        if (!live) return;
        setFailed(result.ok ? null : result.code);
        if (result.ok) setLoaded(result.data);
      });
    return () => { live = false; };
  }, [handle, ids, attempt, loaded]);

  // What was taken out leaves at once, before the server answers again.
  const saved = new Set(ids?.split(','));
  const lines = loaded?.lines.filter((line) => saved.has(line.variantId)) ?? [];
  const [notRemoved, setNotRemoved] = useState<string | null>(null);
  const remove = async (id: string) => {
    if (own?.split(',').includes(id)) toggleWishlist(id);
    if (!account.includes(id)) return;
    setNotRemoved(null);
    setAccount((now) => now.filter((v) => v !== id));
    const result = await shopPostJson(`${accountApiPath(handle)}/saved`, { action: 'remove', variantId: id });
    // Still kept with the account, so it is shown again.
    if (!result.ok) { setAccount((now) => [...now, id]); setNotRemoved(result.code); }
  };

  if (failed && ids) {
    return (
      <div role="alert" className="flex flex-col items-start gap-2">
        <p>{t(shopErrorKey(failed))}</p>
        <button type="button" onClick={() => { setFailed(null); setAttempt((n) => n + 1); }}
          className="min-h-11 rounded-[var(--shop-button-radius)] border border-black/15 px-4 text-sm font-medium">{t('wishlist.retry')}</button>
      </div>
    );
  }
  if (ids === null || (ids && !loaded)) return <p role="status" className="opacity-70">{t('loading')}</p>;
  if (!ids || !lines.length) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p className="opacity-70">{t('wishlist.empty')}</p>
        <Link href={`/s/${handle}/all`} className="inline-flex min-h-11 items-center text-sm underline underline-offset-4">{t('keepShopping')}</Link>
      </div>
    );
  }
  return (
    <>
    {notRemoved && <p role="alert" className="text-sm">{t(shopErrorKey(notRemoved))}</p>}
    <ul className="flex flex-col gap-3">
      {lines.map((line) => (
        <li key={line.variantId} className="flex items-center gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-3 ring-1 ring-black/5">
          {line.image
            // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
            ? <img src={imageSrcSet(line.image) ? `${line.image}?w=320` : line.image} alt="" loading="lazy" className="size-16 shrink-0 rounded-[var(--shop-radius)] object-cover" />
            : <div className="grid size-16 shrink-0 place-items-center rounded-[var(--shop-radius)] bg-black/5 opacity-40" aria-hidden>{line.name.slice(0, 1)}</div>}
          <div className="flex min-w-0 flex-1 flex-col gap-1 [overflow-wrap:anywhere]">
            <Link href={`/s/${handle}/p/${line.productId}`} className="font-medium hover:underline">{line.name}</Link>
            {Object.keys(line.options).length > 0 && <p className="text-xs opacity-70">{Object.values(line.options).join(' · ')}</p>}
            <p className="text-sm">{priceText(line.unitPriceMinor, loaded?.currency ?? null, locale, prices.code)}</p>
            {line.available !== null && line.available <= 0 && <p className="text-xs text-red-700">{t('soldOut')}</p>}
          </div>
          <button type="button" aria-label={`${t('remove')}: ${line.name}`} onClick={() => void remove(line.variantId)}
            className="grid size-11 shrink-0 place-items-center rounded-full hover:bg-black/5"><Trash2 className="size-4" aria-hidden /></button>
        </li>
      ))}
    </ul>
    </>
  );
}
