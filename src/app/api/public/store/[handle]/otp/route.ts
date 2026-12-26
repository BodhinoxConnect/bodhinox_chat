// POST /api/public/store/<handle>/otp  { phone: "+91…", cart: [{ variantId, qty }] }
// Sends a one-time code for this cart, on WhatsApp (the shop's approved authentication
// template) or by SMS (v2.3-c). 200 { challengeId, expiresAt, bySms? }; 400 invalid with
// field phone for a number that SMS codes do not reach (only Indian mobiles). Durable limits per
// IP and per number; the code itself is never stored or logged.

import { startOtp } from '@/lib/commerce/public-shop';
import { shopPost, type HandleParams } from '../../_lib/shop';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function POST(request: Request, context: HandleParams) {
  return shopPost(request, context, 'otp', (handle, body, ip) => startOtp(handle, { phone: body.phone, cart: body.cart, clientIp: ip, ref: body.ref }));
}
