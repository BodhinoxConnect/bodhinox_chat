// GET /api/platform/plan-names (every console role: permission 'read'; 404 for everyone else and
//   without PLATFORM_DATABASE_URL) - 200 { plans: [{ id, name }] } in catalogue order. Only the plan
//   id and its name, so every role can label plans and filter the Subscribers list by plan; the full
//   catalogue (terms, prices, subscriber counts) stays behind 'plans' at GET /api/platform/plans.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformPlans } from '@/lib/platform/db';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'read' });
    const plans = (await platformPlans()).sort((a, b) => a.sort - b.sort).map(({ id, name }) => ({ id, name }));
    return NextResponse.json({ plans }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
