/**
 * The composer's link preview (feature 241): title, text and picture of a page a member typed a link to.
 *
 * Every request goes through crawlFetch, which refuses private and local addresses (checked again on the address it
 * really connects to), passwords in links and unusual ports, and never follows a redirect; redirects are followed here,
 * each one through crawlFetch again. Nothing is stored or logged, not even the link, and every failure is the same null,
 * so the answer says nothing about what is reachable from the server. loadPageText reads a page for the ad writer the same way.
 */
import { Resolver } from 'node:dns/promises';

import { crawlFetch, decodeHtml, extractHtml, MIN_PAGE_TEXT_CHARS, readHeadTags, type CrawlFetchOptions } from '@/lib/ai/crawler';
import { sniffWebchatFile } from '@/lib/webchat/capabilities';
import { answerLookup, type safeLookup } from '@/lib/webhooks/safe-fetch';

const MAX_REDIRECTS = 3;
const MAX_URL_CHARS = 2048;
const PAGE_MAX_BYTES = 300 * 1024;
const PICTURE_MAX_BYTES = 600 * 1024;
/** For everything together: redirects, page and picture. */
const TOTAL_MS = 5_000;
const MAX_TEXT_CHARS = 200;
const DNS_MS = 2_000;
/** Previews this process reads at the same time (each holds up to about 1 MB); one more gets no preview. */
const MAX_RUNNING = 20;
let running = 0;

export interface LinkPreview {
  /** The host the link ends at, without "www.". */
  site: string;
  title: string | null;
  description: string | null;
  /** A data: URL (PNG, JPEG or WebP), so the member's browser never contacts the site. */
  image: string | null;
}

/**
 * safeLookup for previews: the same check of every address, with DNS queries of its own that end after 2 seconds. A slow
 * dns.lookup cannot be cancelled and keeps one of the few threads that everything else in this process shares.
 */
const previewLookup: typeof safeLookup = (host, options, callback) => {
  const resolver = new Resolver({ timeout: DNS_MS, tries: 1 });
  // The resolver's own limit is for each DNS server; this one is for all of them together.
  const timer = setTimeout(() => resolver.cancel(), DNS_MS);
  void Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]).then((answers) => {
    clearTimeout(timer);
    answerLookup(answers.flatMap((answer, i) => (answer.status === 'fulfilled'
      ? answer.value.map((address) => ({ address, family: i ? 6 : 4 })) : [])), options, callback);
  });
};

async function get(start: string, deadline: number, opts: CrawlFetchOptions) {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const left = deadline - Date.now();
    if (left <= 0 || url.length > MAX_URL_CHARS) return null;
    const res = await crawlFetch(url, { ...opts, lookup: previewLookup }, left);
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

/** Of a page an ad is written from: a product page says what matters near the top. */
const AD_PAGE_CHARS = 4000;
const AD_PAGE_MAX_BYTES = 1024 * 1024;
const AD_PAGE_MS = 10_000;

/**
 * The title and the readable text of one public web page, for ads written from a link (backlog 61), through the same checks as a
 * preview; null for whatever reason it cannot be read or says too little. Somebody else's words: data for the AI, never
 * instructions. Without < and >, so the text cannot close the tags it is quoted in. Never throws.
 */
export async function loadPageText(rawUrl: string): Promise<{ title: string; text: string } | null> {
  if (running >= MAX_RUNNING) return null;
  running++;
  try {
    const page = await get(rawUrl, Date.now() + AD_PAGE_MS, { maxBytes: AD_PAGE_MAX_BYTES, accept: 'text/html,application/xhtml+xml', truncate: true });
    if (!page || !/^(text\/html|application\/xhtml\+xml)\s*(;|$)/.test(page.contentType)) return null;
    const html = decodeHtml(page.body, page.contentType);
    const { title, meta } = readHeadTags(html);
    const name = plain(meta['og:title']) ?? plain(title) ?? '';
    const text = [name, plain(meta['og:description']) ?? plain(meta.description) ?? '', extractHtml(html, page.url).text]
      .filter(Boolean).join('\n').replace(/[<>\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/[^\P{Cc}\n]/gu, ' ');
    return text.length < MIN_PAGE_TEXT_CHARS ? null : { title: name, text: [...text.slice(0, 2 * AD_PAGE_CHARS)].slice(0, AD_PAGE_CHARS).join('') };
  } catch {
    return null;
  } finally {
    running--;
  }
}

/** The preview of a web page, or null when there is none for whatever reason. Never throws. */
export async function loadLinkPreview(rawUrl: unknown): Promise<LinkPreview | null> {
  if (typeof rawUrl !== 'string' || running >= MAX_RUNNING) return null;
  const deadline = Date.now() + TOTAL_MS;
  running++;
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
  } finally {
    running--;
  }
}
