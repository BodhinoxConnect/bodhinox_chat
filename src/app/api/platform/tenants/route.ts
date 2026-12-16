// GET /api/platform/tenants?search=&state=&plan=&cursor=&limit= (platform admins only; 404 for everyone
//   else and without PLATFORM_DATABASE_URL) - 200 { tenants, nextCursor }. The Subscribers table: ids,
//   names, link name, owner name and email, plan, subscription state and dates, lifecycle, member and
//   connected-channel counts, newest member sign-in and stored usage counters only. state is a
//   subscription state (paid, trial, past_due, billing_suspended, cancelled, free, legacy = no subscription row) or admin_suspended /
//   closing; plan is the plan the workspace resolves to. 400 on a malformed filter or page.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { listTenants, parsePageQuery, parseTenantFilters } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request);
    const params = new URL(request.url).searchParams;
    const page = parsePageQuery(params);
    const filters = parseTenantFilters(params);
    if (!page || !filters) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    return NextResponse.json(await listTenants({ search: params.get('search'), ...page, ...filters }), { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
