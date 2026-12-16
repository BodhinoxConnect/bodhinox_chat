// GET /api/platform/owners?search=&cursor=&limit= (platform admins, permission 'read'; 404 for everyone
//   else and without PLATFORM_DATABASE_URL) - 200 { owners: PlatformOwnerRow[], nextCursor: string | null }.
//   One row per workspace owner, newest sign-up first, with their workspaces (ids, names, link names,
//   main/demo flags, plan, statuses, connected-channel and member counts). search matches owner name or
//   email, workspace name or link name, or an exact user / workspace id. 400 on a malformed page.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { listOwners, parseOwnerQuery } from '@/lib/platform/console-data';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request);
    const query = parseOwnerQuery(new URL(request.url).searchParams);
    if (!query) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await listOwners(query), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
