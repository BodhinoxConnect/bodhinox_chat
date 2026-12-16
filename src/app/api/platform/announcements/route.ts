// GET /api/platform/announcements (super_admin: permission 'announcements'; 404 for everyone else and
//   without PLATFORM_DATABASE_URL) - 200 { announcements }: newest first, at most 100, each with its
//   status (scheduled, active, ended).
// POST /api/platform/announcements (same, MFA-recent, CSRF-checked, rate-limited) - { title (<= 80),
//   body? (<= 300, plain text), link? (https only), audience: 'all' | plan ids, startsAt? (default now),
//   endsAt, dismissible, reason (10..500) }: creates the announcement, audited 'announcement.created'.
//   201 { announcement }; 400 invalid / invalid_announcement / reason_required; 404 unknown_plan.

import { NextResponse } from 'next/server';
import { createAnnouncement, listAnnouncements, parseAnnouncementInput } from '@/lib/platform/announcements';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'announcements' });
    return NextResponse.json({ announcements: await listAnnouncements() }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'announcements', mutation: true });
    const input = parseAnnouncementInput(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json({ announcement: await createAnnouncement(admin, input) }, { status: 201, headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
