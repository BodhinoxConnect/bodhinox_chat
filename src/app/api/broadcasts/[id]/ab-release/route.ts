// POST /api/broadcasts/[id]/ab-release  { version: 'A' | 'B' }  (v1.4-m)
// A member with campaigns.send chooses the version the held back people of an A/B campaign get. The release is one guarded
// state change (lib/broadcasts/ab-winner), so two clicks, or a click racing the timer, release once.
// 404 while CAMPAIGN_AB_TEST_ENABLED is off, for a campaign outside the workspace and for one without a hold-out. 409 codes:
// sample_sending, already_released, not_active, template_unavailable, offer_ended.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { AuthError } from '@/lib/auth/errors';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { requirePlanFeature } from '@/lib/billing/feature-gate';
import { campaignAbTestEnabled } from '@/lib/broadcasts/ab-test-flag';
import { chooseAbWinner } from '@/lib/broadcasts/ab-winner';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const bodySchema = z.object({ version: z.enum(['A', 'B']) }).strict();

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    const caller = await requireRole('agent');
    const scope = tenantOf(caller);
    await requirePermission(scope, 'campaigns.send');
    const { id } = await params;
    if (!campaignAbTestEnabled() || !UUID.test(id))
      return NextResponse.json({ error: 'Campaign unavailable' }, { status: 404, headers: NO_STORE });
    await requirePlanFeature(scope, 'broadcasts');
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Choose version A or B' }, { status: 400, headers: NO_STORE });
    const released = await chooseAbWinner(scope, id, parsed.data.version);
    return NextResponse.json({ success: true, winner: parsed.data.version, released }, { headers: NO_STORE });
  } catch (error) {
    // A refusal carries its reason code, so the page can say why in the member's language.
    if (error instanceof AuthError && error.status === 409)
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409, headers: NO_STORE });
    return toErrorResponse(error);
  }
}
