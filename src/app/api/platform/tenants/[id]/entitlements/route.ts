// GET /api/platform/tenants/:id/entitlements (platform admins, permission 'read') - the plan the
//   workspace resolves to, and per feature and limit the plan value, a platform admin's override and
//   the effective value, with current usage: PlatformEntitlements (src/types/platform.ts).
// PUT (permission 'entitlements', super_admin only; MFA-recent, CSRF-checked, rate-limited) -
//   { features: { key: boolean }, limits: { key: integer >= 0 | null (unlimited) }, expiresAt: ISO | null,
//   reason (3..500) }. Replaces the whole override set (two empty objects remove it); keys are checked
//   against the plan catalogue in SQL. Validated and audited (platform trail and the workspace's audit
//   log) in one database call, which also queues the downgrade clean-up when the live limits change
//   (and again for the end date); the worker archives beyond the limits, never deletes. 200
//   PlatformEntitlementsChange (archived: null, archiveFailed: false, archiveQueued); 400 invalid; 404 unknown workspace.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { getWorkspaceEntitlements, parseEntitlementOverrides, setWorkspaceEntitlements } from '@/lib/platform/entitlements';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };
const notFound = () => NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requirePlatformAdmin(request);
    const { id } = await params;
    if (!isUuid(id)) return notFound();
    const view = await getWorkspaceEntitlements(id.toLowerCase());
    return view ? NextResponse.json(view, { headers: noStore }) : notFound();
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'entitlements', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return notFound();
    const change = parseEntitlementOverrides(await request.json().catch(() => null));
    if (!change) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    const result = await setWorkspaceEntitlements(admin, id.toLowerCase(), change);
    return result ? NextResponse.json(result, { headers: noStore }) : notFound();
  } catch (error) {
    return platformErrorResponse(error);
  }
}
