// PUT /api/platform/tenants/:id/subscription (platform admins only; MFA-recent, CSRF-checked,
//   rate-limited) - { plan, status, trialEndsAt, currentPeriodEnd, reason (3..500), payment: null |
//   { amountMinor, currency, paidAt, reference }, acknowledgeProviderSubscription?: boolean }. Sets the
//   workspace's plan (pinned to its current version when it changes), status, trial end and paid-until;
//   a payment records an offline payment (once: the same payment again writes nothing) and needs status
//   'active' and a future paid-until. Validated and audited (platform trail and the workspace's audit
//   log) in one database call, which also queues the downgrade clean-up when the plan whose limits apply
//   switches; provider ids are never changed. 200 { changed, after, archived: null, archiveFailed: false,
//   archiveQueued }; 400 invalid / paid_until_required (an 'active' paid plan without a provider
//   subscription needs a paid-until); 404 unknown workspace or plan; 409 provider_subscription_live (a
//   plan or status change of a workspace billed by the provider, unless acknowledgeProviderSubscription).

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { changeSubscription, parseSubscriptionChange } from '@/lib/platform/subscription';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'subscriptions', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });
    const change = parseSubscriptionChange(await request.json().catch(() => null));
    if (!change) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await changeSubscription(admin, id.toLowerCase(), change), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
