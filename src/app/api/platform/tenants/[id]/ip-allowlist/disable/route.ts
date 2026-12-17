// v1.4-s, behind IP_ALLOWLIST_ENABLED (404 when off, before the session is read).
// POST (super admins, 'delete_workspace'; recent authenticator, CSRF) { reason: 10..500 characters } - 200 { changed }:
//   break-glass for a workspace locked out by its own list of allowed addresses. The list is turned off and its entries
//   stay; recorded in the platform trail and in the workspace's audit log. changed false: it was already off.
//   404 unknown workspace, 400 invalid.
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { forgetIpAllowlist } from '@/lib/auth/ip-allowlist';
import { ipAllowlistEnabled } from '@/lib/auth/ip-allowlist-config';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformDisableIpAllowlist } from '@/lib/platform/db';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };
const refuse = (code: string, status: number) => NextResponse.json({ error: code, code }, { status, headers: noStore });
const schema = z.strictObject({ reason: z.string().trim().min(10).max(500) });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!ipAllowlistEnabled()) return refuse('not_found', 404);
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'delete_workspace', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return refuse('not_found', 404);
    const input = schema.safeParse(await request.json().catch(() => null));
    if (!input.success) return refuse('invalid', 400);
    const accountId = id.toLowerCase();
    const { changed } = await platformDisableIpAllowlist({ accountId, adminEmail: admin.email, reason: input.data.reason });
    forgetIpAllowlist(accountId);
    return NextResponse.json({ changed }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
