// One workspace's prepaid calling balance (permission 'billing'; MFA-recent). Money is whole paise, without GST.
// GET - 200 { walletOn, balancePaise, heldPaise, openHolds, dailyCapPaise, monthlyCapPaise, matches, entries, topups }, newest 50 each. The
//   top-ups carry Razorpay's order and payment ids, so that staff find them in Razorpay's dashboard. 404 unknown_account.
// POST (CSRF-checked, rate-limited, audited in both trails) - { action, reason (10..500), ... }:
//   'credit' | 'correction' { paise, requestId }, 'refund' { paise (whole rupees), topupId, requestId }: 200 { changed, balancePaise }. The same
//     requestId again books nothing and answers changed: false. A refund only lowers the balance; staff pay the money back at Razorpay.
//   'check' { topupId }: asks Razorpay again and adds what was really paid. 200 { result }.
//   400 invalid / reason_required / invalid_wallet_entry; 404 unknown_account / unknown_topup; 409 wallet_request_reused /
//   wallet_refund_too_high / wallet_balance_too_low; 502 provider_rejected / provider_unavailable; 503 not_configured.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { isUuid } from '@/lib/platform/tenants';
import { changeVoiceWallet, loadVoiceWallet } from '@/lib/platform/voice-wallet';

const noStore = { 'Cache-Control': 'no-store' };
const notFound = () => NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requirePlatformAdmin(request, { permission: 'billing' });
    const { id } = await params;
    if (!isUuid(id)) return notFound();
    return NextResponse.json(await loadVoiceWallet(id.toLowerCase()), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'billing', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return notFound();
    return NextResponse.json(await changeVoiceWallet(admin, id.toLowerCase(), await request.json().catch(() => null)), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
