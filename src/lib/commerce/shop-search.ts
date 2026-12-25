/**
 * Shop search (store plan Phase 8, batch 7): the box in the shop header, its suggestions and the results page. Matches the product name,
 * a variant SKU, the category name, the brand, the type, a tag or a detail's value (every typed word must match one of them; the
 * owner's words that mean the same count too), only among products a visitor can see: live by the publish and hide dates
 * (shop_product_live), with a priced variant, in a shop that is open to the visitor (a password or coming-soon shop answers nothing).
 * Where nothing has every word, the results page shows what has any of them and says so. ILIKE with escaped wildcards; the results
 * page is paged in SQL (24 a page, keyset) with a sort and filters, through the shared list loader (shop-products.ts). No extra index
 * (the catalogue of one shop is small and the scan is by account_id). The typed text is never logged.
 */
import { listOff } from './shop-sections';
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { minorFromDb } from './money';
import { likeContains, likePrefix, searchTerms, SEARCH_RESULTS, SEARCH_SUGGESTIONS, type SearchWords } from './shop-insights-rules';
import { facetsFor, loadListSetup, picksFilter, rareView, withPublicShop, withPublicShopData, type PublicProduct } from './public-shop';
import { shopImageUrl } from './shop-images';
import { allowedPicks, readPagesShown, readPicks, type ListFacets, type ListPicks, type ListPicksQuery } from './shop-list-filter';
import type { ListPage } from './shop-sections';
import { countProducts, listFrom, loadProductPage, toPublicProduct, type ListFilter, type ListSort } from './shop-products';
import { loadPricingSettings } from './store-settings';

/** `slug` (store Batch 6) builds the link with productPath(). `priceMinor` is the lowest; `varied` when others cost more. */
export interface Suggestion { id: string; slug: string | null; name: string; category: string | null; image: string | null; priceMinor: number; varied: boolean }
export interface SuggestedPlace { id: string; slug: string | null; name: string }
export interface Suggestions { suggestions: Suggestion[]; categories: SuggestedPlace[]; collections: SuggestedPlace[]; currency: string | null }

/** The most categories and collections suggested beside the products. */
const SUGGESTED_PLACES = 3;

async function matchProducts(tx: TenantTransaction, accountId: string, handle: string, terms: string[], synonyms: SearchWords | undefined, tagWords: boolean): Promise<Suggestion[]> {
  const rows = await tx.$queryRaw<{ id: string; slug: string | null; name: string; category: string | null; low: bigint; varied: boolean; image_id: string | null }[]>(Prisma.sql`
    SELECT p.id::text AS id, p.slug, p.name, c.name AS category, lp.low,
      EXISTS (SELECT 1 FROM shop_variants v WHERE v.account_id=p.account_id AND v.product_id=p.id AND v.archived_at IS NULL AND v.price_minor > lp.low) AS varied,
      (SELECT i.id::text FROM shop_product_images i WHERE i.account_id=p.account_id AND i.product_id=p.id ORDER BY i.position LIMIT 1) AS image_id
    ${listFrom(accountId, { sort: 'relevance', terms, synonyms, tagWords })}
    ORDER BY (p.name ILIKE ${likePrefix(terms[0])} ESCAPE '\\') DESC, p.name, p.id
    LIMIT ${SEARCH_SUGGESTIONS}`);
  return rows.map((r) => ({
    id: r.id, slug: r.slug, name: r.name, category: r.category, priceMinor: minorFromDb(r.low) ?? 0, varied: r.varied,
    image: r.image_id ? shopImageUrl(handle, r.image_id) : null,
  }));
}

/** Categories and published collections whose name has every typed word. */
async function matchPlaces(tx: TenantTransaction, accountId: string, terms: string[]): Promise<Pick<Suggestions, 'categories' | 'collections'>> {
  const patterns = terms.map(likeContains);
  const categories = await tx.$queryRaw<SuggestedPlace[]>`
    SELECT id::text AS id, slug, name FROM shop_categories WHERE account_id=${accountId}::uuid AND archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM unnest(${patterns}::text[]) AS w(pattern) WHERE NOT shop_categories.name ILIKE w.pattern ESCAPE '\\')
    ORDER BY position, name LIMIT ${SUGGESTED_PLACES}`;
  const collections = await tx.$queryRaw<SuggestedPlace[]>`
    SELECT id::text AS id, slug, title AS name FROM shop_collections WHERE account_id=${accountId}::uuid AND published
      AND NOT EXISTS (SELECT 1 FROM unnest(${patterns}::text[]) AS w(pattern) WHERE NOT shop_collections.title ILIKE w.pattern ESCAPE '\\')
    ORDER BY position, title LIMIT ${SUGGESTED_PLACES}`;
  return { categories, collections };
}

/** Up to 8 products and a few categories and collections for the suggestion list; empty for a too-short query; null when there is no open shop. */
export function searchSuggestions(handle: string, query: unknown): Promise<Suggestions | null> {
  const terms = searchTerms(query);
  return withPublicShop(handle, async (tx, accountId) => {
    if (!terms.length) return { suggestions: [], categories: [], collections: [], currency: null };
    const { words, list } = await loadListSetup(tx, accountId);
    return {
      suggestions: await matchProducts(tx, accountId, handle, terms, words, !!list?.tags),
      ...await matchPlaces(tx, accountId, terms),
      currency: (await loadPricingSettings(tx, accountId))?.currency ?? null,
    };
  });
}

/** The sorts the results page offers (relevance: names starting with the first word first). */
export const SEARCH_SORTS = ['relevance', 'name', 'price_asc', 'price_desc'] as const satisfies readonly ListSort[];
export type SearchSort = (typeof SEARCH_SORTS)[number];

export interface SearchPage {
  query: string; products: PublicProduct[]; sort: SearchSort;
  /** Matching products in all, and the cursor of the next page (?after=), null on the last. */
  total: number; next: string | null;
  /** Nothing has every word: these have at least one of them. */
  similar?: true;
  /** The filters on offer for these words. */
  facets?: ListFacets;
  /** How the list is put together: as the usual lists. */
  list?: ListPage;
}

async function searchTx(tx: TenantTransaction, accountId: string, handle: string, terms: string[], wantedSort: SearchSort, after: string | null,
  wanted: ListPicks, shown: number): Promise<SearchPage> {
  if (!terms.length) return { query: '', products: [], sort: wantedSort, total: 0, next: null };
  const { list, words } = await loadListSetup(tx, accountId);
  const sort = listOff(list).includes('sort') ? 'relevance' : wantedSort;
  const every: ListFilter = { sort: 'featured', terms, synonyms: words, tagWords: !!list?.tags };
  // Decided by the words alone, so the filters and the next page look through the same products.
  const similar = terms.length > 1 && !(await countProducts(tx, accountId, every));
  const scope: ListFilter = { ...every, ...(similar && { anyTerm: true }) };
  const picks = allowedPicks(wanted, listOff(list));
  const currency = picks.min === null && picks.max === null ? null : (await loadPricingSettings(tx, accountId))?.currency ?? null;
  const filter: ListFilter = { ...scope, ...picksFilter(picks, currency), sort, ...(list?.soldOutLast && { soldOutLast: true }) };
  const page = await loadProductPage(tx, accountId, filter, after, (image) => shopImageUrl(handle, image.id), shown * SEARCH_RESULTS);
  const total = await countProducts(tx, accountId, filter);
  const facets = await facetsFor(tx, accountId, scope, list);
  return {
    query: terms.join(' '), products: page.products.map(toPublicProduct), sort, total, next: page.next, facets,
    // Said only when there is something to show for it.
    ...(similar && total > 0 && { similar: true as const }), ...(list && { list }),
  };
}

/** The results page: 24 full product cards a page (keyset, ?after=), sorted and filtered; null when there is no open shop. Cached like any shop page. */
export function searchShop(handle: string, query: unknown, options: ListPicksQuery & { sort?: unknown; after?: unknown; more?: unknown } = {}): Promise<SearchPage | null> {
  const sort = (SEARCH_SORTS as readonly unknown[]).includes(options.sort) ? options.sort as SearchSort : 'relevance';
  const after = typeof options.after === 'string' && options.after.length <= 500 ? options.after : null;
  const picks = readPicks(options), shown = readPagesShown(options.more);
  return withPublicShopData(handle, rareView(picks, after, shown) ? null : 'search', searchTx, searchTerms(query), sort, after, picks, shown);
}
