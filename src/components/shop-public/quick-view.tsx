'use client';

/**
 * The button of a product card whose product has something to choose, where the shop has options chosen in a window (design.card.view):
 * photos, price, options, quantity and "Add to cart" without leaving the list, and the way to the product's page. On phones the window
 * comes up from the bottom. Everything about stock and the cart is what the product page does (product-parts.tsx, product-options.ts).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import Link from './shop-nav';
import { useLocale, useTranslations } from 'next-intl';
import { ChevronRight } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { isColorOption } from '@/lib/commerce/shop-colors';
import { addToCart, cartRoom } from './cart-store';
import { useDesignExtras } from './design-context';
import { priceText } from './price-text';
import { ProductGallery, ProductMedia } from './product-gallery';
import { clampQty, photosOfColor, qtyCap, variantFor } from './product-options';
import { AddedLine, DeliveryNotes, MostLine, OptionPickers, optionNamesOf, PriceLine, QuantityPicker, StockLine, type AddResult } from './product-parts';
import { str } from './section-kit';
import { ShopDialog } from './shop-dialog';
import css from './shop.module.css';

/** What the window needs of a product; a list sends this for each of its cards. */
export type QuickProduct = Pick<PublicProduct, 'name' | 'images' | 'variants' | 'digital' | 'imageAlts'>;

interface Shown { handle: string; product: QuickProduct; currency: string | null; /** The product's own page. */ href: string; portrait: boolean }

export function QuickView({ label, round, ...shown }: Shown & { label: string; round: boolean }) {
  const t = useTranslations('ShopPublic');
  const title = useId();
  const button = useRef<HTMLButtonElement>(null);
  // The window stands in the shop's frame, not in the card: the card's own colors and what it does under the pointer are not for it.
  const [frame, setFrame] = useState<Element | null>(null);
  const [open, setOpen] = useState(false);
  // Some browsers do not give the focus back to a button that was pressed with a finger or the mouse.
  useEffect(() => { if (frame && !open) button.current?.focus({ preventScroll: true }); }, [frame, open]);
  return (
    <>
      <button ref={button} type="button" aria-haspopup="dialog" aria-label={`${label}: ${shown.product.name}`}
        onClick={(e) => {
          // The builder's preview shows the button alone, as with quick add.
          if (e.currentTarget.closest('[data-preview]')) return;
          setFrame(e.currentTarget.closest('.shop-a11y') ?? document.body);
          setOpen(true);
        }}
        className={round
          ? 'grid size-11 shrink-0 place-items-center rounded-full bg-[var(--shop-primary)] text-[var(--shop-on-primary)]'
          : 'flex h-11 w-full items-center justify-center rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-3 text-center text-sm font-semibold leading-tight text-[var(--shop-on-primary)]'}>
        {round ? <ChevronRight className="size-4" aria-hidden /> : label}
      </button>
      {frame && createPortal(
        <ShopDialog open={open} onClose={() => setOpen(false)} title={title} closeLabel={t('close')} name="quick_view" sheet>
          <QuickViewBody {...shown} title={title} onClose={() => setOpen(false)} />
        </ShopDialog>, frame)}
    </>
  );
}

/** Whether adding opens the side cart. Where only the number on the cart changes, this window says what was added. */
export const opensSideCart = (added: 'count' | undefined, page: Pick<Document, 'querySelector'>): boolean => added !== 'count' && !!page.querySelector('dialog[data-module="side_cart"]');

export function QuickViewBody({ handle, product, currency, href, portrait, title, onClose }: Shown & { title: string; onClose: () => void }) {
  const t = useTranslations('ShopPublic');
  const locale = useLocale();
  const { prices = {}, circles, stockOff, photos, cart } = useDesignExtras();
  const names = optionNamesOf(product.variants);
  const first = product.variants.find((v) => v.inStock) ?? product.variants[0];
  const [picked, setPicked] = useState<Record<string, string>>(first?.options ?? {});
  const [image, setImage] = useState(first?.imageIndex ?? 0);
  const [wantedQty, setQty] = useState(1);
  const [added, setAdded] = useState<AddResult>(null);
  const variant = variantFor(product.variants, names, picked);
  const cap = variant?.inStock ? qtyCap(variant.available) : 0;
  const qty = clampQty(wantedQty, variant?.inStock ? variant.available : 0) || 1;
  const canAdd = !!variant && variant.inStock && cap > 0;
  const shownPhotos = photosOfColor(product.variants, photos?.own ? picked : {}, product.images.length, (name) => isColorOption(name, circles && str(circles.settings, 'option')));

  const add = () => {
    if (!variant || !canAdd) return;
    if (!cartRoom(handle, variant.id, variant.available)) { setAdded('full'); return; }
    // The side cart takes this window's place: it does not open over another one.
    const sideCart = opensSideCart(cart?.added, document);
    if (sideCart) flushSync(onClose);
    addToCart(handle, variant.id, qty, variant.available);
    if (!sideCart) setAdded('added');
  };
  return (
    <div data-product-layout="quick" className="grid grid-cols-1 gap-4 p-4 md:grid-cols-2 md:gap-6 md:p-6 [overflow-wrap:anywhere]">
      {/* On phones the photo leaves room for what is chosen. */}
      <div className={`mx-auto w-full md:max-w-none ${portrait ? 'max-w-[30dvh]' : 'max-w-[38dvh]'}`}>
        <ProductMedia alts={Object.fromEntries(product.images.flatMap((url, i) => (product.imageAlts?.[i] ? [[url, product.imageAlts[i]]] : [])))}>
          <ProductGallery images={shownPhotos.map((i) => product.images[i])} name={product.name} index={Math.max(0, shownPhotos.indexOf(image))} onIndex={(i) => setImage(shownPhotos[i])} show="none" portrait={portrait} sizes="(min-width: 768px) 28rem, 100vw" />
        </ProductMedia>
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        <div>
          <h2 id={title} className={`text-xl font-semibold md:pr-10 ${css.heading}`}>{product.name}</h2>
          {variant && <PriceLine variant={variant} money={(minor) => priceText(minor, currency, locale, prices.code)} space="mt-2 " />}
        </div>
        <OptionPickers product={product} names={names} picked={picked} circles={circles} onPick={(next) => {
          setPicked(next);
          setAdded(null);
          const shows = variantFor(product.variants, names, next)?.imageIndex;
          if (shows !== null && shows !== undefined) setImage(shows);
        }} />
        {/* Left out, the line still says why the button is off. */}
        {(!stockOff || !canAdd) && <StockLine variant={variant} />}
        {!stockOff && <DeliveryNotes variant={variant} digital={product.digital} />}
        <div className="sticky bottom-0 -mx-4 flex flex-col gap-2 bg-[var(--shop-surface)] px-4 pb-[env(safe-area-inset-bottom)] pt-2 md:static md:mx-0 md:p-0">
          <div className="flex items-center gap-3">
            <QuantityPicker qty={qty} cap={cap} onQty={setQty} />
            <button type="button" disabled={!canAdd} onClick={add}
              className="min-h-11 min-w-0 flex-1 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-3 font-semibold text-[var(--shop-on-primary)] disabled:opacity-40">
              {variant && !variant.inStock ? t('soldOut') : t('addToCart')}
            </button>
          </div>
          <MostLine variant={variant} qty={qty} cap={cap} />
          <AddedLine handle={handle} result={added} />
          <Link href={href} className="inline-flex min-h-11 items-center self-start text-sm font-medium underline underline-offset-4">{t('viewProduct')}</Link>
        </div>
      </div>
    </div>
  );
}
