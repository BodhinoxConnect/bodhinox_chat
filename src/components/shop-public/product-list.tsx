/**
 * A list of products as its page shows it: the sorting and filters as a plain GET form (no JavaScript, and every view has its own
 * address), how many match, and the cards. All products, a category, a collection and the search results draw it, and the builder's
 * canvas. `list` is what the shop changed (ListPage); without it the page looks as it always did.
 */
import Link from 'next/link';
import { ChevronDown, SlidersHorizontal, X } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { isColorOption, swatchOf } from '@/lib/commerce/shop-colors';
import type { ListPage, ListPart, ShopModule } from '@/lib/commerce/shop-sections';
import type { DrawnLayout } from '@/lib/commerce/shop-templates';
import { ColorCircle } from './color-circle';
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

/**
 * The option to filter by where colors are shown as circles: a list that opens, as a <select> cannot hold them. Every value keeps its name, and
 * the dot of its own button says which one is chosen.
 */
function ColorFilter({ options, chosen, circles, open, t }: { options: [string, string[]][]; chosen: string; circles: ShopModule; open: boolean; t: ShopT }) {
  const row = 'flex min-h-11 cursor-pointer items-center gap-2.5 text-sm has-checked:font-semibold', radio = 'size-4 shrink-0 accent-[var(--shop-primary)]';
  const rows = 'grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-x-3', square = circles.settings.circleLook === 'square';
  return (
    <details open={open} className="group min-w-0 open:w-full">
      <summary className={`${FIELD} flex cursor-pointer list-none items-center justify-between gap-2 [&::-webkit-details-marker]:hidden`}>
        {/* The value in use, until another one is picked. */}
        <span className="min-w-0 truncate">{t('optionLabel')}{chosen && <span className="hidden group-has-[[data-now]:checked]:inline">: {chosen.slice(chosen.indexOf(':') + 1)}</span>}</span>
        <ChevronDown className="size-4 shrink-0 transition group-open:rotate-180 motion-reduce:transition-none" aria-hidden />
      </summary>
      <div role="group" aria-label={t('optionLabel')} className="mt-2 flex max-h-96 flex-col gap-2 overflow-y-auto p-1">
        <label className={row}><input type="radio" name="option" value="" defaultChecked={!chosen} className={radio} />{t('anyOption')}</label>
        {options.map(([name, values]) => {
          const colors = isColorOption(name, circles.settings.option as string | null | undefined);
          return (
            <fieldset key={name} className="min-w-0">
              <legend className="text-xs opacity-80">{name}</legend>
              <div className={rows}>
                {values.map((v) => {
                  const value = `${name}:${v}`, face = colors ? swatchOf(v, circles.items) : null;
                  return (
                    <label key={v} className={row}>
                      <input type="radio" name="option" value={value} defaultChecked={value === chosen} data-now={value === chosen || undefined} className={radio} />
                      {face && <span aria-hidden className="shrink-0"><ColorCircle face={face} square={square} chosen={false} crossed={false} /></span>}
                      <span className="min-w-0 [overflow-wrap:anywhere]">{v}</span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          );
        })}
      </div>
    </details>
  );
}

const FIELD = 'h-11 rounded-[var(--shop-radius)] border border-black/15 bg-white px-3 text-sm text-black';

export function ProductList({ handle, products, currency, layout, locale, t, list = {}, filters, circles, total, empty }: {
  handle: string; products: PublicProduct[]; currency: string | null; layout: DrawnLayout; locale: string; t: ShopT; list?: ListPage; filters?: ListFilters;
  /** The shop's color circles: where they are on, the colors to filter by have them too. */
  circles?: ShopModule;
  /** How many match. */
  total?: number;
  /** The words when there are none. */
  empty: string;
}) {
  const on = (part: ListPart) => !list.off?.includes(part);
  const sort = !!filters && on('sort');
  const price = on('price') ? filters?.price : undefined;
  const options = on('option') && filters?.options ? Object.entries(filters.options) : [];
  const colored = !!circles?.on && options.some(([name, values]) => isColorOption(name, circles.settings.option as string | null | undefined) && values.some((v) => swatchOf(v, circles.items)));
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
      {colored && <ColorFilter options={options} chosen={filters.option ?? ''} circles={circles} open={side} t={t} />}
      {options.length > 0 && !colored && (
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

  // The filters in use, each as a link to the same list without it.
  const used = layout.look?.chips && filters ? [
    ...(price?.min ? [{ name: 'min', words: `${t('minPrice')}: ${price.min}` }] : []), ...(price?.max ? [{ name: 'max', words: `${t('maxPrice')}: ${price.max}` }] : []),
    ...(options.length && filters.option ? [{ name: 'option', words: filters.option.replace(':', ': ') }] : []),
  ] : [];
  const without = (name: string) => {
    const all = { ...filters?.hidden, sort: filters?.sort, min: price?.min, max: price?.max, option: options.length ? filters?.option : undefined, [name]: undefined };
    return `${filters?.action}?${new URLSearchParams(Object.entries(all).filter((entry): entry is [string, string] => !!entry[1]))}`;
  };
  const around = layout.look?.card?.around;

  const content = (
    <>
      {used.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {used.map(({ name, words }) => (
            <li key={name} className="min-w-0">
              <Link href={without(name)} aria-label={t('filters.remove', { name: words })} className="flex min-h-11 items-center gap-2 rounded-full border border-black/15 px-4 text-sm [overflow-wrap:anywhere]">
                {words}<X className="size-4 shrink-0" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      )}
      {total !== undefined && on('count') && <p className="text-sm opacity-70" role="status">{t('resultCount', { count: total })}</p>}
      {products.length === 0 ? <p className="opacity-70">{empty}</p> : (
        <ProductGrid columns={list.columns ?? layout.columns} look={layout.look} phone={list.phone} beside={side}>
          {products.map((p) => <ProductCard key={p.id} handle={handle} product={p} currency={currency} layout={layout} locale={locale} labels={labels}
            choose={list.quick && t('card.choose')} phone={list.phone} />)}
        </ProductGrid>
      )}
    </>
  );

  // Its sides stay small on phones, where two cards need the width.
  const found = around ? <div style={{ padding: `min(${around}px, 12cqw) min(${around}px, 3cqw + max(0px, 100cqw - 48rem))` }} className="flex flex-col gap-5">{content}</div> : content;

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
