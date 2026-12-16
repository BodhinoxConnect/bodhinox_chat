'use client';

/**
 * The product page's interactive part: image gallery, one picker per option
 * (size, color…), quantity and "Add to cart" into the browser cart. Prices
 * shown here are the variant prices; tax, shipping and coupons are worked out
 * on the server at checkout. A sold-out variant of a shop with a WhatsApp number
 * offers "Notify me on WhatsApp": the buyer's own message claims the alert.
 *
 * Option values with nothing in stock (given the other picks) are greyed out,
 * the quantity stops at the stock left, a share button and an "Ask on
 * WhatsApp" link sit under the buy button, and on phones a buy bar sticks to
 * the bottom once the main button has scrolled away (IntersectionObserver).
 *
 * The details are drawn part by part (PRODUCT_PARTS) in the order the owner
 * chose; "Buy now", the full-screen photo and the color circles are modules,
 * off by default.
 */
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Bell, Check, Heart, Loader2, MessageCircle, Minus, Plus, Share2, ZoomIn } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { isColorOption, swatchOf } from '@/lib/commerce/shop-colors';
import { moduleOf, partsInOrder, type ProductPage, type ProductPart, type ShopModuleId, type ShopModules } from '@/lib/commerce/shop-sections';
import type { ShopLayout } from '@/lib/commerce/shop-templates';
import { formatShipDate } from '@/lib/commerce/selling-rules';
import { addToCart } from './cart-store';
import { ColorCircle, type ColorFace } from './color-circle';
import { useDesignExtras } from './design-context';
import { PincodeCheck } from './pincode-check';
import { PhotoZoom } from './photo-zoom';
import { priceText } from './price-text';
import { productArrangement } from './product-layout';
import { clampQty, pickValue, qtyCap, valueState, variantFor } from './product-options';
import { imageSrcSet, themeImageUrl } from '@/lib/commerce/shop-images';
import { BuyNotes, ProductSizeGuide } from './shop-modules';
import { str } from './section-kit';
import type { ShopT } from './shop-link';
import css from './shop.module.css';
import { subscribeWishlist, toggleWishlist, wishlistSnapshot } from './wishlist-store';

export function ProductBuy({ handle, product, currency, canNotify, layout, whatsappPhone = null, modules, main, preview = false }: {
  handle: string; product: PublicProduct; currency: string | null; canNotify: boolean;
  /** The template's layout: the page arrangement (layout.product) and the image shape (layout.image). */
  layout: Pick<ShopLayout, 'product' | 'image'>;
  /** The shop's WhatsApp number (wa.me digits) for "Ask about this product"; null hides it. */
  whatsappPhone?: string | null;
  /** Which parts are switched on (pincode check, save, ask, share, stock alert, buy notes, size guide); left out, the defaults. */
  modules?: ShopModules;
  /** The order of the details, what is left out and the side of the photos; left out, the usual page. */
  main?: ProductPage;
  /** The builder's preview: the page can be tried out, but nothing is stored, sent or opened. */
  preview?: boolean;
}) {
  const on = (id: ShopModuleId) => moduleOf(modules, id).on;
  const buyNow = moduleOf(modules, 'buy_now');
  const zoom = on('photo_zoom');
  const circles = moduleOf(modules, 'color_circles');
  const circleLook = str(circles.settings, 'circleLook');
  const t = useTranslations('ShopPublic');
  const locale = useLocale();
  const router = useRouter();
  const optionNames = useMemo(() => [...new Set(product.variants.flatMap((v) => Object.keys(v.options)))], [product.variants]);
  const first = product.variants.find((v) => v.inStock) ?? product.variants[0];
  const [picked, setPicked] = useState<Record<string, string>>(first?.options ?? {});
  const [wantedQty, setQty] = useState(1);
  // A variant with its own picture shows it in the gallery (imageIndex is its place among `product.images`).
  const [image, setImage] = useState(first?.imageIndex ?? 0);
  const [zoomed, setZoomed] = useState(false);
  const [added, setAdded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notifying, setNotifying] = useState(false);
  const [notifyError, setNotifyError] = useState<string | null>(null);
  const variant = variantFor(product.variants, optionNames, picked);
  const cap = variant?.inStock ? qtyCap(variant.available) : 0;
  const qty = clampQty(wantedQty, variant?.inStock ? variant.available : 0) || 1;
  const canAdd = !!variant && variant.inStock && cap > 0;
  // "Save for later": kept in this browser until the visitor comes in through a shop session, which saves it to their contact.
  const savedIds = useSyncExternalStore(subscribeWishlist, wishlistSnapshot, () => '');
  const saved = variant ? savedIds.split(',').includes(variant.id) : false;
  const { code } = useDesignExtras();
  const money = (minor: number) => priceText(minor, currency, locale, code);

  // The phone's buy bar: shown once the main button has scrolled up out of view (no scroll polling).
  const buyButton = useRef<HTMLButtonElement>(null);
  const [barShown, setBarShown] = useState(false);
  useEffect(() => {
    const node = buyButton.current;
    if (preview || !node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setBarShown(!entry.isIntersecting && entry.boundingClientRect.top < 0));
    observer.observe(node);
    return () => observer.disconnect();
  }, [preview]);

  const add = () => {
    if (preview || !variant || !canAdd) return;
    addToCart(handle, variant.id, qty, variant.available);
    setAdded(true);
  };
  const pageUrl = () => `${window.location.origin}${window.location.pathname}`;
  const share = async () => {
    if (preview) return;
    const url = pageUrl();
    if (typeof navigator.share === 'function') {
      try { await navigator.share({ title: product.name, url }); } catch { /* the buyer closed the sheet */ }
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch { /* no clipboard: nothing to do */ }
  };
  const notify = async () => {
    if (preview || !variant) return;
    setNotifying(true); setNotifyError(null);
    try {
      const res = await fetch(`/api/public/store/${handle}/notify`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ variantId: variant.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && typeof data.whatsappUrl === 'string') { window.location.assign(data.whatsappUrl); return; }
      const code = typeof data?.code === 'string' ? data.code : 'generic';
      setNotifyError(t(`errors.${['in_stock', 'variant_unavailable', 'whatsapp_order_unavailable', 'too_many', 'not_found'].includes(code) ? code : 'generic'}`));
    } catch {
      setNotifyError(t('errors.network'));
    }
    setNotifying(false);
  };
  const goBuy = () => {
    if (preview || !variant || !canAdd) return;
    router.push(`/s/${handle}/cart?buy=${variant.id}&qty=${qty}`);
  };
  const arrangement = productArrangement(layout.product, main?.side);
  const valuesOf = (name: string) => [...new Set(product.variants.map((v) => v.options[name]).filter(Boolean))];
  /** What a value is drawn as instead of its word: the photo of a variant that has it, or its color. Null keeps the word. */
  const faceOf = (name: string, value: string): ColorFace | null => {
    if (!circles.on || !isColorOption(name, str(circles.settings, 'option'))) return null;
    const photo = circleLook === 'photo'
      && product.variants.filter((v) => v.options[name] === value && v.imageIndex !== null).map((v) => product.images[v.imageIndex!]).find(Boolean);
    return photo ? { photo } : swatchOf(value, circles.items);
  };

  const price = (space = '') => variant && (
    <p className={`${space}flex flex-wrap items-baseline gap-x-3`}>
      <span className="text-xl font-semibold text-[var(--shop-primary)]">{money(variant.priceMinor)}</span>
      {variant.compareAtMinor !== null && variant.compareAtMinor > variant.priceMinor && (
        <s className="opacity-60">{money(variant.compareAtMinor)}</s>
      )}
    </p>
  );
  const stockLine = (
    <p className="text-sm" role="status">
      {!variant ? t('pickOptions') : !variant.inStock ? t('soldOut')
        : variant.available !== null && variant.available <= 5 ? t('onlyLeft', { count: variant.available }) : t('inStock')}
    </p>
  );
  const addedLine = added && (
    <p className="flex items-center gap-2 text-sm" role="status">
      <Check className="size-4" aria-hidden /> {t('added')}
      <Link href={`/s/${handle}/cart`} className="font-semibold underline">{t('viewCart')}</Link>
    </p>
  );
  const isOff = (part: ProductPart) => !!main?.off?.includes(part);

  // What the details column says, one entry per part; the page decides the order and what is left out.
  const parts: Record<ProductPart, ReactNode> = {
    title: <>
      {product.categoryName && <p className="text-xs uppercase tracking-wide opacity-60">{product.categoryName}</p>}
      <h1 className={`mt-1 text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{product.name}</h1>
    </>,
    price: price(),
    options: optionNames.map((name) => {
      const values = valuesOf(name).map((value) => ({ value, face: faceOf(name, value) }));
      return (
        <fieldset key={name} className="flex flex-col gap-2">
          {/* Circles do not show their names, so the one that is chosen is written here. */}
          <legend className="mb-2 text-sm font-medium">{picked[name] && values.some((v) => v.face) ? <>{name}<span className="font-normal">: {picked[name]}</span></> : name}</legend>
          <div className="flex flex-wrap gap-2">
            {values.map(({ value, face }) => {
              const on = picked[name] === value;
              // Sold out stays tappable (so "Notify me" can be reached) but reads as unavailable; a combination that does not exist cannot be picked.
              const state = valueState(product.variants, optionNames, picked, name, value);
              return (
                <button key={value} type="button" aria-pressed={on} disabled={state === 'none' && !on}
                  aria-disabled={state !== 'in_stock' || undefined} aria-label={state === 'sold_out' ? t('buy.soldOutOption', { value }) : face ? value : undefined}
                  title={face ? value : undefined}
                  onClick={() => {
                    const next = pickValue(product.variants, optionNames, picked, name, value);
                    setPicked(next);
                    setAdded(false);
                    const shows = variantFor(product.variants, optionNames, next)?.imageIndex;
                    if (shows !== null && shows !== undefined) setImage(shows);
                  }}
                  className={face
                    // A photo fills 44px by itself, so its button is larger by the ring around the chosen one.
                    ? `grid place-items-center disabled:cursor-not-allowed disabled:opacity-30 ${'photo' in face ? 'size-13 rounded-lg' : circleLook === 'square' ? 'size-11 rounded-lg' : 'size-11 rounded-full'}`
                    : `min-h-11 rounded-[var(--shop-radius)] border px-4 text-sm disabled:cursor-not-allowed disabled:opacity-30 ${on
                      ? 'border-[var(--shop-primary)] bg-[var(--shop-primary)] text-[var(--shop-on-primary)]'
                      : 'border-black/15 bg-[var(--shop-surface)] hover:border-black/40'} ${state === 'in_stock' ? '' : 'line-through opacity-50'}`}>
                  {face ? <ColorCircle face={face} square={circleLook === 'square'} chosen={on} crossed={state !== 'in_stock'} /> : value}
                </button>
              );
            })}
          </div>
        </fieldset>
      );
    }),
    size_guide: <ProductSizeGuide modules={modules} handle={handle} image={(ref) => themeImageUrl(handle, ref)} preview={preview} />,
    // Left out, the line still says why the button is off.
    stock: isOff('stock') ? stockLine : <>
      {stockLine}
      {variant?.shipsBy && variant.inStock && (
        <p className="text-sm font-medium" data-testid="ships-by">{t('shipsBy', { date: formatShipDate(variant.shipsBy, locale) })}</p>
      )}
      {product.digital && <p className="text-sm opacity-80">{t('digitalNote')}</p>}
    </>,
    buy: <>
      <div className="flex items-center gap-3">
        <div className="flex items-center rounded-[var(--shop-radius)] border border-black/15 bg-[var(--shop-surface)]">
          <button type="button" className="grid size-11 place-items-center disabled:opacity-30" aria-label={t('decrease')} disabled={qty <= 1}
            onClick={() => setQty(Math.max(1, qty - 1))}>
            <Minus className="size-4" aria-hidden />
          </button>
          <span className="w-8 text-center tabular-nums" aria-live="polite">{qty}</span>
          <button type="button" className="grid size-11 place-items-center disabled:opacity-30" aria-label={t('increase')} disabled={qty >= cap}
            onClick={() => setQty(Math.min(cap, qty + 1))}>
            <Plus className="size-4" aria-hidden />
          </button>
        </div>
        <button ref={buyButton} type="button" disabled={!canAdd} onClick={add}
          className="h-11 flex-1 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-5 font-semibold text-[var(--shop-on-primary)] disabled:opacity-40">
          {t('addToCart')}
        </button>
      </div>
      {buyNow.on && (
        <button type="button" disabled={!canAdd} onClick={goBuy} data-module="buy_now"
          className="min-h-11 w-full rounded-[var(--shop-button-radius)] border border-[var(--shop-primary)] px-5 py-2 font-semibold text-[var(--shop-primary)] disabled:opacity-40">
          {str(buyNow.settings, 'buttonLabel') ?? t('buy.buyNow')}
        </button>
      )}
      {variant?.inStock && cap > 0 && qty >= cap && cap < 99 && <p className="text-xs opacity-70">{t('buy.maxReached', { count: cap })}</p>}
    </>,
    notes: <BuyNotes modules={modules} t={t as unknown as ShopT} preview={preview} />,
    share: (on('share_buttons') || (on('ask_button') && whatsappPhone)) && <div className="flex flex-wrap gap-2">
      {on('share_buttons') && (
        <button type="button" onClick={() => void share()} data-module="share_buttons"
          className="flex h-11 items-center gap-2 rounded-[var(--shop-button-radius)] border border-black/15 px-4 text-sm font-medium">
          <Share2 className="size-4" aria-hidden />{copied ? t('buy.linkCopied') : t('buy.share')}
        </button>
      )}
      {on('ask_button') && whatsappPhone && (
        <a data-module="ask_button" href={`https://wa.me/${whatsappPhone}`} target="_blank" rel="noopener noreferrer"
          onClick={(e) => { if (preview) { e.preventDefault(); return; } e.currentTarget.href = `https://wa.me/${whatsappPhone}?text=${encodeURIComponent(t('buy.askText', { product: product.name, url: pageUrl() }))}`; }}
          className="flex min-h-11 items-center gap-2 rounded-[var(--shop-button-radius)] border border-black/15 px-4 text-sm font-medium">
          <MessageCircle className="size-4" aria-hidden />{t('buy.ask')}
        </a>
      )}
    </div>,
    pincode: on('pincode_check') && <PincodeCheck handle={handle} variantId={variant?.id ?? null} quantity={qty} preview={preview} />,
    save: on('save_button') && variant && (
      <div data-module="save_button" className="flex flex-col gap-1">
        <button type="button" aria-pressed={saved} onClick={() => { if (!preview) toggleWishlist(variant.id); }}
          className="flex h-11 items-center justify-center gap-2 rounded-[var(--shop-button-radius)] border border-black/15 px-5 text-sm font-medium">
          <Heart className={`size-5 ${saved ? 'fill-current text-[var(--shop-primary)]' : ''}`} aria-hidden />{t(saved ? 'wishlist.saved' : 'wishlist.save')}
        </button>
        {saved && <p className="text-xs opacity-70">{t('wishlist.hint')}</p>}
      </div>
    ),
    alert: on('stock_alert') && canNotify && variant && !variant.inStock && (
      <div data-module="stock_alert" className="flex flex-col gap-2">
        <button type="button" disabled={notifying} onClick={() => void notify()}
          className="flex h-11 items-center justify-center gap-2 rounded-[var(--shop-button-radius)] border border-[var(--shop-primary)] px-5 font-semibold text-[var(--shop-primary)] disabled:opacity-40">
          {notifying ? <Loader2 className="size-5 animate-spin" aria-label={t('stockAlert.sending')} /> : <><Bell className="size-5" aria-hidden />{t('stockAlert.button')}</>}
        </button>
        <p className="text-xs opacity-70">{t('stockAlert.hint')}</p>
        {notifyError && <p className="text-sm text-red-700" role="alert">{notifyError}</p>}
      </div>
    ),
    description: product.description && <div className="whitespace-pre-line text-sm leading-relaxed opacity-90">{product.description}</div>,
    details: product.details.length > 0 && (
      <section aria-labelledby="shop-product-details" className="flex flex-col gap-2">
        <h2 id="shop-product-details" className="text-sm font-semibold">{t('productDetails')}</h2>
        <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-4 gap-y-1.5 text-sm">
          {product.details.map((d, i) => (
            <div key={i} className="contents">
              <dt className="opacity-60">{d.label}</dt>
              <dd>{d.value}</dd>
            </div>
          ))}
        </dl>
      </section>
    ),
    disclosure: product.disclosure && <p className="text-xs opacity-60">{product.disclosure}</p>,
  };
  const shown = partsInOrder(main).filter((part) => !isOff(part) || (part === 'stock' && !canAdd));
  // "Added to your cart" keeps its usual place; in an order of the owner's own it stays with the button.
  const addedAfter: ProductPart = main?.order || isOff('alert') ? 'buy' : 'alert';

  const frame = `${layout.image === 'portrait' ? 'aspect-[3/4]' : 'aspect-square'} overflow-hidden rounded-[var(--shop-radius)] bg-black/5`;
  const photo = product.images[image]
    // eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL
    ? <img src={product.images[image]} srcSet={imageSrcSet(product.images[image])} sizes={layout.product === 'stacked' ? '(min-width: 896px) 896px, 100vw' : '(min-width: 768px) 50vw, 100vw'} alt={product.name} className="size-full object-cover" />
    : <div className="grid size-full place-items-center text-6xl opacity-30" aria-hidden>{product.name.slice(0, 1)}</div>;

  return (
    <div className={arrangement.grid} data-product-layout={layout.product}>
      <div className={`flex flex-col gap-3 ${arrangement.gallery}`}>
        {zoom && product.images[image] ? (
          <button type="button" onClick={() => { if (!preview) setZoomed(true); }} aria-label={t('zoom.open', { n: image + 1, total: product.images.length })}
            className={`relative block w-full cursor-zoom-in ${frame}`}>
            {photo}
            <span data-module="photo_zoom" className="absolute bottom-3 right-3 grid size-9 place-items-center rounded-full bg-[var(--shop-surface)] text-[var(--shop-text)] shadow-sm">
              <ZoomIn className="size-4" aria-hidden />
            </span>
          </button>
        ) : <div className={frame}>{photo}</div>}
        {product.images.length > 1 && (
          <div className="flex gap-2 overflow-x-auto pb-1">
            {product.images.map((src, i) => (
              <button key={src} type="button" onClick={() => setImage(i)} aria-label={t('imageN', { n: i + 1 })} aria-pressed={i === image}
                className={`size-16 shrink-0 overflow-hidden rounded-[var(--shop-radius)] ring-2 ${i === image ? 'ring-[var(--shop-primary)]' : 'ring-transparent'}`}>
                {/* eslint-disable-next-line @next/next/no-img-element -- see above */}
                <img src={imageSrcSet(src) ? `${src}?w=320` : src} alt="" loading="lazy" className="size-full object-cover" />
              </button>
            ))}
          </div>
        )}
      </div>

      <div className={`flex flex-col gap-5 ${arrangement.details}`}>
        {shown.map((part, i) => {
          if (part === 'title') return <div key={part}>{parts.title}{shown[i + 1] === 'price' && price('mt-3 ')}</div>;
          if (part === 'price') return shown[i - 1] === 'title' ? null : <Fragment key={part}>{parts.price}</Fragment>;
          return <Fragment key={part}>{parts[part]}{part === addedAfter && addedLine}</Fragment>;
        })}
      </div>

      {barShown && variant && (
        <div role="region" aria-label={t('buy.buyBar')} data-shop-buy-bar
          className="fixed inset-x-0 bottom-0 z-30 flex items-center gap-3 border-t border-black/10 bg-[var(--shop-surface)] px-4 pt-2 shadow-[0_-4px_16px_rgba(0,0,0,0.08)] motion-safe:animate-in motion-safe:slide-in-from-bottom md:hidden"
          style={{ paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom))' }}>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm">{product.name}</p>
            <p className="font-semibold text-[var(--shop-primary)]">{money(variant.priceMinor)}</p>
          </div>
          <button type="button" disabled={!canAdd} onClick={add}
            className="h-11 shrink-0 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-5 font-semibold text-[var(--shop-on-primary)] disabled:opacity-40">
            {canAdd ? t('addToCart') : t('soldOut')}
          </button>
        </div>
      )}
      {zoomed && <PhotoZoom images={product.images} index={image} onIndex={setImage} name={product.name} onClose={() => setZoomed(false)} />}
    </div>
  );
}
