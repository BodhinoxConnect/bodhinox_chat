'use client';

/**
 * The side cart (module side_cart): the browser cart in a panel from the right edge. It opens when something was added (unless the shop chose otherwise) and
 * when the header's or the tab bar's cart link is pressed, never on the cart and checkout pages and never over another
 * window. Names and prices come from the server while it is open; ordering stays with the cart page. The browser's own
 * modal dialog, like shop-dialog.tsx; in the builder's preview a block inside the shop's frame with two sample lines.
 */
import { useEffect, useId, useRef, useState } from 'react';
import Link from './shop-nav';
import { useLocale, useTranslations } from 'next-intl';
import { Loader2, X } from 'lucide-react';
import { formatMoney } from '@/lib/format/money';
import { CartLines, useCartPreview } from './cart-lines';
import { CART_ADDED_EVENT, CART_OPEN_EVENT, cartCount } from './cart-store';
import { useDesignExtras } from './design-context';
import { priceText } from './price-text';
import { shopErrorKey } from './shop-post';
import css from './shop.module.css';

/** The sample lines have no currency: the frame does not know the shop's. */
const SAMPLES = ['1', '2'].map((id) => ({ variantId: id, productId: id, options: {}, qty: 1, unitPriceMinor: 10000, lineTotalMinor: 10000, available: null, shipsBy: null, digital: false, image: null }));
const onCartPage = (handle: string) => /^\/(cart|checkout)(\/|$)/.test(window.location.pathname.slice(`/s/${handle}`.length));

export function SideCart({ handle, note, preview = false }: { handle: string; note: string | null; preview?: boolean }) {
  const t = useTranslations('ShopPublic');
  const locale = useLocale();
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [open, setOpen] = useState(false);
  const cart = useCartPreview(handle, { live: open, wait: 300 });
  const { prices, cart: own } = useDesignExtras();
  // Then only the number on the cart changes; the button that was pressed says the rest.
  const opensAfter = own?.added !== 'count';

  useEffect(() => {
    if (preview) return;
    const show = (event: Event) => {
      if ((event as CustomEvent).detail !== handle || onCartPage(handle) || document.querySelector('dialog[open]')) return;
      event.preventDefault(); // the pressed link stays on this page
      setOpen(true);
    };
    // The browser's Back goes to another page under the panel.
    const hide = () => setOpen(false);
    if (opensAfter) window.addEventListener(CART_ADDED_EVENT, show);
    window.addEventListener(CART_OPEN_EVENT, show);
    window.addEventListener('popstate', hide);
    return () => {
      window.removeEventListener(CART_ADDED_EVENT, show);
      window.removeEventListener(CART_OPEN_EVENT, show);
      window.removeEventListener('popstate', hide);
    };
  }, [handle, preview, opensAfter]);

  useEffect(() => {
    const node = dialog.current;
    if (!node || !open) return;
    if (!node.open) node.showModal();
    const root = document.documentElement;
    const before = root.style.overflow;
    root.style.overflow = 'hidden';
    return () => { root.style.overflow = before; if (node.open) node.close(); };
  }, [open]);

  const close = () => setOpen(false);
  const held = cart.lines ?? [];
  // Quantities are the browser's, so a press shows at once; a total waits for the server's answer to it.
  const lines = preview ? SAMPLES.map((line) => ({ ...line, name: t('sample.product') })) : (cart.preview?.lines ?? []).flatMap((line) => {
    const qty = held.find((l) => l.variantId === line.variantId)?.qty;
    return qty ? [{ ...line, qty, lineTotalMinor: qty === line.qty ? line.lineTotalMinor : null }] : [];
  });
  const count = preview ? lines.length : cartCount(held);
  const currency = cart.preview?.currency;
  const code = prices?.code;
  const money = (minor: number) => (preview ? formatMoney(minor, null, { locale }) : priceText(minor, currency, locale, code));
  const subtotal = preview ? 20000 : cart.loading || cart.failed ? null : cart.preview?.estimate?.subtotalMinor ?? cart.preview?.subtotalMinor ?? null;
  const setQty = (variantId: string, qty: number) => {
    if (preview) return;
    cart.setQty(variantId, qty);
    // The pressed button goes with its line.
    if (qty < 1) heading.current?.focus();
  };

  const panel = (
    <div className="flex h-full flex-col [overflow-wrap:anywhere]">
      <div className="flex items-center gap-2 border-b border-black/10 py-2 pl-4 pr-2">
        <h2 ref={heading} id={id} tabIndex={-1} className={`min-w-0 flex-1 text-xl font-semibold ${css.heading}`}>
          {own?.title ?? t('cart')}{count > 0 && own?.itemCount !== 'hide' && <> <span className="text-sm font-normal opacity-70">{t('account.items', { count })}</span></>}
        </h2>
        <button type="button" aria-label={t('close')} onClick={close} className="grid size-11 shrink-0 place-items-center rounded-full hover:bg-black/5">
          <X className="size-5" aria-hidden />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain p-4">
        {note && <p className="text-sm">{note}</p>}
        {cart.removed && <p role="status" className="rounded-[var(--shop-radius)] bg-amber-100 p-3 text-sm text-amber-900">{t('removedLines')}</p>}
        {cart.failed && !cart.loading && (
          <div role="alert" className="flex flex-col items-start gap-2 rounded-[var(--shop-radius)] bg-red-50 p-3 text-sm text-red-800">
            <p>{t(shopErrorKey(cart.failed))}</p>
            <button type="button" onClick={() => void cart.refresh(held)} className="min-h-11 font-semibold underline">{t('sideCart.retry')}</button>
          </div>
        )}
        {lines.length > 0 && <CartLines handle={handle} lines={lines} money={money} onQty={setQty} preview={preview} />}
        {!preview && (cart.lines && !held.length
          ? <p className="py-10 text-center">{t('cartEmpty')}</p>
          : cart.loading && (!cart.lines || lines.length < held.length) && <p role="status" className="opacity-70"><Loader2 className="mr-2 inline size-4 animate-spin" aria-hidden />{t('loading')}</p>)}
      </div>
      <div className="flex flex-col gap-2 border-t border-black/10 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        {count > 0 && (
          <>
            <p className="flex items-baseline justify-between gap-3 font-semibold" aria-live="polite">
              <span>{t('subtotal')}</span><span className="tabular-nums">{subtotal === null ? '…' : money(subtotal)}</span>
            </p>
            {cart.preview?.estimate && <p className="text-xs opacity-70">{t(cart.preview.estimate.taxInclusive ? 'taxIncludedNote' : 'taxExtraNote')}</p>}
            <Link href={`/s/${handle}/cart`} className="flex min-h-12 items-center justify-center rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-6 py-2 text-center font-semibold text-[var(--shop-on-primary)]">
              {t('estimate.checkout')}
            </Link>
          </>
        )}
        <button type="button" onClick={close} className="min-h-11 text-sm underline underline-offset-4">{t('keepShopping')}</button>
      </div>
    </div>
  );
  const look = 'ml-auto w-full max-w-[26rem] bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-2xl';
  if (preview) return (
    <div data-module="side_cart" className="absolute inset-0 z-40 bg-black/55">
      <div role="group" aria-labelledby={id} className={`sticky top-0 h-[min(100%,40rem)] ${look}`}>{panel}</div>
    </div>
  );
  return (
    <dialog ref={dialog} data-module="side_cart" aria-labelledby={id}
      onClose={() => { if (!dialog.current?.open) close(); }}
      onClick={(e) => { const target = e.target as HTMLElement; if (target === e.currentTarget || target.closest('a')) close(); }}
      className={`my-0 mr-0 h-dvh max-h-none p-0 backdrop:bg-black/55 motion-safe:animate-in motion-safe:slide-in-from-right motion-safe:duration-300 ${look}`}>
      {open && panel}
    </dialog>
  );
}
