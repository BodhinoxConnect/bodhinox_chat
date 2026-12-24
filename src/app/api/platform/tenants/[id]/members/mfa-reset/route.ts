// v1.4-q, behind MFA_TEAM_ENFORCEMENT_ENABLED (404 when off, before the session is read).
// POST (super admins, 'delete_workspace'; recent authenticator, CSRF) { userId, reason: 10..500 characters } - 200
//   { changed }: break-glass for a member who lost their second step. Their two-step login is removed and every
//   session of theirs ends; recorded in the platform trail and in the workspace's audit log. changed false: they had
//   none. 404 not_member, 400 invalid.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { mfaTeamEnforcementEnabled } from '@/lib/auth/mfa-config';
import { forgetCachedSessions } from '@/lib/auth/session-cache';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformResetMemberMfa } from '@/lib/platform/db';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };
const refuse = (code: string, status: number) => NextResponse.json({ error: code, code }, { status, headers: noStore });
const schema = z.strictObject({ userId: z.uuid(), reason: z.string().trim().min(10).max(500) });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!mfaTeamEnforcementEnabled()) return refuse('not_found', 404);
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'delete_workspace', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return refuse('not_member', 404);
    const input = schema.safeParse(await request.json().catch(() => null));
    if (!input.success) return refuse('invalid', 400);
    const { userId, reason } = input.data;
    const { member, changed } = await platformResetMemberMfa({ accountId: id.toLowerCase(), userId, adminEmail: admin.email, reason });
    if (!member) return refuse('not_member', 404);
    forgetCachedSessions({ userId });
    return NextResponse.json({ changed }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
