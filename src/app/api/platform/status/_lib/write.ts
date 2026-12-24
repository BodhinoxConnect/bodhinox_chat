// One console write on the status page: admin (allow-list, recent two-step check, role, CSRF, rate limit) first, then 404 unless
// the page is served in the app, then the id and the body. The public copy in this process is read again afterwards.
import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { isUuid } from '@/lib/platform/tenants';
import { statusPageMode } from '@/lib/status/config';
import { forgetPublicStatus } from '@/lib/status/public';
import type { PlatformAdmin } from '@/types/platform';

export const noStore = { 'Cache-Control': 'no-store' };
export const refuse = (code: string, status: number) => NextResponse.json({ error: code, code }, { status, headers: noStore });

export async function statusWrite<T>(request: Request, rawId: string | null, parse: (raw: unknown) => T | null,
  work: (admin: PlatformAdmin, id: string, input: T) => Promise<unknown>, status = 200): Promise<NextResponse> {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'announcements', mutation: true });
    if (statusPageMode() !== 'in_app') return refuse('not_found', 404);
    if (rawId !== null && !isUuid(rawId)) return refuse('unknown_incident', 404);
    const input = parse(await request.json().catch(() => null));
    if (!input) return refuse('invalid', 400);
    const result = await work(admin, rawId?.toLowerCase() ?? '', input);
    forgetPublicStatus();
    return NextResponse.json(result, { status, headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
