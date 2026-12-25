// v3.2-a lock-out support (docs/runbooks/custom-role-lockout.md). No switch: members keep their custom role's limits while
// CUSTOM_ROLES_ENABLED is off.
// POST (super admins, 'delete_workspace'; recent authenticator, CSRF) { userId, reason: 10..500 characters } - 200
//   { changed }: the member's custom role is removed and they keep the standing role (agent or viewer) as a plain role: never
//   above agent, but it can open areas the custom role had closed. Their sessions in this workspace end; recorded in the platform trail and in the workspace's audit log. changed
//   false: they had no custom role. 404 not_member, 400 invalid.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { forgetCachedSessions } from '@/lib/auth/session-cache';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformClearCustomRole } from '@/lib/platform/db';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };
const refuse = (code: string, status: number) => NextResponse.json({ error: code, code }, { status, headers: noStore });
const schema = z.strictObject({ userId: z.uuid(), reason: z.string().trim().min(10).max(500) });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'delete_workspace', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return refuse('not_member', 404);
    const input = schema.safeParse(await request.json().catch(() => null));
    if (!input.success) return refuse('invalid', 400);
    const { userId, reason } = input.data;
    const accountId = id.toLowerCase();
    const { member, changed } = await platformClearCustomRole({ accountId, userId, adminEmail: admin.email, reason });
    if (!member) return refuse('not_member', 404);
    forgetCachedSessions({ userId, accountId });
    return NextResponse.json({ changed }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
