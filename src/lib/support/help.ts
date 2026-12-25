// Searching the Khaga Support help articles (help-articles.json, built from the product docs).
// A small keyword ranking: words of the query matched in the title count more than in the body,
// rarer words count more, and a phrase hit adds a little. No database and no model call.

import articlesJson from './help-articles.json';
import type { HelpArticle } from './help-parse';

export type { HelpArticle } from './help-parse';

export const HELP_ARTICLES: readonly HelpArticle[] = articlesJson as HelpArticle[];
export const HELP_QUERY_MAX = 200;

const STOP = new Set(('a an and are as at be but by can do does for from how i if in into is it its me my no not of on or ' +
  'our so that the their them then there these this to was we what when where which who why will with you your').split(' '));

export function helpTokens(text: string): string[] {
  return text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w))
    // A light plural fold, so "templates" finds "template".
    .map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

interface Indexed { article: HelpArticle; title: Set<string>; body: Map<string, number>; text: string }

let index: { docs: Indexed[]; df: Map<string, number> } | null = null;

function build(articles: readonly HelpArticle[]) {
  const df = new Map<string, number>();
  const docs = articles.map((article) => {
    const body = new Map<string, number>();
    for (const w of helpTokens(article.body)) body.set(w, (body.get(w) ?? 0) + 1);
    // The troubleshooting titles share a long opening ("... what Bodhinox Connect shows: X") that says nothing about X.
    const title = new Set(helpTokens(`${article.title.split(': ').pop()} ${article.guide}`));
    for (const w of new Set([...title, ...body.keys()])) df.set(w, (df.get(w) ?? 0) + 1);
    return { article, title, body, text: `${article.title}\n${article.body}`.toLowerCase() };
  });
  return { docs, df };
}

/** score: the ranking; coverage: the share (0..1) of the query's words the article contains. */
export interface HelpHit { article: HelpArticle; score: number; coverage: number }

/** The best articles for `query`, best first (none for an empty or stop-word-only query). */
export function searchHelp(query: string, limit = 5, articles: readonly HelpArticle[] = HELP_ARTICLES): HelpHit[] {
  const words = [...new Set(helpTokens(query.slice(0, HELP_QUERY_MAX)))];
  if (!words.length) return [];
  const idx = articles === HELP_ARTICLES ? (index ??= build(articles)) : build(articles);
  const n = idx.docs.length;
  const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const hits: HelpHit[] = [];
  for (const doc of idx.docs) {
    let score = 0;
    let matched = 0;
    for (const w of words) {
      const idf = Math.log(1 + n / (idx.df.get(w) ?? n));
      const tf = doc.body.get(w) ?? 0;
      const inTitle = doc.title.has(w);
      if (!tf && !inTitle) continue;
      matched++;
      score += idf * ((inTitle ? 2.5 : 0) + (tf ? 1 + Math.log(tf) : 0));
    }
    if (!matched) continue;
    const coverage = matched / words.length;
    score *= coverage;
    if (phrase.length > 3 && doc.text.includes(phrase)) score += 2;
    hits.push({ article: doc.article, score, coverage });
  }
  return hits.sort((a, b) => b.score - a.score || a.article.id.localeCompare(b.article.id)).slice(0, Math.max(1, limit));
}

export function helpArticle(id: string): HelpArticle | null {
  const found = HELP_ARTICLES.find((a) => a.id === id);
  if (found) return found;
  // Older conversations link the troubleshooting articles by the ids they had before the rename.
  const [doc, slug = ''] = id.split('/');
  const renamed = `${doc}/${slug.replace('what-wacrm-shows', 'what-bodhinox-connect-shows').slice(0, 80)}`;
  return HELP_ARTICLES.find((a) => a.id === renamed) ?? null;
}

const FIND_YOUR_WAY = 'user-guide/find-your-way-around-the-application';
const CONTACTS = 'user-guide/set-up-contacts-team-and-a-sales-pipeline';
const AUTOMATION = ['user-guide/create-an-automation', 'user-guide/create-a-visual-flow'];

/** The articles offered before the member types, by the first part of the page's address (help.test.ts checks the ids). */
export const PAGE_HELP: Readonly<Record<string, readonly string[]>> = {
  dashboard: [FIND_YOUR_WAY, 'user-guide/connect-the-official-whatsapp-cloud-api'],
  inbox: ['agent-knowledge-base/use-ai-in-the-inbox', 'quick-reply-actions/quick-reply-media-and-actions'],
  contacts: [CONTACTS],
  pipelines: [CONTACTS],
  automation: AUTOMATION,
  automations: AUTOMATION,
  flows: ['user-guide/create-a-visual-flow', 'user-guide/create-an-automation'],
  ads: ['user-guide/click-to-whatsapp-ads'],
  agents: ['user-guide/configure-ai-agents', 'agent-knowledge-base/give-the-agent-business-knowledge'],
  appointments: ['user-guide/appointments-and-booking-pages'],
  commerce: ['user-guide/store-orders-and-payments-orders', 'user-guide/store-orders-and-payments-catalogue'],
  analytics: ['user-guide/publishing-flows-dry-runs-safer-automations-and-reports-analytics-comparisons-an'],
  settings: ['whatsapp-connection-troubleshooting/connecting-with-facebook', 'user-guide/plans-usage-privacy-and-account-plan-usage'],
  instagram: ['user-guide/instagram'],
};

/** Up to two articles about the page the member is on; none for a page without one. */
export function helpForPage(page: string): HelpArticle[] {
  const ids = Object.hasOwn(PAGE_HELP, page) ? PAGE_HELP[page] : [];
  return ids.map(helpArticle).filter((a) => a !== null);
}

/** The query in a request: trimmed, 1..HELP_QUERY_MAX characters, or null. */
export function parseHelpQuery(raw: string | null): string | null {
  const q = (raw ?? '').replace(/\s+/g, ' ').trim();
  return q.length >= 1 && q.length <= HELP_QUERY_MAX ? q : null;
}
