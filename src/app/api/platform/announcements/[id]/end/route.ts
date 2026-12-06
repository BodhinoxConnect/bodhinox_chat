// POST /api/platform/announcements/:id/end (super_admin: permission 'announcements'; MFA-recent,
//   CSRF-checked, rate-limited) - { reason (10..500) }: ends a scheduled or active announcement now,
//   audited 'announcement.ended'. 200 { changed, announcement } (changed false: it had already ended,
//   nothing written); 400 invalid / reason_required; 404 unknown_announcement.

import { NextResponse } from 'next/server';
import { endAnnouncement, parseEndAnnouncement } from '@/lib/platform/announcements';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'announcements', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'unknown_announcement', code: 'unknown_announcement' }, { status: 404, headers: noStore });
    const input = parseEndAnnouncement(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await endAnnouncement(admin, id.toLowerCase(), input.reason), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
