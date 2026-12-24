// POST /api/integrations/woocommerce/cart/<storeId> — signed cart snapshots from the WordPress plugin
// (integrations/wordpress/bodhinox-connect), server to server. 404 while WOOCOMMERCE_CART_ENABLED is off. Signed with the
// store's webhook secret, size and rate limited before any database work, and acknowledged only after the event and its
// job are committed. Status codes: src/lib/integrations/woocommerce/cart-process.ts.

import { WOO_CART_LIMITS, wooCartEnabled } from '@/lib/integrations/woocommerce/cart-config';
import { processWooCart } from '@/lib/integrations/woocommerce/cart-process';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIMIT = { limit: WOO_CART_LIMITS.ratePerMinute, windowMs: 60_000 };
const tooLarge = () => Response.json({ error: 'Payload too large' }, { status: 413 });

export async function POST(request: Request, { params }: { params: Promise<{ storeId: string }> }) {
  if (!wooCartEnabled()) return Response.json({ error: 'Not found' }, { status: 404 });
  const { storeId } = await params;
  if (!UUID.test(storeId)) return Response.json({ error: 'Unknown store' }, { status: 404 });
  const limit = await checkRateLimit(`wooCart:${storeId.toLowerCase()}`, LIMIT);
  if (!limit.success) return rateLimitResponse(limit);
  if (Number(request.headers.get('content-length')) > WOO_CART_LIMITS.maxBytes) return tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return Response.json({ error: 'Missing body' }, { status: 400 });
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    bytes += item.value.byteLength;
    if (bytes > WOO_CART_LIMITS.maxBytes) {
      await reader.cancel();
      return tooLarge();
    }
    chunks.push(item.value);
  }
  try {
    const result = await processWooCart({ storeId, rawBody: Buffer.concat(chunks).toString('utf8'), headers: request.headers });
    return Response.json(result.body, { status: result.status });
  } catch (err) {
    console.error('[woocommerce] cart processing failed', err instanceof Error ? err.name : 'unknown');
    return Response.json({ error: 'Temporarily unavailable' }, { status: 503 });
  }
}
