// Product reviews from a CSV file (backlog 335, behind REVIEW_TOOLS_ENABLED). Admins.
// GET: 200 { available: true, files: [{ id, imported_at, pending }] }, the files with reviews that still wait for approval; with the switch
//   off { available: false }.
// POST (body: the CSV text, up to 1 MB and 1,000 rows): the good rows are added as pending reviews, the others are listed.
//   200 { result: { import_id, added, duplicates, skipped, errors: [{ row, field, code }] } }; 400 { code } for a file that cannot be read,
//   { code: 'invalid', field: 'columns' } without a product, stars or date column; 413 too large; 404 with the switch off.
export const runtime = 'nodejs';

import { CatalogueError } from '@/lib/commerce/catalogue/products';
import { importReviews, listReviewImports } from '@/lib/commerce/review-import';
import { REVIEW_IMPORT_LIMITS, reviewToolsEnabled } from '@/lib/commerce/reviews';
import { catalogueErrorResponse, json, mutationLimit, readCsvBody, staffCaller } from '../../shop/_lib/http';

export async function GET(request: Request) {
  try {
    const caller = await staffCaller(request, { min: 'admin' });
    return json(reviewToolsEnabled() ? { available: true, files: await listReviewImports(caller.tenant) } : { available: false });
  } catch (error) {
    return catalogueErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const caller = await staffCaller(request, { min: 'admin', mutation: true });
    if (!reviewToolsEnabled()) throw new CatalogueError('not_found');
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const csv = await readCsvBody(request, REVIEW_IMPORT_LIMITS.bytes);
    return json({ result: await importReviews({ ...caller.tenant, userId: caller.userId }, csv) });
  } catch (error) {
    return catalogueErrorResponse(error);
  }
}
