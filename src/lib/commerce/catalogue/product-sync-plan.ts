/**
 * Products stay in sync (backlog 333), the pure part: what one page of the store changes here. product-sync.ts applies it.
 *
 * Two modes. 'prices' writes the price, the compare-at price and (when the owner wants it) the stock of products already here, and
 * nothing else. 'everything' also replaces name, texts, tags, brand, type, options and photos. In both, a product that is new in the
 * store arrives as a draft, our SKU never changes (WhatsApp catalogues know the variant by it), and what the owner archived is left alone.
 */
import { createHash } from 'node:crypto';
import type { ImportRow, PlannedRow, RowError } from './product-csv';
import { variantSku, type ImportRowsInput, type Platform, type SourceProduct } from './platform-import';

export const SYNC_MODES = ['prices', 'everything'] as const;
export type SyncMode = (typeof SYNC_MODES)[number];
export interface SyncChoice { mode: SyncMode; stock: boolean }

/** A digest of what this product would write. The choice is part of it, so changing the mode writes everything once more. Without stock in the choice every order in the store would otherwise count as a change. */
export function syncHash(product: SourceProduct, choice: SyncChoice, currency: string | null): string {
  const variants = choice.stock ? product.variants : product.variants.map((v) => ({ ...v, stock: null, tracked: null }));
  const what = choice.mode === 'everything' ? { ...product, variants } : variants;
  return createHash('sha256').update(JSON.stringify([1, choice.mode, choice.stock, currency, what])).digest('hex');
}

/** A variant here, as the plan needs it. */
export interface SyncTarget {
  variantId: string; productId: string; sku: string;
  /** The variant or its product is archived here. */
  archived: boolean; productArchived: boolean;
  priceMinor: number | null; compareAtMinor: number | null; track: boolean;
}

export interface KnownHere {
  /** The variant a store variant follows already. */
  bySource: ReadonlyMap<string, SyncTarget>;
  bySku: ReadonlyMap<string, SyncTarget>;
  /** The live store variant each of our variants follows. */
  followed: ReadonlyMap<string, string>;
  /** The product here of a store product that was read before. */
  home: ReadonlyMap<string, { productId: string; archived: boolean }>;
}

export interface SyncLink { sourceProductId: string; sourceVariantId: string; variantId: string | null; /** Set for a variant this page creates. */ newSku: string | null }
export interface SyncPlan {
  planned: PlannedRow[];
  /** Counts to set where nothing else changes. */
  stock: { row: number; variantId: string; stock: number }[];
  links: SyncLink[];
  /** Store variants whose variant here is archived: nothing was written, so they do not count as up to date. */
  resting: string[];
  errors: RowError[];
}

export function planSync(platform: Platform, items: readonly ImportRowsInput[], here: KnownHere, choice: SyncChoice, allowNew: boolean): SyncPlan {
  const plan: SyncPlan = { planned: [], stock: [], links: [], resting: [], errors: [] };
  const claimed = new Set<string>();
  for (const { product, rows, row } of items) {
    const sourceOf = new Map<string, string>();
    for (const v of product.variants) if (!sourceOf.has(variantSku(v))) sourceOf.set(variantSku(v), v.sourceId);
    const found = rows.flatMap((r) => {
      const source = sourceOf.get(r.sku)!;
      const free = (t: SyncTarget | undefined) => (t && (here.followed.get(t.variantId) ?? source) === source ? t : undefined);
      const bySku = here.bySku.get(r.sku);
      const target = free(here.bySource.get(source)) ?? free(bySku);
      // The SKU is in use here for another variant of the store: guessing would mix up two products.
      if ((!target && bySku) || claimed.has(target?.variantId ?? r.sku)) {
        plan.errors.push({ row, field: 'sku', code: 'sku_conflict' });
        return [];
      }
      claimed.add(target?.variantId ?? r.sku);
      return [{ r, source, target }];
    });
    const first = found.find((f) => f.target)?.target;
    const at = here.home.get(product.sourceId) ?? (first ? { productId: first.productId, archived: first.productArchived } : null);
    const home = at?.productId ?? null;
    if (!home && !allowNew) continue;
    const key = home ? `p:${home}` : `n:${platform}:${product.sourceId}`;
    const group: PlannedRow[] = [];
    const push = (r: ImportRow, kind: PlannedRow['kind'], to: string) => group.push({ row: r, kind, key: to, first: false, last: false, patch: {} });
    for (const { r, source, target } of found) {
      const link = (variantId: string | null, newSku: string | null = null) =>
        plan.links.push({ sourceProductId: product.sourceId, sourceVariantId: source, variantId, newSku });
      const compareAtMinor = r.compareAtMinor ?? null;
      const count = choice.stock ? { trackInventory: r.trackInventory, stock: r.stock } : {};
      if (target) {
        link(target.variantId);
        if (target.archived) { plan.resting.push(source); continue; }
        const base = { rowNumber: row, sku: target.sku, priceMinor: r.priceMinor, compareAtMinor, ...count };
        if (choice.mode === 'everything') push({ ...base, options: r.options }, 'update', `p:${target.productId}`);
        else if (target.priceMinor !== r.priceMinor || target.compareAtMinor !== compareAtMinor
          || (choice.stock && r.trackInventory !== undefined && r.trackInventory !== target.track)) push(base, 'update', `p:${target.productId}`);
        else if (choice.stock && r.stock !== undefined) plan.stock.push({ row, variantId: target.variantId, stock: r.stock });
      } else if (home && (choice.mode === 'prices' || at?.archived)) {
        // A new option would be on sale at once under a product the owner looks after: listed, not added.
        link(null);
      } else {
        link(null, r.sku);
        push({ ...r, rowNumber: row, compareAtMinor, stock: choice.stock ? r.stock : undefined }, 'create', key);
      }
    }
    const lead = group.find((g) => g.key === key);
    if (lead && rows[0] && (!home || choice.mode === 'everything')) {
      const { description, tags, brand, productType, imageUrls } = rows[0];
      lead.first = true;
      lead.patch = { name: product.name, description, tags, brand, productType, imageUrls };
    }
    plan.planned.push(...group);
  }
  return plan;
}
