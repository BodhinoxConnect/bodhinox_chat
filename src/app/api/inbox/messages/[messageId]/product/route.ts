// GET /api/inbox/messages/[messageId]/product (v3.0-h): the catalogue product a customer message asked about, for the
// card above it. Every member who can see the chat. 404 { error: 'not_found' } while PRODUCT_INQUIRY_ENABLED is off,
// before any other work.
//   200 { product: { id, name, price_minor, currency, image_url } | null }; null: no catalogue of this workspace has it
//   400 for an id that is not a UUID; 404 unless it is a product question in a chat the caller can see (hidden and
//   deleted messages are not found)
// The answer never repeats the id Meta sent. A read: the session is checked by the proxy and requireRole.

import { NextResponse } from 'next/server';

import { NO_STORE, UUID } from '@/lib/ai/assist/http';
import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { inquiryProductFor, productInquiryEnabled } from '@/lib/commerce/product-inquiry';

type Params = { params: Promise<{ messageId: string }> };

const answer = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: NO_STORE });
const notFound = () => answer(404, { error: 'not_found' });

export async function GET(_request: Request, { params }: Params) {
  if (!productInquiryEnabled()) return notFound();
  try {
    const ctx = await requireRole('viewer');
    const { messageId } = await params;
    if (!UUID.test(messageId)) return answer(400, { error: 'invalid_request' });
    const result = await inquiryProductFor(tenantOf(ctx), messageId);
    if (result === 'not_found') return notFound();
    return answer(200, { product: result.product });
  } catch (error) {
    return toErrorResponse(error);
  }
}
