/**
 * A product's video: an https mp4 or webm file the shop plays itself, or a YouTube or Vimeo page it links to (the pages of a shop may not
 * put another site's player inside them). The same checks as the video section of the store builder. Pure: the form and the shop use it.
 */
import { isYoutube, videoFile, youtubeId } from '../shop-sections';

export type ProductVideo = { kind: 'file'; url: string } | { kind: 'youtube' | 'vimeo'; url: string };

const VIMEO_HOSTS = ['vimeo.com', 'www.vimeo.com', 'player.vimeo.com'];

/** What the address is, or null for one a product cannot take. */
export function productVideo(value: unknown): ProductVideo | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (isYoutube(value)) return youtubeId(value) ? { kind: 'youtube', url: value } : null;
  if (VIMEO_HOSTS.includes(parsed.hostname)) return /^\/(?:video\/)?\d{1,12}(?:\/[a-z0-9]+)?\/?$/i.test(parsed.pathname) ? { kind: 'vimeo', url: value } : null;
  return videoFile(value) && /\.(?:mp4|webm)$/i.test(parsed.pathname) ? { kind: 'file', url: value } : null;
}
