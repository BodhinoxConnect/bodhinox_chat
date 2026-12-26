// POST /api/commerce/reviews/import/<id>/publish (admins) — publish the reviews of one imported file that still wait for approval.
//   200 { published }; 404 for another workspace's file, or with REVIEW_TOOLS_ENABLED off.
export const runtime = 'nodejs';

import { CatalogueError } from '@/lib/commerce/catalogue/products';
import { publishReviewImport } from '@/lib/commerce/review-import';
import { reviewToolsEnabled } from '@/lib/commerce/reviews';
import { revalidateShop } from '@/lib/commerce/shop-cache';
import { catalogueErrorResponse, json, mutationLimit, staffCaller, type IdContext } from '../../../../shop/_lib/http';

export async function POST(request: Request, context: IdContext) {
  try {
    const { id } = await context.params;
    const caller = await staffCaller(request, { min: 'admin', mutation: true });
    if (!reviewToolsEnabled()) throw new CatalogueError('not_found');
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const published = await publishReviewImport({ ...caller.tenant, userId: caller.userId }, id);
    if (published) revalidateShop(caller.accountId);
    return json({ published });
  } catch (error) {
    return catalogueErrorResponse(error);
  }
}
