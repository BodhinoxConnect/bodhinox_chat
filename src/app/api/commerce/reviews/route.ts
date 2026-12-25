// GET /api/commerce/reviews?status=pending|published|hidden&q=<words>&rating=1..5&product=<id>&before=<cursor> — product reviews,
//   newest first (agents and above). 200 { reviews, next, products? }; 400 invalid for a value it does not know. The reviews hold the first-name initial only, never a phone number.

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { listReviews, parseReviewCursor } from '@/lib/commerce/review-data';
import { isReviewStatus } from '@/lib/commerce/reviews';
import { isUuid, storeErrorResponse, StoreError } from '@/lib/commerce/store-settings';

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const params = new URL(request.url).searchParams;
    const status = params.get('status');
    if (status !== null && status !== '' && !isReviewStatus(status)) throw new StoreError('invalid', { field: 'status' });
    const cursor = params.get('before');
    const before = cursor ? parseReviewCursor(cursor) : null;
    if (cursor && !before) throw new StoreError('invalid', { field: 'before' });
    const q = params.get('q')?.trim() ?? '';
    if (q.length > 100) throw new StoreError('invalid', { field: 'q' });
    const rating = params.get('rating');
    if (rating && !/^[1-5]$/.test(rating)) throw new StoreError('invalid', { field: 'rating' });
    const product = params.get('product');
    if (product && !isUuid(product)) throw new StoreError('invalid', { field: 'product' });
    return NextResponse.json(await listReviews(tenantOf(ctx), { status: status ? (status as 'pending') : null, before,
      q: q || null, rating: rating ? Number(rating) : null, productId: product || null }));
  } catch (error) {
    return storeErrorResponse(error);
  }
}
