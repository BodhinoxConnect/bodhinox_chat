/** Client-safe parts of the link-in-bio page rules (link-page-rules.ts holds the validators and pulls in server code). */

// linksPlus is v2.4-e1 (LINK_PAGE_V2_ENABLED with the plan key link_page_plus); links stays the default. linksBytes keeps a save
// under the table's 64 KiB check (shop_link_page_links_check), so an oversized list is a 400, not a database error.
export const LINK_PAGE_LIMITS = { bio: 280, links: 12, label: 60, url: 500, featured: 6, linksPlus: 100, linksBytes: 60000,
  // Backlog 302. A page load asks for the start of every video, hence their own cap.
  gallery: 24, galleryVideos: 6, galleryAlt: 120 } as const;

const CONTROL = /[\u0000-\u001f\u007f]/;

/** An absolute http(s) URL with a host and no credentials, as the normalised string; null for anything else (javascript:, data:, relative, user:pass@). */
export function cleanLinkUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > LINK_PAGE_LIMITS.url || CONTROL.test(raw) || /\s/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!url.hostname || url.username || url.password) return null;
  return url.toString();
}

export interface PageLink { label: string; url: string }

/** Backlog 302: a library file in the gallery; `alt` is the caption under it and what screen readers say. */
export interface GalleryItem { id: string; alt: string | null }

/** Backlog 297: the looks of the link page's buttons beside the usual outline. */
export const LINK_BUTTON_LOOKS = ['filled', 'soft', 'shadow', 'hard'] as const;
export type LinkButtonLook = (typeof LINK_BUTTON_LOOKS)[number];
export const isLinkButtonLook = (value: unknown): value is LinkButtonLook => (LINK_BUTTON_LOOKS as readonly unknown[]).includes(value);

/** What a library file of this type is in the gallery; null when it may not be there. MP4 is the one video type every phone plays. */
export const galleryKind = (contentType: string | null): 'image' | 'video' | null =>
  /^image\/(png|jpeg|webp|gif)$/.test(contentType ?? '') ? 'image' : contentType === 'video/mp4' ? 'video' : null;
