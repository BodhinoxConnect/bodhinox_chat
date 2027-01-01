/**
 * Store plan Phase 8, batch 6: the link-in-bio page's rules. Pure: what an admin may save (a short bio, a capped list of
 * links with plain http(s) URLs, a few featured products) and what a visitor is shown.
 */
import { cleanLinkUrl, isLinkButtonLook, LINK_PAGE_LIMITS, type GalleryItem, type LinkButtonLook, type PageLink } from './link-page-limits';
import { parseListingArt, type ListingArt } from './catalogue/listing-art';
import { CatalogueError, has } from './catalogue/products';
import { normaliseHandle } from './shop-templates';
import { StoreError } from './store-settings';

export { cleanLinkUrl, LINK_PAGE_LIMITS, type GalleryItem, type PageLink };

const CONTROL = /[\u0000-\u001f\u007f]/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface LinkPageInput { enabled: boolean; bio: string | null; links: PageLink[]; featuredProductIds: string[];
  /** fix-h: the address a workspace without one claims with this save. */
  handle?: string;
  /** Backlog 307: the page's own search and sharing title, description and picture. Only what the body names; the rest keeps its value. */
  listing?: Partial<ListingArt>;
  /** Backlog 302: the whole gallery in its order, only when the body names it. */
  gallery?: GalleryItem[];
  /** Backlog 297: the button look (null: the outline) the library id of the video behind the page, and whether phones play it too, only when the body names it. */
  design?: { buttons: LinkButtonLook | null; video: string | null; phones: boolean } }

/** A refusal of the shared listing rules as this API's own 400. */
export const listingRefusal = (error: unknown): unknown => (error instanceof CatalogueError ? new StoreError('invalid', { field: error.field }) : error);

function parseListing(b: Record<string, unknown>): Partial<ListingArt> | undefined {
  const named = (['image', 'seo_title', 'seo_description'] as const).filter((key) => has(b, key));
  if (!named.length) return undefined;
  try {
    const art = parseListingArt(b);
    return Object.fromEntries(named.map((key) => [key, art[key]]));
  } catch (error) { throw listingRefusal(error); }
}

function parseGallery(value: unknown): GalleryItem[] {
  if (!Array.isArray(value) || value.length > LINK_PAGE_LIMITS.gallery) throw new StoreError('invalid', { field: 'gallery' });
  const seen = new Set<string>();
  return value.map((entry, i) => {
    const e = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const id = typeof e.id === 'string' && UUID.test(e.id) ? e.id.toLowerCase() : null;
    if (!id || seen.has(id)) throw new StoreError('invalid', { field: `gallery.${i}.id` });
    seen.add(id);
    if (e.alt !== undefined && e.alt !== null && typeof e.alt !== 'string') throw new StoreError('invalid', { field: `gallery.${i}.alt` });
    const alt = (e.alt ?? '').replace(/\s+/g, ' ').trim();
    // Half a surrogate pair cannot be stored as jsonb.
    if (alt.length > LINK_PAGE_LIMITS.galleryAlt || CONTROL.test(alt) || /\p{Cs}/u.test(alt)) throw new StoreError('invalid', { field: `gallery.${i}.alt` });
    return { id, alt: alt || null };
  });
}

function parseDesign(value: unknown): LinkPageInput['design'] {
  const { buttons = null, video = null, phones = false } = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  if (buttons !== null && !isLinkButtonLook(buttons)) throw new StoreError('invalid', { field: 'design.buttons' });
  if (video !== null && !(typeof video === 'string' && UUID.test(video))) throw new StoreError('invalid', { field: 'design.video' });
  if (typeof phones !== 'boolean') throw new StoreError('invalid', { field: 'design.phones' });
  return { buttons, video: video && video.toLowerCase(), phones: video !== null && phones };
}

/** What the stored gallery reads back as: anything that no longer passes is dropped. */
export function readStoredGallery(value: unknown): GalleryItem[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, LINK_PAGE_LIMITS.gallery).flatMap((e: { id?: unknown; alt?: unknown } | null) =>
    (typeof e?.id === 'string' && UUID.test(e.id) ? [{ id: e.id, alt: typeof e.alt === 'string' ? e.alt : null }] : []));
}

/**
 * v2.4-e1, maxLinks: 12, or 100 while LINK_PAGE_V2_ENABLED is on (the plan check is in saveLinkPage).
 * fix-h, handle: read the address field (only while that switch is on; ignored otherwise).
 * Backlog 302, gallery: read the gallery (only while LINK_PAGE_GALLERY_ENABLED is on; ignored otherwise).
 * Backlog 297, design: read the button look and the video (only while PAGE_DESIGN_ENABLED is on; ignored otherwise).
 */
export interface LinkPageParseOptions { maxLinks: number; handle?: boolean; gallery?: boolean; design?: boolean }

const DEFAULT_PARSE: LinkPageParseOptions = { maxLinks: LINK_PAGE_LIMITS.links };

export function parseLinkPage(body: unknown, options: LinkPageParseOptions = DEFAULT_PARSE): LinkPageInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StoreError('invalid');
  const b = body as Record<string, unknown>;
  if (typeof b.enabled !== 'boolean') throw new StoreError('invalid', { field: 'enabled' });
  let bio: string | null = null;
  if (b.bio !== null && b.bio !== undefined && b.bio !== '') {
    if (typeof b.bio !== 'string') throw new StoreError('invalid', { field: 'bio' });
    bio = b.bio.trim();
    if (!bio || bio.length > LINK_PAGE_LIMITS.bio || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(bio)) throw new StoreError('invalid', { field: 'bio' });
  }
  if (!Array.isArray(b.links) || b.links.length > options.maxLinks) throw new StoreError('invalid', { field: 'links' });
  const links = b.links.map((entry, i): PageLink => {
    const e = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const label = typeof e.label === 'string' ? e.label.trim() : '';
    const url = cleanLinkUrl(e.url);
    if (!label || label.length > LINK_PAGE_LIMITS.label || CONTROL.test(label)) throw new StoreError('invalid', { field: `links.${i}.label` });
    if (!url) throw new StoreError('invalid', { field: `links.${i}.url` });
    return { label, url };
  });
  // Labels in Devanagari or Korean and percent-encoded addresses can be several bytes a character: keep under the table's check.
  if (Buffer.byteLength(JSON.stringify(links)) > LINK_PAGE_LIMITS.linksBytes) throw new StoreError('invalid', { field: 'links' });
  if (!Array.isArray(b.featured_product_ids) || b.featured_product_ids.length > LINK_PAGE_LIMITS.featured) throw new StoreError('invalid', { field: 'featured_product_ids' });
  const featured = b.featured_product_ids.map((id) => {
    if (typeof id !== 'string' || !UUID.test(id)) throw new StoreError('invalid', { field: 'featured_product_ids' });
    return id.toLowerCase();
  });
  const listing = parseListing(b);
  const input: LinkPageInput = { enabled: b.enabled, bio, links, featuredProductIds: [...new Set(featured)], ...(listing && { listing }) };
  if (options.gallery && b.gallery !== undefined) input.gallery = parseGallery(b.gallery);
  if (options.design && b.design !== undefined) input.design = parseDesign(b.design);
  if (options.handle && b.handle !== undefined && b.handle !== null && b.handle !== '') {
    const handle = normaliseHandle(b.handle);
    if (!handle) throw new StoreError('invalid_handle', { field: 'handle' });
    input.handle = handle;
  }
  return input;
}

/** What the stored JSON reads back as: anything that no longer passes is dropped, never shown. At most `max` entries are read. */
export function readStoredLinks(value: unknown, max: number = LINK_PAGE_LIMITS.links): PageLink[] {
  if (!Array.isArray(value)) return [];
  const out: PageLink[] = [];
  for (const entry of value.slice(0, max)) {
    const e = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const url = cleanLinkUrl(e.url);
    if (url && typeof e.label === 'string' && e.label.trim()) out.push({ label: e.label.trim().slice(0, LINK_PAGE_LIMITS.label), url });
  }
  return out;
}
