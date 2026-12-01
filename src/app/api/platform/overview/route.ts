// GET /api/platform/overview (platform admins only; 404 for everyone else and without
//   PLATFORM_DATABASE_URL) - 200 { overview }: workspace counts by subscription state and lifecycle,
//   sign-ups (7 and 30 days), trials and paid periods ending within 7 days, workspaces by plan and
//   connected WhatsApp numbers / Instagram accounts. Counts only.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformOverview } from '@/lib/platform/db';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request);
    return NextResponse.json({ overview: await platformOverview() }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
