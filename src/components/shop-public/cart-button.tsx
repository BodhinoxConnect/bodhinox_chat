'use client';

import { useEffect, useState } from 'react';
import Link from '@/components/shop-public/shop-nav';
import { ShoppingBag } from 'lucide-react';
import { CART_EVENT, cartCount, openSideCart, readCart } from './cart-store';

/** The header's cart link with the item count from the browser cart. `words`: the classes that make room for its name, which then takes the icon's place on wide screens. `dot`: only that something is in it; the number is still read out. `paint`: the class of a number with colors of the shop's own. */
export function CartButton({ handle, label, words, dot = false, paint }: { handle: string; label: string; words?: string; dot?: boolean; paint?: string }) {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const update = () => setCount(cartCount(readCart(handle)));
    update();
    window.addEventListener(CART_EVENT, update);
    window.addEventListener('storage', update);
    return () => { window.removeEventListener(CART_EVENT, update); window.removeEventListener('storage', update); };
  }, [handle]);
  return (
    <Link href={`/s/${handle}/cart`} onClick={openSideCart(handle)} aria-label={`${label} (${count})`}
      className={`relative grid size-11 place-items-center rounded-full hover:bg-black/5${words ? ` ${words}` : ''}`}>
      <ShoppingBag className={words ? 'size-5 @5xl:hidden' : 'size-5'} aria-hidden />
      {words && <span className="hidden @5xl:inline">{label}</span>}
      {/* In the color of the header's words, so it is seen on any header. */}
      {count > 0 && (dot ? <span className={`absolute right-1 top-1 size-2.5 rounded-full bg-current${words ? ' @5xl:static @5xl:ml-1.5' : ''}${paint ? ` ${paint}` : ''}`} /> :
        <span className={`absolute right-0.5 top-0.5 min-w-5 rounded-full bg-[var(--shop-primary)] px-1 text-center text-[11px] font-semibold leading-5 text-[var(--shop-on-primary)]${words ? ' @5xl:static @5xl:ml-1.5' : ''}${paint ? ` ${paint}` : ''}`}>
          {count > 99 ? '99+' : count}
        </span>
      )}
    </Link>
  );
}
