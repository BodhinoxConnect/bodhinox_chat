import type { ShopLayout } from '@/lib/commerce/shop-templates';

/**
 * The product page's arrangement per template (layout.product), as container
 * classes so the theme editor's phone and desktop previews match the shop:
 *
 * - split: gallery left, details right, equal halves.
 * - stacked: a full-width gallery, the details below in a readable column.
 * - sticky: a wide gallery that scrolls while the details column stays in view.
 * - compact: a small gallery beside the details, for quick everyday buying.
 *
 * Phones always stack (gallery first). ProductBuy draws gallery and details
 * itself: `grid` on its outer element, `gallery` / `details` on the two columns.
 */
export const PRODUCT_LAYOUT_CLASSES: Record<ShopLayout['product'], { grid: string; gallery: string; details: string }> = {
  split: { grid: 'grid gap-6 @3xl:grid-cols-2 @3xl:gap-10', gallery: 'min-w-0', details: 'min-w-0' },
  stacked: { grid: 'grid gap-6 @3xl:gap-8', gallery: 'min-w-0 @3xl:mx-auto @3xl:w-full @3xl:max-w-4xl', details: 'min-w-0 @3xl:mx-auto @3xl:w-full @3xl:max-w-2xl' },
  sticky: {
    grid: 'grid gap-6 @3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @3xl:items-start @3xl:gap-10',
    gallery: 'min-w-0',
    details: 'min-w-0 @3xl:sticky @3xl:top-24 @3xl:self-start',
  },
  compact: { grid: 'grid gap-4 @2xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] @2xl:gap-6', gallery: 'min-w-0 @3xl:max-w-sm', details: 'min-w-0' },
};

/** The photos on the right on wide screens: the columns swap with their widths. "stacked" has no side. */
const PHOTOS_RIGHT: Partial<Record<ShopLayout['product'], { grid?: string; gallery: string }>> = {
  split: { gallery: 'min-w-0 @3xl:order-last' },
  sticky: { grid: 'grid gap-6 @3xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] @3xl:items-start @3xl:gap-10', gallery: 'min-w-0 @3xl:order-last' },
  compact: { grid: 'grid gap-4 @2xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] @2xl:gap-6', gallery: 'min-w-0 @2xl:order-last @3xl:ml-auto @3xl:w-full @3xl:max-w-sm' },
};

/** The arrangement's classes, with the photos on the side the page asks for. `tall`: all photos are shown, so the details stay in view beside them. */
export const productArrangement = (layout: ShopLayout['product'], side?: 'right', tall = false) => ({
  ...PRODUCT_LAYOUT_CLASSES[layout], ...(side === 'right' && PHOTOS_RIGHT[layout]), ...(tall && layout !== 'stacked' && { details: PRODUCT_LAYOUT_CLASSES.sticky.details }),
});
