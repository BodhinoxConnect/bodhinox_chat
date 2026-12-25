/**
 * A list of products as its page shows it: the sorting and filters as a plain GET form (no JavaScript needed, and every view has its
 * own address), the filters in use, how many match, and the cards. On phones the form is a sheet. All products, a category, a
 * collection and the search results draw it, and the builder's canvas. `list` is what the shop changed (ListPage).
 */
import { useId } from 'react';
import Link from '@/components/shop-public/shop-nav';
import { ChevronDown, SlidersHorizontal, X } from 'lucide-react';
import type { PublicProduct } from '@/lib/commerce/public-shop';
import { isColorOption, swatchOf } from '@/lib/commerce/shop-colors';
import { listOff, type ListPage, type ListPart, type ShopModule } from '@/lib/commerce/shop-sections';
import { facetKey, listHref, readPicks, type ListFacets, type ListPicks } from '@/lib/commerce/shop-list-filter';
import type { DrawnLayout } from '@/lib/commerce/shop-templates';
import { ColorCircle } from './color-circle';
import { ListForm } from './list-form';
import { buttonLabels, cardLabels, ProductCard, ProductGrid } from './product-card';
import { ShowMore } from './show-more';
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
  /** The chosen values, each "Name:value". */
  option?: string | string[];
  /** The other filters on offer, with how many products each choice has. */
  facets?: ListFacets;
  /** What else is chosen (price and options are above). */
  picks?: ListPicks;
}

const FIELD = 'h-11 rounded-[var(--shop-radius)] border border-black/15 bg-white px-3 text-sm text-black';
const ROW = 'flex min-h-11 cursor-pointer items-center gap-2.5 text-sm has-checked:font-semibold';
const BOX = 'size-4 shrink-0 accent-[var(--shop-primary)]';

interface Choice { value: string; label: string; checked: boolean; count?: number; face?: ReturnType<typeof swatchOf> }

/** One tick box of a filter, with its color circle and how many products it has. */
function Tick({ name, choice, square }: { name: string; choice: Choice; square: boolean }) {
  return (
    <label className={ROW}>
      <input type="checkbox" name={name} value={choice.value} defaultChecked={choice.checked} className={BOX} />
      {choice.face && <span aria-hidden className="shrink-0"><ColorCircle face={choice.face} square={square} chosen={false} crossed={false} /></span>}
      <span className="min-w-0 [overflow-wrap:anywhere]">{choice.label}</span>
      {choice.count !== undefined && <span className="ms-auto shrink-0 text-xs font-normal opacity-70">{choice.count}</span>}
    </label>
  );
}

/** A filter with several choices: a list that opens, any number ticked. */
function Choices({ title, name, choices, open, square = false }: { title: string; name: string; choices: Choice[]; open: boolean; square?: boolean }) {
  const chosen = choices.filter((c) => c.checked).length;
  return (
    <details open={open} className="group min-w-0 open:w-full">
      <summary className={`${FIELD} flex cursor-pointer list-none items-center justify-between gap-2 [&::-webkit-details-marker]:hidden`}>
        <span className="min-w-0 truncate">{title}{chosen > 0 && ` (${chosen})`}</span>
        <ChevronDown className="size-4 shrink-0 transition group-open:rotate-180 motion-reduce:transition-none" aria-hidden />
      </summary>
      <div role="group" aria-label={title} className="mt-2 grid max-h-72 grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-x-3 overflow-y-auto overscroll-contain p-1">
        {choices.map((c) => <Tick key={c.value} name={name} choice={c} square={square} />)}
      </div>
    </details>
  );
}

export function ProductList({ handle, products, currency, layout, locale, t, list = {}, filters, circles, total, empty, more }: {
  handle: string; products: PublicProduct[]; currency: string | null; layout: DrawnLayout; locale: string; t: ShopT; list?: ListPage; filters?: ListFilters;
  /** The shop's color circles: where they are on, the colors to filter by have them too. */
  circles?: ShopModule;
  /** How many match. */
  total?: number;
  /** The words when there are none. */
  empty: string;
  /** "Show more" in place of page links: the list with one page more, or null when all is shown. */
  more?: { href: string | null };
}) {
  const off = listOff(list), on = (part: ListPart) => !off.includes(part);
  const sheet = `${useId()}filters`;
  const sort = !!filters && on('sort');
  const price = on('price') ? filters?.price : undefined;
  const facets = filters?.facets, counts = facets?.counts ?? {};
  const options = on('option') && filters?.options ? Object.entries(filters.options) : [];
  const chosen = on('option') ? [filters?.option ?? []].flat().filter(Boolean) : [];
  const picks = filters?.picks ?? readPicks({});
  const has = (values: string[], value: string) => values.some((v) => v.toLowerCase() === value.toLowerCase());
  const groups = (['brand', 'type', 'tag'] as const).flatMap((part) => {
    const values = on(part) ? (part === 'brand' ? facets?.brands : part === 'type' ? facets?.types : facets?.tags) ?? [] : [];
    const picked = part === 'brand' ? picks.brands : part === 'type' ? picks.types : picks.tags;
    return values.length ? [{ part, values: values.map((v) => ({ value: v, label: v, checked: has(picked, v), count: counts[facetKey(part, v)] })) }] : [];
  });
  // A tick box only where some product has it, or it is ticked.
  const stock = on('stock') && (counts[facetKey('stock')] !== undefined || picks.stock);
  const sale = on('sale') && (counts[facetKey('sale')] !== undefined || picks.sale);
  const stars = on('rating') && (counts[facetKey('rating', '1')] !== undefined || picks.rating !== null);
  const anything = sort || !!price || options.length > 0 || groups.length > 0 || stock || sale || stars;
  const side = list.filters === 'side' && anything;

  // The filters in use, each as a link to the same list without it.
  const here: ListPicks = { ...picks, min: price?.min ? Number(price.min) : null, max: price?.max ? Number(price.max) : null, options: chosen };
  const link = (rest: ListPicks) => listHref(filters?.action ?? '', { hidden: filters?.hidden, sort: filters?.sort, picks: rest });
  const drop = (key: 'options' | 'brands' | 'types' | 'tags', value: string) => link({ ...here, [key]: here[key].filter((v) => v !== value) });
  const used = !filters ? [] : [
    ...(price?.min ? [{ words: `${t('minPrice')}: ${price.min}`, href: link({ ...here, min: null }) }] : []),
    ...(price?.max ? [{ words: `${t('maxPrice')}: ${price.max}`, href: link({ ...here, max: null }) }] : []),
    ...here.options.map((v) => ({ words: v.replace(':', ': '), href: drop('options', v) })),
    ...(on('brand') ? here.brands.map((v) => ({ words: v, href: drop('brands', v) })) : []),
    ...(on('type') ? here.types.map((v) => ({ words: v, href: drop('types', v) })) : []),
    ...(on('tag') ? here.tags.map((v) => ({ words: v, href: drop('tags', v) })) : []),
    ...(on('stock') && here.stock ? [{ words: t('filters.inStock'), href: link({ ...here, stock: false }) }] : []),
    ...(on('sale') && here.sale ? [{ words: t('filters.onSale'), href: link({ ...here, sale: false }) }] : []),
    ...(on('rating') && here.rating ? [{ words: t('filters.stars', { count: here.rating }), href: link({ ...here, rating: null }) }] : []),
  ];

  const texts = cardLabels(t);
  const labels = { soldOut: texts.soldOut, from: texts.from, ...(list.sale && { sale: texts.sale }), ...(list.quick ? { add: texts.add, added: texts.added } : buttonLabels(t, layout)) };

  const colorsOf = (name: string) => !!circles?.on && isColorOption(name, circles.settings.option as string | null | undefined);
  const form = (look: string) => filters && anything && (
    <>
      <button type="button" popoverTarget={sheet}
        className="inline-flex h-11 items-center gap-2 self-start rounded-[var(--shop-button-radius)] border border-black/15 px-4 text-sm font-medium @3xl:hidden">
        <SlidersHorizontal className="size-4" aria-hidden />{t('filterAndSort')}{used.length > 0 && ` (${used.length})`}
      </button>
      {/* A sheet from the bottom on phones, part of the page on wide screens. */}
      <div id={sheet} popover="auto"
        className="fixed inset-x-0 top-auto bottom-0 m-0 h-fit max-h-[85dvh] w-full max-w-none overflow-y-auto overscroll-contain rounded-t-2xl border-0 bg-[var(--shop-surface)] p-0 text-[var(--shop-text)] shadow-2xl backdrop:bg-black/55 [html:has(&:popover-open)]:overflow-hidden @3xl:contents">
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 bg-[var(--shop-surface)] px-4 py-2 @3xl:hidden">
          <p className="font-semibold">{t('filterAndSort')}</p>
          <button type="button" popoverTarget={sheet} popoverTargetAction="hide" aria-label={t('filters.close')}
            className="grid size-11 shrink-0 place-items-center rounded-full hover:bg-black/5"><X className="size-5" aria-hidden /></button>
        </div>
        <ListForm sheet={sheet} action={filters.action} address={link(here)} apply={t('apply')}
          show={t('filters.show', { count: total ?? products.length })}
          className={`${look} p-4 @3xl:rounded-[var(--shop-radius)] @3xl:bg-[var(--shop-surface)] @3xl:p-3 @3xl:ring-1 @3xl:ring-black/5`}>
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
                <input name="min" inputMode="numeric" pattern="[0-9]*" defaultValue={price.min} className={side ? FIELD : `${FIELD} @3xl:w-24`} />
              </label>
              <label className="flex flex-col gap-1 text-xs">
                {t('maxPrice')}
                <input name="max" inputMode="numeric" pattern="[0-9]*" defaultValue={price.max} className={side ? FIELD : `${FIELD} @3xl:w-24`} />
              </label>
            </>
          )}
          {options.map(([name, values]) => (
            <Choices key={name} title={name} name="option" open={side && colorsOf(name)} square={circles?.settings.circleLook === 'square'}
              choices={values.map((v) => ({
                value: `${name}:${v}`, label: v, checked: chosen.includes(`${name}:${v}`), count: counts[facetKey('option', v, name)],
                face: colorsOf(name) ? swatchOf(v, circles!.items) : null,
              }))} />
          ))}
          {groups.map(({ part, values }) => <Choices key={part} title={t(`filters.${part}`)} name={part} open={false} choices={values} />)}
          {stock && <Tick name="stock" square={false} choice={{ value: '1', label: t('filters.inStock'), checked: picks.stock, count: counts[facetKey('stock')] }} />}
          {sale && <Tick name="sale" square={false} choice={{ value: '1', label: t('filters.onSale'), checked: picks.sale, count: counts[facetKey('sale')] }} />}
          {stars && (
            <label className="flex flex-col gap-1 text-xs">
              {t('filters.rating')}
              <select name="rating" defaultValue={picks.rating ?? ''} className={FIELD}>
                <option value="">{t('anyOption')}</option>
                {[4, 3, 2, 1].map((n) => <option key={n} value={n}>{t('filters.stars', { count: n })} ({counts[facetKey('rating', String(n))] ?? 0})</option>)}
              </select>
            </label>
          )}
        </ListForm>
      </div>
    </>
  );

  const around = layout.look?.card?.around;

  const content = (
    <>
      {used.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {used.map(({ words, href }) => (
            <li key={href} className="min-w-0">
              <Link href={href} aria-label={t('filters.remove', { name: words })} className="flex min-h-11 items-center gap-2 rounded-full border border-black/15 px-4 text-sm [overflow-wrap:anywhere]">
                {words}<X className="size-4 shrink-0" aria-hidden />
              </Link>
            </li>
          ))}
          <li>
            <Link href={listHref(filters!.action, { hidden: filters!.hidden, sort: filters!.sort })} className="flex min-h-11 items-center px-2 text-sm underline underline-offset-4">{t('filters.clear')}</Link>
          </li>
        </ul>
      )}
      {total !== undefined && on('count') && <p className="text-sm opacity-70" role="status">{t('resultCount', { count: total })}</p>}
      {products.length === 0 ? <p className="opacity-70">{empty}</p> : (
        <ProductGrid columns={list.columns ?? layout.columns} look={layout.look} phone={list.phone} beside={side}>
          {products.map((p) => <ProductCard key={p.id} handle={handle} product={p} currency={currency} layout={layout} locale={locale} labels={labels}
            choose={list.quick && t('card.choose')} phone={list.phone} />)}
        </ProductGrid>
      )}
      {more && <ShowMore href={more.href} label={t('showMore')} busy={t('showingMore')} shown={products.length} status={t('resultShown', { count: products.length })} />}
    </>
  );

  // Its sides stay small on phones, where two cards need the width.
  const found = around ? <div style={{ padding: `min(${around}px, 12cqw) min(${around}px, 3cqw + max(0px, 100cqw - 48rem))` }} className="flex flex-col gap-5">{content}</div> : content;

  if (!side) return <>{form('flex flex-col gap-3 @3xl:flex-row @3xl:flex-wrap @3xl:items-end @3xl:gap-2')}{found}</>;
  return (
    <div className="flex flex-col gap-5 @3xl:grid @3xl:grid-cols-[15rem_minmax(0,1fr)] @3xl:items-start @3xl:gap-8">
      <div className="flex flex-col gap-3">{form('flex flex-col gap-3')}</div>
      <div className="flex min-w-0 flex-col gap-5">{found}</div>
    </div>
  );
}
