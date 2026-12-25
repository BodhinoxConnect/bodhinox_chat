// GET /api/support/help?q=<1..200 chars> - any member: { articles: [{ id, title, guide, excerpt }] },
//   the best Bodhinox help articles for the words (at most 6).
// GET /api/support/help?page=<first part of the page's address, e.g. inbox> - { articles } about that page
//   (at most 2, offered before the member types; none for a page without one).
// GET /api/support/help?id=<article id> - { article: { id, title, guide, body } }; 404 unknown.
// The articles are the product docs (src/lib/support/help-articles.json); no database read.

import { NextResponse } from 'next/server';
import { helpArticle, helpForPage, parseHelpQuery, searchHelp, type HelpArticle } from '@/lib/support/help';
import { NO_STORE, SupportError, supportErrorResponse } from '@/lib/support/support';
import { supportMember } from '@/lib/support/routes';

export const runtime = 'nodejs';

const excerpt = (body: string) => {
  const text = body.replace(/\s+/g, ' ').trim();
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
};

const row = (a: HelpArticle) => ({ id: a.id, title: a.title, guide: a.guide, excerpt: excerpt(a.body) });

export async function GET(request: Request) {
  try {
    await supportMember(request);
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    if (id !== null) {
      const article = id.length <= 200 ? helpArticle(id) : null;
      if (!article) throw new SupportError('not_found');
      return NextResponse.json({ article }, { headers: NO_STORE });
    }
    const page = url.searchParams.get('page');
    if (page !== null) return NextResponse.json({ articles: helpForPage(page).map(row) }, { headers: NO_STORE });
    const q = parseHelpQuery(url.searchParams.get('q'));
    if (!q) throw new SupportError('invalid');
    const articles = searchHelp(q, 6).map((hit) => row(hit.article));
    return NextResponse.json({ articles }, { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
