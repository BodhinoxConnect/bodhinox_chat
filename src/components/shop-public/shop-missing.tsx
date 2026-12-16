/** What an address of the shop with nothing behind it shows: where the buyer can go instead. Drawn by the shop's not-found page and the builder's canvas. */
import Link from 'next/link';
import type { ShopT } from './shop-link';
import css from './shop.module.css';

/** `base`: the shop's address; null where it is not known, then there is nowhere to send the buyer. */
export function ShopMissingView({ base, t }: { base: string | null; t: ShopT }) {
  const button = 'inline-flex min-h-11 items-center rounded-[var(--shop-button-radius)] px-5 text-sm';
  return (
    <div className="mx-auto flex w-full max-w-xl flex-col items-center gap-3 py-12 text-center">
      <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{t('missing.title')}</h1>
      <p className="opacity-80">{t('missing.text')}</p>
      {base && (
        <div className="mt-3 flex flex-wrap justify-center gap-2">
          <Link href={base} className={`${button} bg-[var(--shop-primary)] font-semibold text-[var(--shop-on-primary)]`}>{t('home')}</Link>
          <Link href={`${base}/all`} className={`${button} border border-black/15 font-medium`}>{t('allProducts')}</Link>
        </div>
      )}
    </div>
  );
}
