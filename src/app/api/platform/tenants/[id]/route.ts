// GET /api/platform/tenants/:id (platform admins only) - 200 { tenant }: subscription, lifecycle,
//   members by role, stored usage, open reconciliation items, recent support grants and the deletion
//   order (if any); 404 unknown.
// DELETE /api/platform/tenants/:id ('delete_workspace': super admins only; MFA-recent, CSRF-checked,
//   rate-limited) - { confirmName (the exact current name), reason (10..1000), mfaCode (authenticator
//   or recovery code) }. Orders the workspace permanently deleted: it closes at once and the purge job
//   is queued in the same database call. 200 { created } (false when already ordered); 400 invalid /
//   name_mismatch / reason_required; 401 mfa_required / mfa_invalid; 404 unknown; 409 demo_workspace /
//   own_workspace / live_subscription; 429 rate_limited.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { orderWorkspaceDeletion, parseDeleteWorkspace } from '@/lib/platform/deletion';
import { getTenant, isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requirePlatformAdmin(request);
    const tenant = await getTenant((await params).id);
    if (!tenant) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });
    return NextResponse.json({ tenant }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'delete_workspace', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });
    const input = parseDeleteWorkspace(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await orderWorkspaceDeletion(admin, id.toLowerCase(), input), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
