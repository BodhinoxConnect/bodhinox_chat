// GET /api/account/mobile-config (any member) — what the phone app may show this member:
//   200 { min_version: 'x.y.z' | '' (no minimum), features: { <name>: boolean } }.
// Read only; the names and their checks are in src/lib/platform/mobile-config.ts.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { mobileConfig } from '@/lib/platform/mobile-config';

export async function GET() {
  try {
    const { accountId, userId, role, customRole } = await getCurrentAccount();
    return NextResponse.json(await mobileConfig({ accountId, userId, role, customRole }), { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
