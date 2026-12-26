/** What an address of the shop with nothing behind it shows: where the buyer can go instead. Drawn by the shop's not-found page and the builder's canvas. */
import Link from './shop-nav';
import type { ScreenWords } from './screen-words';
import { ShopLink, type ShopT } from './shop-link';
import css from './shop.module.css';

/** `base`: the shop's address; null where it is not known, then there is nowhere to send the buyer. `own`: the owner's words, picture and button. */
export function ShopMissingView({ base, t, own = null }: { base: string | null; t: ShopT; own?: ScreenWords | null }) {
  const button = 'inline-flex min-h-11 items-center rounded-[var(--shop-button-radius)] px-5 text-sm';
  return (
    <div className={`mx-auto flex w-full max-w-xl flex-col items-center gap-3 py-12 text-center${own ? ' [overflow-wrap:anywhere]' : ''}`}>
      {/* eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL */}
      {own?.image && <img src={own.image} alt="" className="mb-2 max-h-72 w-full rounded-[var(--shop-radius)] object-contain" />}
      <h1 className={`text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{own?.heading ?? t('missing.title')}</h1>
      <p className="opacity-80">{own?.text ?? t('missing.text')}</p>
      {/* A button of the owner's own takes the place of the two usual ones. */}
      {base && (own?.button ? (
        <ShopLink link={own.button.link} base={base} className={`mt-3 ${button} bg-[var(--shop-primary)] font-semibold text-[var(--shop-on-primary)]`}>{own.button.label}</ShopLink>
      ) : (
        <div className="mt-3 flex flex-wrap justify-center gap-2">
          <Link href={base} className={`${button} bg-[var(--shop-primary)] font-semibold text-[var(--shop-on-primary)]`}>{t('home')}</Link>
          <Link href={`${base}/all`} className={`${button} border border-black/15 font-medium`}>{t('allProducts')}</Link>
        </div>
      ))}
    </div>
  );
}
