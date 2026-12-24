/**
 * A page of the shop's own without the usual header and footer, or with only the logo (ShopCustomPage.frame). The frame around every page
 * is drawn by the shop's layout, which does not know the page, so this page takes it away itself: not displayed, it is out of the keyboard's
 * and screen readers' way too. What buyers still need stays here: the policies in one line, and the cart once there is something in it.
 */
import type { ReactNode } from 'react';
import Link from './shop-nav';
import { POLICY_SLUGS, type ShopCustomPage } from '@/lib/commerce/shop-sections';
import { CartButton } from './cart-button';
import { ShopLink, type ShopT } from './shop-link';
import css from './shop.module.css';

/**
 * Everything above the page but the skip link, the footer, and the phone's tab bar with the room kept for it. The round buttons come down
 * to where that bar was; `:where` keeps this as weak as the rule it answers (shop.module.css), so a product's buy bar still lifts them.
 */
const bare = (within: string): string => [
  ':not(#shop-main, #shop-main ~ *, [href="#shop-main"])', '[data-part="footer"]', '#shop-main ~ [aria-hidden]:empty',
].map((part) => `${within}[data-template] > ${part}`).concat(`${within}[data-template] [data-module="tab_bar"]`).join(',') + `{display:none}:where(${within}[data-template]) > [data-tabs][data-tabs]{--lift:1rem}`;

export function LandingPage({ frame, shop, t, preview = false, children }: {
  frame: NonNullable<ShopCustomPage['frame']>; shop: { handle: string; name: string; logoUrl: string | null }; t: ShopT;
  /** In the builder, where other shops can be on the screen too. */
  preview?: boolean; children: ReactNode;
}) {
  const base = `/s/${shop.handle}`;
  return (
    <div className={`[--shop-tail:0px] ${frame === 'logo' ? '[--shop-lead:0px]' : '[--shop-lead:-1rem] @2xl:[--shop-lead:-1.5rem]'}`}>
      <style>{bare(preview ? '[data-canvas] ' : '')}</style>
      {!preview && (
        <div className="sticky top-3 z-20 flex h-0 justify-end">
          <div className="size-11 rounded-full bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-lg [&:not(:has(span))]:hidden"><CartButton handle={shop.handle} label={t('cart')} /></div>
        </div>
      )}
      {frame === 'logo' && (
        <div className="flex justify-center pb-4">
          <Link href={base} className="flex min-h-11 min-w-0 items-center" aria-label={t('home')}>
            {shop.logoUrl
              // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
              ? <img src={shop.logoUrl} alt={shop.name} className="h-9 w-auto max-w-[160px] object-contain" />
              : <span className={`truncate text-xl font-semibold ${css.heading}`}>{shop.name}</span>}
          </Link>
        </div>
      )}
      {children}
      <ul className="mt-6 flex flex-wrap justify-center gap-x-4 text-xs">
        {POLICY_SLUGS.map((slug) => (
          <li key={slug}><ShopLink link={`/pages/${slug}`} base={base} className="inline-flex min-h-11 items-center opacity-80 hover:underline">{t(`pages.${slug}`)}</ShopLink></li>
        ))}
      </ul>
    </div>
  );
}
