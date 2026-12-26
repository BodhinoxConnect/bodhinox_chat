// POST /api/voice/wallet/topups { rupees } — an owner or admin with the 'settings.billing' permission adds money to the calling balance (ca3-a).
//   201 { order_id, amount, key_id, prefill: { name, email }, notes }: what Razorpay's payment window needs. amount is in paise with GST;
//   the window sends notes back to Razorpay as they are. key_id is Razorpay's public key.
// Nothing is credited here, or by the window's own success callback: only Razorpay's signed webhook credits (src/lib/billing/voice-topups.ts).
// 404 while the calling balance is off or has no price.
import { startTopup } from '@/lib/billing/voice-topups';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { voiceWalletEnabled } from '@/lib/voice/flag';
import { json, notFound, voiceRoute } from '../../_lib/guard';

const LIMIT = { limit: 10, windowMs: 60_000 };

export async function POST(request: Request): Promise<Response> {
  if (!voiceWalletEnabled()) return notFound();
  return voiceRoute(request, { role: 'admin', permission: 'settings.billing', limit: { name: 'topups', rule: LIMIT } }, async (member) => {
    const limit = await checkRateLimit(`voiceTopups:${member.accountId}`, LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { rupees?: unknown } | null;
    const order = await startTopup(member, body?.rupees);
    return json({ order_id: order.orderId, amount: order.amountMinor, key_id: order.keyId, prefill: order.prefill, notes: order.notes }, 201);
  });
}
