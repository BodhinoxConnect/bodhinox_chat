/**
 * The store builder's unsaved changes, kept in this browser in case the tab closes before they reach the draft. One copy at most, of the
 * shop edited last; removed once everything is saved, and on sign-out.
 */
import type { ShopDocument } from './shop-sections';

const KEY = 'bodhinox-store-unsaved';
export interface DraftCopy {
  shop: string;
  /** The draft the changes were made on. */
  version: number;
  doc: ShopDocument;
}

/** After sign-out the page that is still open keeps nothing any more. */
let closed = false;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** The copy of this shop, when it has the shape of a document; its values are checked when they are used. */
export function readDraftCopy(shop: string): DraftCopy | null {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (!isObject(kept) || kept.shop !== shop || !Number.isInteger(kept.version) || !isObject(kept.doc)) return null;
    const { template, theme, sections, menu, footer, pages, policies } = kept.doc;
    if (typeof template !== 'string' || !Array.isArray(sections) || !Array.isArray(menu) || ![theme, footer, pages, policies].every(isObject)) return null;
    return { shop, version: kept.version as number, doc: kept.doc as unknown as ShopDocument };
  } catch { return null; }
}

export function writeDraftCopy(copy: DraftCopy): void {
  if (closed) return;
  try { localStorage.setItem(KEY, JSON.stringify(copy)); } catch { /* a browser that keeps nothing, or is full */ }
}

/** The copy of another shop stays. */
export function removeDraftCopy(shop: string): void {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (isObject(kept) && kept.shop === shop) localStorage.removeItem(KEY);
  } catch { /* nothing kept */ }
}

export function forgetDraftCopies(): void {
  closed = true;
  try { localStorage.removeItem(KEY); } catch { /* nothing kept */ }
}
