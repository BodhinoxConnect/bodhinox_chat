// /api/broadcasts/[id]/numbers (backlog 74, agent+ with campaigns.send), for a campaign with several numbers, and with
// CAMPAIGN_MULTI_NUMBER_ENABLED for every one that still has people to send to:
//   GET   how many people each number has and how many wait, and the numbers this member may move them to; empty for any other campaign
//   POST  { from, to }: "Send the remaining people of this number from ..."; the client resumes the campaign afterwards

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { AuthError } from '@/lib/auth/errors';
import { requirePermission } from '@/lib/auth/permissions';
import { moveCampaignNumber, readCampaignNumbers } from '@/lib/broadcasts/number-choice';

const uuid = z.string().uuid().transform((value) => value.toLowerCase());
const bodySchema = z.object({ from: uuid, to: uuid }).strict();
const headers = { 'Cache-Control': 'private, no-store' };

async function open(params: Promise<{ id: string }>) {
  const ctx = await requireRole('agent');
  await requirePermission(tenantOf(ctx), 'campaigns.send');
  const id = uuid.safeParse((await params).id);
  return { scope: tenantOf(ctx), id: id.success ? id.data : null };
}
const notFound = () => NextResponse.json({ error: 'Broadcast unavailable' }, { status: 404, headers });

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { scope, id } = await open(params);
    const view = id && await readCampaignNumbers(scope, id);
    return view ? NextResponse.json(view, { headers }) : notFound();
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { scope, id } = await open(params);
    if (!id) return notFound();
    const body = bodySchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return NextResponse.json({ error: 'Choose a number' }, { status: 400, headers });
    return NextResponse.json(await moveCampaignNumber(scope, id, body.data.from, body.data.to), { headers });
  } catch (error) {
    if (error instanceof AuthError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers });
    return toErrorResponse(error);
  }
}
