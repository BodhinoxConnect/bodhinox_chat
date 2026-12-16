/**
 * A list of products as its page shows it: the sorting and filters as a plain GET form (no JavaScript, and every view has its own
 * address), how many match, and the cards. All products, a category, a collection and the search results draw it, and the builder's
 * canvas. `list` is what the shop changed (ListPage); without it the page looks as it always did.
 */
import { SlidersHorizontal } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import type { ListPage, ListPart } from '@/lib/commerce/shop-sections';
import type { DrawnLayout } from '@/lib/commerce/shop-templates';
import { buttonLabels, cardLabels, ProductCard, ProductGrid } from './product-card';
import type { ShopT } from './shop-link';

export interface ListFilters {
  action: string;
  hidden?: Record<string, string>;
  sorts: readonly string[];
  sort: string;
  /** Present: the page has a price range. */
  price?: { min: string; max: string };
  /** Option filters on offer: name -> values. */
  options?: Record<string, string[]>;
  option?: string;
}

const FIELD = 'h-11 rounded-[var(--shop-radius)] border border-black/15 bg-white px-3 text-sm text-black';

export function ProductList({ handle, products, currency, layout, locale, t, list = {}, filters, total, empty }: {
  handle: string; products: PublicProduct[]; currency: string | null; layout: DrawnLayout; locale: string; t: ShopT; list?: ListPage; filters?: ListFilters;
  /** How many match. */
  total?: number;
  /** The words when there are none. */
  empty: string;
}) {
  const on = (part: ListPart) => !list.off?.includes(part);
  const sort = !!filters && on('sort');
  const price = on('price') ? filters?.price : undefined;
  const options = on('option') && filters?.options ? Object.entries(filters.options) : [];
  const anything = sort || !!price || options.length > 0;
  const side = list.filters === 'side' && anything;

  const texts = cardLabels(t);
  const labels = { soldOut: texts.soldOut, from: texts.from, ...(list.sale && { sale: texts.sale }), ...(list.quick ? { add: texts.add, added: texts.added } : buttonLabels(t, layout)) };

  const form = (look: string) => filters && anything && (
    // Drawn again when the address changes: a box on the page keeps what was chosen before otherwise.
    <form key={JSON.stringify([filters.sort, price, filters.option])} method="get" action={filters.action} className={`${look} rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-3 ring-1 ring-black/5`}>
      {filters.hidden && Object.entries(filters.hidden).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      {sort && (
        <label className="flex flex-col gap-1 text-xs">
          {t('sortLabel')}
          <select name="sort" defaultValue={filters.sort} className={FIELD}>
            {filters.sorts.map((s) => <option key={s} value={s}>{t(`sort.${s}`)}</option>)}
          </select>
        </label>
      )}
      {price && (
        <>
          <label className="flex flex-col gap-1 text-xs">
            {t('minPrice')}
            <input name="min" inputMode="numeric" pattern="[0-9]*" defaultValue={price.min} className={side ? FIELD : `${FIELD} w-24`} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            {t('maxPrice')}
            <input name="max" inputMode="numeric" pattern="[0-9]*" defaultValue={price.max} className={side ? FIELD : `${FIELD} w-24`} />
          </label>
        </>
      )}
      {options.length > 0 && (
        <label className="flex flex-col gap-1 text-xs">
          {t('optionLabel')}
          <select name="option" defaultValue={filters.option ?? ''} className={FIELD}>
            <option value="">{t('anyOption')}</option>
            {options.map(([name, values]) => (
              <optgroup key={name} label={name}>
                {values.map((v) => <option key={`${name}:${v}`} value={`${name}:${v}`}>{v}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
      )}
      <button type="submit" className="h-11 rounded-[var(--shop-button-radius)] bg-[var(--shop-primary)] px-5 text-sm font-semibold text-[var(--shop-on-primary)]">
        {t('apply')}
      </button>
    </form>
  );

  const found = (
    <>
      {total !== undefined && on('count') && <p className="text-sm opacity-70" role="status">{t('resultCount', { count: total })}</p>}
      {products.length === 0 ? <p className="opacity-70">{empty}</p> : (
        <ProductGrid columns={list.columns ?? layout.columns} phone={list.phone} beside={side}>
          {products.map((p) => <ProductCard key={p.id} handle={handle} product={p} currency={currency} layout={layout} locale={locale} labels={labels}
            choose={list.quick && t('card.choose')} phone={list.phone} />)}
        </ProductGrid>
      )}
    </>
  );

  if (!side) return <>{form('flex flex-wrap items-end gap-2')}{found}</>;
  const filtered = !!(price?.min || price?.max || (options.length && filters?.option));
  return (
    <div className="flex flex-col gap-5 @3xl:grid @3xl:grid-cols-[15rem_minmax(0,1fr)] @3xl:items-start @3xl:gap-8">
      <div className="flex flex-col gap-3">
        {/* The form is beside its <details>, not in it: what a closed <details> holds cannot be shown on wide screens in every browser. */}
        <details open={filtered} className="peer @3xl:hidden">
          <summary className="inline-flex h-11 cursor-pointer list-none items-center gap-2 rounded-[var(--shop-button-radius)] border border-black/15 px-4 text-sm font-medium [&::-webkit-details-marker]:hidden">
            <SlidersHorizontal className="size-4" aria-hidden />{t('filterAndSort')}
          </summary>
        </details>
        {form('hidden flex-col gap-3 peer-open:flex @3xl:flex')}
      </div>
      <div className="flex min-w-0 flex-col gap-5">{found}</div>
    </div>
  );
}
