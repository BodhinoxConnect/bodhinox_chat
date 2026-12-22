'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Home, Link2, MessageCircle, Search, ShoppingBag, Store, User, type LucideIcon } from 'lucide-react';
import { shopHref, type FieldValues } from '@/lib/commerce/shop-sections';
import { CART_EVENT, cartCount, openSideCart, readCart } from './cart-store';
import css from './shop.module.css';

interface Tab { key: string; href: string; icon: LucideIcon; label: string; on: boolean; count?: number; press?: ReturnType<typeof openSideCart>; external?: boolean }

/**
 * The phone's bottom bar: home, shop, search, cart (with its count) and account, or the owner's own choice of up to five. The product
 * page's buy bar takes its place while it shows.
 */
export function TabBar({ handle, preview = false, items = [], whatsappPhone = null }: { handle: string; preview?: boolean; items?: FieldValues[]; whatsappPhone?: string | null }) {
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
  const known: Record<string, Tab> = {
    home: { key: 'home', href: base, icon: Home, label: t('home'), on: path === '/' },
    shop: { key: 'shop', href: `${base}/all`, icon: Store, label: t('tabs.shop'), on: /^\/(all|c|p|collections)(\/|$)/.test(path) },
    search: { key: 'search', href: `${base}/search`, icon: Search, label: t('search.title'), on: path.startsWith('/search') },
    cart: { key: 'cart', href: `${base}/cart`, icon: ShoppingBag, label: t('cart'), on: path.startsWith('/cart') || path.startsWith('/checkout'), count, press: openSideCart(handle) },
    account: { key: 'account', href: `${base}/account`, icon: User, label: t('tabs.account'), on: path.startsWith('/account') },
  };
  // A tab with nowhere to go (no WhatsApp number, no link) is left out.
  const chosen = items.slice(0, 5).flatMap((item, i): Tab[] => {
    const kind = typeof item.tab === 'string' ? item.tab : 'home';
    const own = typeof item.label === 'string' ? item.label : null;
    if (kind === 'whatsapp') {
      const digits = whatsappPhone?.replace(/\D/g, '');
      return digits ? [{ key: `${i}`, href: `https://wa.me/${digits}`, icon: MessageCircle, label: own ?? t('tabs.whatsapp'), on: false, external: true }] : [];
    }
    if (kind === 'link') {
      const target = shopHref(typeof item.link === 'string' ? item.link : null, base);
      return target ? [{ key: `${i}`, href: target.href, icon: Link2, label: own ?? t('tabs.link'), on: !target.external && !preview && pathname === target.href, external: target.external }] : [];
    }
    const tab = known[kind];
    return tab ? [{ ...tab, key: `${i}`, label: own ?? tab.label }] : [];
  });
  const tabs = chosen.length ? chosen : Object.values(known);
  return (
    <nav aria-label={t('tabs.label')} data-module="tab_bar"
      className={`${css.tabs} absolute inset-x-0 bottom-0 border-t border-black/10 bg-[var(--shop-surface)] pb-[env(safe-area-inset-bottom)] text-[var(--shop-text)] shadow-[0_-2px_12px_rgba(0,0,0,0.06)] @3xl:hidden`}>
      <ul className="grid auto-cols-fr grid-flow-col">
        {tabs.map(({ key, href, icon: Icon, label, on, count: n = 0, press, external }) => {
          const className = `flex h-14 flex-col items-center justify-center gap-0.5 text-xs ${on ? 'font-semibold text-[var(--shop-primary)]' : 'opacity-80'}`;
          const content = (
            <>
              <span className="relative"><Icon className="size-5" aria-hidden />
                {n > 0 && <span className="absolute -right-3 -top-2 min-w-5 rounded-full bg-[var(--shop-primary)] px-1 text-center text-xs font-semibold leading-5 text-[var(--shop-on-primary)]">{n > 99 ? '99+' : n}</span>}
              </span>
              <span className="max-w-full truncate px-1">{label}</span>
            </>
          );
          return (
            <li key={key} className="min-w-0">
              {external
                ? <a href={href} target="_blank" rel="noopener noreferrer nofollow" className={className}>{content}</a>
                : <Link href={href} onClick={press} aria-current={on ? 'page' : undefined} aria-label={n ? `${label} (${n})` : undefined} className={className}>{content}</Link>}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
