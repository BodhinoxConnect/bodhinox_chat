/**
 * The composer's link preview (feature 241): title, text and picture of a page a member typed a link to.
 *
 * Every request goes through crawlFetch, which refuses private and local addresses (checked again on the address it
 * really connects to), passwords in links and unusual ports, and never follows a redirect; redirects are followed here,
 * each one through crawlFetch again. Nothing is stored or logged, not even the link, and every failure is the same null,
 * so the answer says nothing about what is reachable from the server.
 */
import { crawlFetch, decodeHtml, readHeadTags, type CrawlFetchOptions } from '@/lib/ai/crawler';
import { sniffWebchatFile } from '@/lib/webchat/capabilities';

const MAX_REDIRECTS = 3;
const MAX_URL_CHARS = 2048;
const PAGE_MAX_BYTES = 300 * 1024;
const PICTURE_MAX_BYTES = 600 * 1024;
/** For everything together: redirects, page and picture. */
const TOTAL_MS = 5_000;
const MAX_TEXT_CHARS = 200;

export interface LinkPreview {
  /** The host the link ends at, without "www.". */
  site: string;
  title: string | null;
  description: string | null;
  /** A data: URL (PNG, JPEG or WebP), so the member's browser never contacts the site. */
  image: string | null;
}

async function get(start: string, deadline: number, opts: CrawlFetchOptions) {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const left = deadline - Date.now();
    if (left <= 0 || url.length > MAX_URL_CHARS) return null;
    const res = await crawlFetch(url, opts, left);
    if (!res.ok) return null;
    if (res.status >= 300 && res.status < 400) {
      if (!res.location || !URL.canParse(res.location, url)) return null;
      url = new URL(res.location, url).href;
      continue;
    }
    return res.status >= 200 && res.status < 300 ? { url, contentType: res.contentType, body: res.body } : null;
  }
  return null;
}

/** One line of plain text: no tags, control or text-direction characters, at most 200 characters. */
function plain(value: string | undefined): string | null {
  const text = (value ?? '').slice(0, 2000)
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
  return [...text].slice(0, MAX_TEXT_CHARS).join('').trim() || null;
}

async function picture(src: string | undefined, pageUrl: string, deadline: number): Promise<string | null> {
  if (!src || !URL.canParse(src, pageUrl)) return null;
  const res = await get(new URL(src, pageUrl).href, deadline, { maxBytes: PICTURE_MAX_BYTES, accept: 'image/webp,image/png,image/jpeg' });
  const type = res && sniffWebchatFile(res.body);
  return type === 'image/png' || type === 'image/jpeg' || type === 'image/webp'
    ? `data:${type};base64,${res!.body.toString('base64')}` : null;
}

/** The preview of a web page, or null when there is none for whatever reason. Never throws. */
export async function loadLinkPreview(rawUrl: unknown): Promise<LinkPreview | null> {
  if (typeof rawUrl !== 'string') return null;
  const deadline = Date.now() + TOTAL_MS;
  try {
    const page = await get(rawUrl, deadline, { maxBytes: PAGE_MAX_BYTES, accept: 'text/html,application/xhtml+xml', truncate: true });
    if (!page || !/^(text\/html|application\/xhtml\+xml)\s*(;|$)/.test(page.contentType)) return null;
    const { title, meta } = readHeadTags(decodeHtml(page.body, page.contentType));
    return {
      site: new URL(page.url).hostname.replace(/^www\./, ''),
      title: plain(meta['og:title']) ?? plain(title),
      description: plain(meta['og:description']) ?? plain(meta.description),
      image: await picture(meta['og:image'] || meta['twitter:image'], page.url, deadline),
    };
  } catch {
    return null;
  }
}
