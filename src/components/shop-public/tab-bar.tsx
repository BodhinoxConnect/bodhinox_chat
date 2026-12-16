'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Home, Search, ShoppingBag, Store, User } from 'lucide-react';
import { CART_EVENT, cartCount, openSideCart, readCart } from './cart-store';
import css from './shop.module.css';

/** The phone's bottom bar: home, shop, search, cart (with its count) and account. The product page's buy bar takes its place while it shows. */
export function TabBar({ handle, preview = false }: { handle: string; preview?: boolean }) {
  const t = useTranslations('ShopPublic');
  const pathname = usePathname();
  const [count, setCount] = useState(0);
  useEffect(() => {
    const update = () => setCount(cartCount(readCart(handle)));
    update();
    window.addEventListener(CART_EVENT, update);
    window.addEventListener('storage', update);
    return () => { window.removeEventListener(CART_EVENT, update); window.removeEventListener('storage', update); };
  }, [handle]);
  const base = `/s/${handle}`;
  const path = preview ? '/' : pathname.slice(base.length) || '/';
  const tabs = [
    { href: base, icon: Home, label: t('home'), on: path === '/' },
    { href: `${base}/all`, icon: Store, label: t('tabs.shop'), on: /^\/(all|c|p|collections)(\/|$)/.test(path) },
    { href: `${base}/search`, icon: Search, label: t('search.title'), on: path.startsWith('/search') },
    { href: `${base}/cart`, icon: ShoppingBag, label: t('cart'), on: path.startsWith('/cart') || path.startsWith('/checkout'), count, press: openSideCart(handle) },
    { href: `${base}/account`, icon: User, label: t('tabs.account'), on: path.startsWith('/account') },
  ];
  return (
    <nav aria-label={t('tabs.label')} data-module="tab_bar"
      className={`${css.tabs} absolute inset-x-0 bottom-0 border-t border-black/10 bg-[var(--shop-surface)] pb-[env(safe-area-inset-bottom)] text-[var(--shop-text)] shadow-[0_-2px_12px_rgba(0,0,0,0.06)] @3xl:hidden`}>
      <ul className="grid grid-cols-5">
        {tabs.map(({ href, icon: Icon, label, on, count: n = 0, press }) => (
          <li key={href} className="min-w-0">
            <Link href={href} onClick={press} aria-current={on ? 'page' : undefined} aria-label={n ? `${label} (${n})` : undefined}
              className={`flex h-14 flex-col items-center justify-center gap-0.5 text-xs ${on ? 'font-semibold text-[var(--shop-primary)]' : 'opacity-80'}`}>
              <span className="relative"><Icon className="size-5" aria-hidden />
                {n > 0 && <span className="absolute -right-3 -top-2 min-w-5 rounded-full bg-[var(--shop-primary)] px-1 text-center text-xs font-semibold leading-5 text-[var(--shop-on-primary)]">{n > 99 ? '99+' : n}</span>}
              </span>
              <span className="max-w-full truncate px-1">{label}</span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
