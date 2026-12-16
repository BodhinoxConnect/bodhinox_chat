// POST /api/platform/tenants/:id/trial (permission 'subscriptions'; MFA-recent, CSRF-checked, rate-limited) -
//   { days: 7 | 14, reason (10..500), trialEndsAt: the trial end the admin saw (ISO) }. Adds the days to a trial that
//   is not billed by the payment provider, from its end (or from now when it already ended), through the same
//   validated call as a manual subscription change (audited in the platform trail and the workspace's audit log).
//   200 { changed, after }; 400 invalid / reason_required / invalid_duration; 404 unknown workspace;
//   409 trial_not_extendable (no trial, or billed by the provider) / stale_version (the trial end changed since).

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { extendTrial, parseTrialExtension } from '@/lib/platform/subscription';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'subscriptions', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });
    const input = parseTrialExtension(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await extendTrial(admin, id.toLowerCase(), input), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
