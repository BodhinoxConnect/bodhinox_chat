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
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import Link, { useShopPath } from '@/components/shop-public/shop-nav';
import { useLocale, useTranslations } from 'next-intl';
import { Bell, Heart, Loader2, MessageCircle, Share2 } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import type { ShopCod, ShopOffer } from '@/lib/commerce/shop-offers';
import { isColorOption } from '@/lib/commerce/shop-colors';
import { moduleOf, partIsOn, partsInOrder, type ProductPage, type ProductPart, type ShopModuleId, type ShopModules } from '@/lib/commerce/shop-sections';
import type { DrawnLayout } from '@/lib/commerce/shop-templates';
import { addToCart } from './cart-store';
import { useDesignExtras } from './design-context';
import { PincodeCheck } from './pincode-check';
import { PhotoZoom } from './photo-zoom';
import { priceText } from './price-text';
import { Stars } from './product-reviews';
import { ProductGallery, showsAllPhotos } from './product-gallery';
import { productArrangement } from './product-layout';
import { CodLine, ProductOffers } from './product-offers';
import { clampQty, photosOfColor, qtyCap, variantFor } from './product-options';
import { AddedLine, DeliveryNotes, MostLine, OptionPickers, optionNamesOf, PriceLine, QuantityPicker, StockLine, type AddResult } from './product-parts';
import { imageSrcSet, themeImageUrl } from '@/lib/commerce/shop-images';
import { BuyNotes, ProductSizeGuide } from './shop-modules';
import { str } from './section-kit';
import type { ShopT } from './shop-link';
import css from './shop.module.css';
import { subscribeWishlist, toggleWishlist, wishlistSnapshot } from './wishlist-store';

export function ProductBuy({ handle, product, currency, canNotify, layout, whatsappPhone = null, modules, main, texts, offers = [], cod, taxIncluded, preview = false }: {
  handle: string; product: PublicProduct; currency: string | null; canNotify: boolean;
  /** The template's layout: the page arrangement (layout.product) and the image shape (layout.image). */
  layout: Pick<DrawnLayout, 'product' | 'image' | 'look'>;
  /** The shop's WhatsApp number (wa.me digits) for "Ask about this product"; null hides it. */
  whatsappPhone?: string | null;
  /** Which parts are switched on (pincode check, save, ask, share, stock alert, buy notes, size guide); left out, the defaults. */
  modules?: ShopModules;
  /** The order of the details, what is left out and the side of the photos; left out, the usual page. */
  main?: ProductPage;
  /** Backlog 304: the seller's own lines under the name, and words on the button that adds to the cart. */
  texts?: { highlights: string[]; buyButton: string | null };
  /** The rules for the parts "offers" and "cod", and whether the product can be paid on delivery. */
  offers?: ShopOffer[]; cod?: ShopCod;
  /** The shop's prices include tax: "Inclusive of all taxes" is said only then, and that tax is added at checkout only when they do not. */
  taxIncluded?: boolean;
  /** The builder's preview: the page can be tried out, but nothing is stored, sent or opened. */
  preview?: boolean;
}) {
  const on = (id: ShopModuleId) => moduleOf(modules, id).on;
  const buyNow = moduleOf(modules, 'buy_now');
  const zoom = on('photo_zoom');
  const circles = moduleOf(modules, 'color_circles');
  const t = useTranslations('ShopPublic');
  const locale = useLocale();
  const router = useRouter();
  const shopPath = useShopPath();
  const optionNames = useMemo(() => optionNamesOf(product.variants), [product.variants]);
  const first = product.variants.find((v) => v.inStock) ?? product.variants[0];
  const [picked, setPicked] = useState<Record<string, string>>(first?.options ?? {});
  const [wantedQty, setQty] = useState(1);
  // A variant with its own picture shows it in the gallery (imageIndex is its place among `product.images`).
  const [image, setImage] = useState(first?.imageIndex ?? 0);
  const [zoomed, setZoomed] = useState(false);
  const [added, setAdded] = useState<AddResult>(null);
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
  const { prices = {}, photos = {}, buyBar = {}, starCount } = useDesignExtras();
  const money = (minor: number) => priceText(minor, currency, locale, prices.code);
  // The photos that are there with the chosen color, by their places among the product's; `image` stays such a place.
  const shownPhotos = photosOfColor(product.variants, photos.own ? picked : {}, product.images.length, (name) => isColorOption(name, str(circles.settings, 'option')));
  const images = shownPhotos.map((i) => product.images[i]);
  const placeOf = (i: number) => Math.max(0, shownPhotos.indexOf(i));
  const at = placeOf(image), showPhoto = (i: number) => setImage(shownPhotos[i]);

  // The buy bar, of phones unless the shop chose otherwise: shown once the main button has scrolled up out of view (no scroll polling).
  const buyButton = useRef<HTMLButtonElement>(null);
  const [barShown, setBarShown] = useState(false);
  useEffect(() => {
    const node = buyButton.current;
    if (preview || !node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setBarShown(!entry.isIntersecting && entry.boundingClientRect.top < 0));
    observer.observe(node);
    return () => observer.disconnect();
  }, [preview]);

  // The page keeps as much room at its end as the bar is high (globals.css, shop.module.css): its words may take more than one line.
  const measureBar = useCallback((bar: HTMLDivElement | null) => {
    if (!bar || typeof ResizeObserver === 'undefined') return;
    const { style } = document.body;
    const observer = new ResizeObserver(() => style.setProperty('--shop-buy-bar', `${bar.offsetHeight}px`));
    observer.observe(bar);
    return () => { observer.disconnect(); style.removeProperty('--shop-buy-bar'); };
  }, []);

  const add = () => {
    if (preview || !variant || !canAdd) return;
    setAdded(addToCart(handle, variant.id, qty, variant.available) ? 'added' : 'full');
  };
  // The browser gives the focus back to the photo that was pressed first; the one seen last is where the buyer is now.
  const gallery = useRef<HTMLDivElement>(null);
  const closeZoom = () => {
    setZoomed(false);
    const marks = gallery.current?.querySelectorAll('button > [data-module="photo_zoom"]') ?? [];
    const button = marks[marks.length > 1 ? at : 0]?.parentElement;
    button?.focus({ preventScroll: true });
    // Where giving the focus back moved the row, it goes back before its scrolling is taken for a swipe.
    if (button && marks.length > 1) button.parentElement?.scrollTo({ left: button.offsetLeft, behavior: 'instant' });
  };
  const pageUrl = () => `${window.location.origin}${window.location.pathname}`;
  // The message names what is chosen: "Name (Red, L)" and how many.
  const askText = () => {
    const choice = optionNames.map((name) => picked[name]).filter(Boolean).join(', ');
    return t('buy.askTextQty', { product: choice ? `${product.name} (${choice})` : product.name, quantity: qty, url: pageUrl() });
  };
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
    router.push(shopPath(`/s/${handle}/cart?buy=${variant.id}&qty=${qty}`));
  };
  const allPhotos = showsAllPhotos(photos.show) && images.length > 1;
  const arrangement = productArrangement(layout.product, main?.side, allPhotos, photos);
  const onRight = photos.show === 'right', atSide = photos.show === 'side' || onRight;
  const barOnPhone = buyBar.phone !== 'hide';

  const stars = prices.stars && product.rating && (
    <>
      <Stars value={product.rating.average} label={t('reviews.average', { average: product.rating.average })} look={layout.look?.stars} />
      {starCount !== 'hide' && <span className="underline underline-offset-4">{t('reviews.count', { count: product.rating.count })}</span>}
    </>
  );
  // Nothing about tax where it is not known which of the two is true.
  const taxWords = prices.tax && taxIncluded ? 'buy.taxIncluded' : prices.taxLater && taxIncluded === false ? 'buy.taxLater' : null;
  const taxNote = taxWords && <p className="text-sm opacity-70">{t(taxWords)}</p>;
  const price = (space = '') => variant && (taxNote || (stars && on('reviews')) ? (
    <div className={`${space}flex flex-col items-start gap-1`}>
      <PriceLine variant={variant} money={money} />
      {taxNote}
      {/* The reviews are further down this page (product-extras.tsx), unless the shop switched them off. */}
      {stars && on('reviews') && <a href="#reviews" className="inline-flex min-h-11 items-center gap-2 text-sm">{stars}</a>}
    </div>
  ) : <PriceLine variant={variant} money={money} space={space} />);
  const addedLine = <AddedLine handle={handle} result={added} />;
  const isOff = (part: ProductPart) => !!main?.off?.includes(part);
  // Paying online is told once: beside paying on delivery, where that is said.
  const beside = !!cod?.available && partIsOn('cod', modules, main);
  const told = { t: t as unknown as ShopT, locale, money };

  // What the details column says, one entry per part; the page decides the order and what is left out.
  const parts: Record<ProductPart, ReactNode> = {
    title: <>
      {product.categoryName && <p className="text-xs uppercase tracking-wide opacity-60">{product.categoryName}</p>}
      <h1 className={`mt-1 text-2xl font-semibold @2xl:text-3xl ${css.heading}`}>{product.name}</h1>
      {!!texts?.highlights.length && (
        <ul data-product-highlights className="mt-2 list-disc space-y-1 pl-5 text-sm [overflow-wrap:anywhere]">
          {texts.highlights.map((line, i) => <li key={i}>{line}</li>)}
        </ul>
      )}
    </>,
    price: price(),
    offers: on('offers') && currency && <ProductOffers {...told} module={moduleOf(modules, 'offers')} offers={beside ? offers.filter((o) => o.kind !== 'prepaid') : offers} preview={preview} />,
    options: <OptionPickers product={product} names={optionNames} picked={picked} circles={circles} onPick={(next) => {
      setPicked(next);
      setAdded(null);
      const shows = variantFor(product.variants, optionNames, next)?.imageIndex;
      if (shows !== null && shows !== undefined) setImage(shows);
    }} />,
    size_guide: <ProductSizeGuide modules={modules} handle={handle} image={(ref) => themeImageUrl(handle, ref)} preview={preview} />,
    // Left out, the line still says why the button is off.
    stock: <>
      <StockLine variant={variant} />
      {!isOff('stock') && <DeliveryNotes variant={variant} digital={product.digital} />}
    </>,
    buy: <>
      <div className="flex items-center gap-3">
        <QuantityPicker qty={qty} cap={cap} onQty={setQty} />
        <button ref={buyButton} type="button" disabled={!canAdd} onClick={add}
          className="min-h-11 min-w-0 flex-1 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-5 py-1 font-semibold leading-tight [overflow-wrap:anywhere] text-[var(--shop-on-primary)] disabled:opacity-40">
          {texts?.buyButton ?? t('addToCart')}
        </button>
      </div>
      {buyNow.on && (
        <button type="button" disabled={!canAdd} onClick={goBuy} data-module="buy_now"
          className="min-h-11 w-full rounded-[var(--shop-button-radius)] border border-[var(--shop-primary)] px-5 py-2 font-semibold text-[var(--shop-primary)] disabled:opacity-40">
          {str(buyNow.settings, 'buttonLabel') ?? t('buy.buyNow')}
        </button>
      )}
      <MostLine variant={variant} qty={qty} cap={cap} />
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
          onClick={(e) => { if (preview) { e.preventDefault(); return; } e.currentTarget.href = `https://wa.me/${whatsappPhone}?text=${encodeURIComponent(askText())}`; }}
          className="flex min-h-11 items-center gap-2 rounded-[var(--shop-button-radius)] border border-black/15 px-4 text-sm font-medium">
          <MessageCircle className="size-4" aria-hidden />{t('buy.ask')}
        </a>
      )}
    </div>,
    pincode: on('pincode_check') && <PincodeCheck handle={handle} variantId={variant?.id ?? null} quantity={qty} preview={preview} />,
    cod: on('cod') && cod && <CodLine {...told} cod={cod} offers={offers} taxIncluded={!!taxIncluded} />,
    save: on('save_button') && variant && (
      <div data-module="save_button" className="flex flex-col gap-1">
        <button type="button" aria-pressed={saved} onClick={() => { if (!preview) toggleWishlist(variant.id); }}
          className="flex h-11 items-center justify-center gap-2 rounded-[var(--shop-button-radius)] border border-black/15 px-5 text-sm font-medium">
          <Heart className={`size-5 ${saved ? 'fill-current text-[var(--shop-primary)]' : ''}`} aria-hidden />{t(saved ? 'wishlist.saved' : 'wishlist.save')}
        </button>
        {saved && <p className="text-xs opacity-70">{t('wishlist.hint')}</p>}
        {saved && <Link href={`/s/${handle}/wishlist`} prefetch={false} className="inline-flex min-h-11 items-center self-start text-sm underline underline-offset-4">{t('wishlist.view')}</Link>}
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
  // With nothing to say these two leave no trace, also not between the name and the price, which stand together.
  const silent = (part: ProductPart) => (part === 'offers' || part === 'cod') && !parts[part];
  const shown = partsInOrder(main).filter((part) => (!isOff(part) && !silent(part)) || (part === 'stock' && !canAdd));
  // "Added to your cart" keeps its usual place; in an order of the owner's own it stays with the button.
  const addedAfter: ProductPart = main?.order || isOff('alert') ? 'buy' : 'alert';

  // Phones that show the number, dots or the edge of the next photo have no small photos.
  const onlyWide = photos.phone ? ' @max-3xl:hidden' : '';
  const smallPhotos = !allPhotos && photos.show !== 'none' && photos.show !== 'dots' && images.length > 1 && (
    <div className={atSide ? 'flex gap-2 overflow-x-auto p-0.5 [scrollbar-width:none] @3xl:absolute @3xl:inset-0 @3xl:flex-col @3xl:overflow-x-hidden @3xl:overflow-y-auto' : `-m-0.5 flex gap-2 overflow-x-auto p-0.5 pb-1${onlyWide}`}>
      {images.map((src, i) => (
        <button key={src} type="button" onClick={() => showPhoto(i)} aria-label={t('imageN', { n: i + 1 })} aria-pressed={i === at}
          className={`${photos.small ? 'size-[var(--shop-photo-small)]' : 'size-16'} shrink-0 overflow-hidden rounded-[var(--shop-radius)] ring-2 ${i === at ? 'ring-[var(--shop-primary)]' : 'ring-transparent'}`}>
          {/* eslint-disable-next-line @next/next/no-img-element -- shop images come from our own route or the shop's https URL */}
          <img src={imageSrcSet(src) ? `${src}?w=320` : src} alt="" loading="lazy" className="size-full object-cover" />
        </button>
      ))}
    </div>
  );

  return (
    <div className={arrangement.grid} data-product-layout={layout.product}>
      <div ref={gallery} className={`${atSide && smallPhotos ? `grid grid-cols-[minmax(0,1fr)] gap-3 ${onRight ? '@3xl:grid-cols-[minmax(0,1fr)_calc(var(--shop-photo-small,4rem)+0.25rem)]'
        : photos.small ? '@3xl:grid-cols-[calc(var(--shop-photo-small)+0.25rem)_minmax(0,1fr)]' : '@3xl:grid-cols-[4.25rem_minmax(0,1fr)]'}` : 'flex flex-col gap-3'} ${arrangement.gallery}`}>
        <ProductGallery images={images} name={product.name} index={at} onIndex={showPhoto} lead={placeOf(variant?.imageIndex ?? 0)} show={photos.show} whole={photos.fit === 'whole'} look={photos}
          portrait={layout.image === 'portrait'} sizes={layout.product === 'stacked' ? '(min-width: 896px) 896px, 100vw' : '(min-width: 768px) 50vw, 100vw'}
          onZoom={zoom ? (i) => { if (!preview) { showPhoto(i); setZoomed(true); } } : undefined} />
        {/* Beside the large photo they are as high as it is, and scroll when there are more. */}
        {atSide && smallPhotos ? <div className={`relative min-w-0${onRight ? '' : ' @3xl:order-first'}${onlyWide}`}>{smallPhotos}</div> : smallPhotos}
      </div>

      <div className={`flex flex-col gap-5 ${arrangement.details}`}>
        {shown.map((part, i) => {
          if (part === 'title') return <div key={part}>{parts.title}{shown[i + 1] === 'price' && price('mt-3 ')}</div>;
          if (part === 'price') return shown[i - 1] === 'title' ? null : <Fragment key={part}>{parts.price}</Fragment>;
          return <Fragment key={part}>{parts[part]}{part === addedAfter && addedLine}</Fragment>;
        })}
      </div>

      {barShown && variant && (barOnPhone || buyBar.wide) && (
        <div ref={measureBar} role="region" aria-label={t('buy.buyBar')} data-shop-buy-bar={!buyBar.wide ? true : barOnPhone ? 'both' : 'wide'}
          className={`fixed inset-x-0 bottom-0 z-30 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-black/10 bg-[var(--shop-surface)] px-4 pt-2 shadow-[0_-4px_16px_rgba(0,0,0,0.08)] motion-safe:animate-in motion-safe:slide-in-from-bottom ${!buyBar.wide ? 'md:hidden'
            // On a computer its ends are in line with the page.
            : `md:px-[max(1rem,calc((100%-var(--shop-width))/2+1rem))] ${barOnPhone ? '' : 'max-md:hidden'}`}`}
          style={{ paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom))' }}>
          {/* The same words on the page are out of view here; those are the ones a screen reader announces. */}
          {added && <div className="w-full"><AddedLine handle={handle} result={added} quiet /></div>}
          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <p className="truncate text-sm">{product.name}</p>
            <p className="font-semibold text-[var(--shop-primary)]">{money(variant.priceMinor)}</p>
          </div>
          {/* With "Buy now" the two buttons take a row of their own on phones. */}
          <div className={buyNow.on && canAdd ? 'flex w-full gap-2 md:w-auto' : 'flex max-w-[58%] shrink-0'}>
            <button type="button" disabled={!canAdd} onClick={add}
              className="min-h-11 min-w-0 flex-1 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-5 py-1 font-semibold leading-tight [overflow-wrap:anywhere] text-[var(--shop-on-primary)] disabled:opacity-40">
              {canAdd ? texts?.buyButton ?? t('addToCart') : t('soldOut')}
            </button>
            {buyNow.on && canAdd && (
              <button type="button" onClick={goBuy} data-module="buy_now"
                className="min-h-11 min-w-0 flex-1 rounded-[var(--shop-button-radius)] border border-[var(--shop-primary)] px-5 py-1 font-semibold leading-tight [overflow-wrap:anywhere] text-[var(--shop-primary)]">
                {str(buyNow.settings, 'buttonLabel') ?? t('buy.buyNow')}
              </button>
            )}
          </div>
        </div>
      )}
      {zoomed && <PhotoZoom images={images} index={at} onIndex={showPhoto} name={product.name} onClose={closeZoom} />}
    </div>
  );
}
