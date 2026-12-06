// GET /api/announcements - any member: the live announcements for this workspace's plan that the
//   member has not dismissed, newest first, at most 3. 200 { announcements: [{ id, title, body, link,
//   dismissible }] } (plain text; link https or null). Nothing about other workspaces or readers.

import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { workspaceAnnouncements } from '@/lib/announcements/workspace';

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    return NextResponse.json({ announcements: await workspaceAnnouncements(tenantOf(ctx)) },
      { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
