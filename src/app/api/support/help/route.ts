// GET /api/support/help?q=<1..200 chars> - any member: { articles: [{ id, title, guide, excerpt }] },
//   the best Bodhinox help articles for the words (at most 6).
// GET /api/support/help?id=<article id> - { article: { id, title, guide, body } }; 404 unknown.
// The articles are the product docs (src/lib/support/help-articles.json); no database read.

import { NextResponse } from 'next/server';
import { helpArticle, parseHelpQuery, searchHelp } from '@/lib/support/help';
import { NO_STORE, SupportError, supportErrorResponse } from '@/lib/support/support';
import { supportMember } from '@/lib/support/routes';

export const runtime = 'nodejs';

const excerpt = (body: string) => {
  const text = body.replace(/\s+/g, ' ').trim();
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
};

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
    const q = parseHelpQuery(url.searchParams.get('q'));
    if (!q) throw new SupportError('invalid');
    const articles = searchHelp(q, 6).map(({ article: a }) => ({ id: a.id, title: a.title, guide: a.guide, excerpt: excerpt(a.body) }));
    return NextResponse.json({ articles }, { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
