// GET /api/announcements - any member: the live announcements for this workspace's plan that the
//   member has not dismissed, newest first, at most 3. 200 { announcements: [{ id, title, body, link,
//   dismissible }] } (plain text; link https or null). Nothing about other workspaces or readers.
//   v1.4-n: while the status page is served in the app, also incident: { title, impact, url } | null, the worst open one.

import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { workspaceAnnouncements } from '@/lib/announcements/workspace';
import { statusPageMode } from '@/lib/status/config';
import { bannerIncident } from '@/lib/status/public';

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const announcements = await workspaceAnnouncements(tenantOf(ctx));
    return NextResponse.json(statusPageMode() === 'in_app' ? { announcements, incident: await bannerIncident().catch(() => null) } : { announcements },
      { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
