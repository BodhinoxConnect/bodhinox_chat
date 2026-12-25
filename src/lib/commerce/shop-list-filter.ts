/**
 * The filters of a product list as its address holds them: read into one canonical shape (sorted, no repeats, capped), written
 * back in one order. Anything unknown or over a cap is ignored. Pure: the loaders, the pages and the filter chips use it.
 */

export const FILTER_CAPS = { options: 20, brands: 10, types: 10, tags: 10 } as const;
/** Pages of 24 that "Show more" adds up in place; past it the plain next page link takes over. */
export const MAX_PAGES_SHOWN = 10;

export interface ListPicks {
  /** "Name:value". Values of one name are alternatives; every name has to match the same variant. */
  options: string[];
  brands: string[];
  types: string[];
  tags: string[];
  stock: boolean;
  sale: boolean;
  /** At least this many stars (1 to 4). */
  rating: number | null;
  /** In whole currency units. */
  min: number | null;
  max: number | null;
}

/** The query string of a list page as Next hands it over. */
export type ListSearch = Partial<Record<'sort' | 'min' | 'max' | 'option' | 'brand' | 'type' | 'tag' | 'stock' | 'sale' | 'rating' | 'after' | 'more' | 'page' | 'q', string | string[]>>;

/** The query string as a page or a loader receives it: a name given twice is a list. */
export interface ListPicksQuery {
  option?: unknown; brand?: unknown; type?: unknown; tag?: unknown; stock?: unknown; sale?: unknown; rating?: unknown; min?: unknown; max?: unknown;
}

const CONTROL = /[\u0000-\u001f\u007f]/;

function texts(value: unknown, cap: number, longest: number): string[] {
  const given: unknown[] = Array.isArray(value) ? value : [value];
  const kept = given.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= longest && !CONTROL.test(v));
  return [...new Set(kept)].sort().slice(0, cap);
}

const whole = (value: unknown): number | null => (typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : null);

export function readPicks(query: ListPicksQuery): ListPicks {
  return {
    options: texts(query.option, FILTER_CAPS.options, 120).filter((v) => v.indexOf(':') > 0),
    brands: texts(query.brand, FILTER_CAPS.brands, 80),
    types: texts(query.type, FILTER_CAPS.types, 80),
    tags: texts(query.tag, FILTER_CAPS.tags, 40),
    stock: query.stock === '1',
    sale: query.sale === '1',
    rating: typeof query.rating === 'string' && /^[1-4]$/.test(query.rating) ? Number(query.rating) : null,
    min: whole(query.min),
    max: whole(query.max),
  };
}

/** What the shop does not offer is not asked for either: a buyer is never filtered by something they cannot see. */
export function allowedPicks(picks: ListPicks, off: readonly string[] = []): ListPicks {
  const on = (part: string) => !off.includes(part);
  return {
    options: on('option') ? picks.options : [], brands: on('brand') ? picks.brands : [], types: on('type') ? picks.types : [],
    tags: on('tag') ? picks.tags : [], stock: on('stock') && picks.stock, sale: on('sale') && picks.sale,
    rating: on('rating') ? picks.rating : null, min: on('price') ? picks.min : null, max: on('price') ? picks.max : null,
  };
}

/** The chosen filters as the pairs of an address, always in this order. */
export function picksParams(picks: ListPicks): Array<[string, string]> {
  const number = (name: string, value: number | null): Array<[string, string]> => (value === null ? [] : [[name, String(value)]]);
  const many = (name: string, values: string[]): Array<[string, string]> => values.map((v) => [name, v]);
  return [
    ...number('min', picks.min), ...number('max', picks.max), ...many('option', picks.options), ...many('brand', picks.brands),
    ...many('type', picks.types), ...many('tag', picks.tags), ...(picks.stock ? [['stock', '1'] as [string, string]] : []),
    ...(picks.sale ? [['sale', '1'] as [string, string]] : []), ...number('rating', picks.rating),
  ];
}

export const hasPicks = (picks: ListPicks): boolean => picksParams(picks).length > 0;

/** "Size:M" and "Size:L" as one group, Size with M or L. */
export function optionGroups(options: readonly string[]): Array<{ name: string; values: string[] }> {
  const groups = new Map<string, string[]>();
  for (const option of options) {
    const at = option.indexOf(':');
    const name = option.slice(0, at);
    groups.set(name, [...(groups.get(name) ?? []), option.slice(at + 1)]);
  }
  return [...groups].map(([name, values]) => ({ name, values }));
}

/** What a list can be filtered by. `counts` has how many products of the unfiltered list each choice has, by facetKey(). */
export interface ListFacets {
  /** Option name -> values. */
  options: Record<string, string[]>;
  brands: string[];
  types: string[];
  tags: string[];
  counts: Record<string, number>;
}

export const facetKey = (kind: 'option' | 'brand' | 'type' | 'tag' | 'stock' | 'sale' | 'rating', value = '', name = ''): string =>
  JSON.stringify([kind, name, value]);

/** A list's address: its fixed parameters (the search words), the sort, the filters, then where in the list. */
export function listHref(base: string, parts: { hidden?: Record<string, string>; sort?: string | null; picks?: ListPicks; more?: Record<string, string | number | null | undefined> }): string {
  const query = new URLSearchParams(parts.hidden);
  if (parts.sort) query.set('sort', parts.sort);
  for (const [name, value] of parts.picks ? picksParams(parts.picks) : []) query.append(name, value);
  for (const [name, value] of Object.entries(parts.more ?? {})) if (value !== null && value !== undefined && value !== '') query.set(name, String(value));
  const text = query.toString();
  return text ? `${base}?${text}` : base;
}

/** How many pages of the list are shown at once (?more=), 1 to MAX_PAGES_SHOWN. */
export function readPagesShown(value: unknown): number {
  return typeof value === 'string' && /^\d{1,2}$/.test(value) ? Math.min(MAX_PAGES_SHOWN, Math.max(1, Number(value))) : 1;
}
