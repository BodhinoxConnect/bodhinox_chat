// POST /api/platform/tenants/export (any console role: permission 'read'; MFA-recent, CSRF-checked, and limited to
//   5 exports per admin per 10 minutes) - body { search?, state?, plan? } (the Subscribers list's filters). 200
//   text/csv: workspace name and id, owner name and email, plan, subscription state and status, dates, and channel
//   and member counts only, newest first, at most 10,000 rows (X-Export-Truncated: 1 when cut). Every cell is
//   formula-safe. Each export is recorded in the platform audit trail before the file is returned. 400 invalid;
//   429 rate_limited.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { exportTenants, parseExportFilters } from '@/lib/platform/tenant-export';

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'read', mutation: true });
    const filters = parseExportFilters(await request.json().catch(() => null));
    if (!filters) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
    const file = await exportTenants(admin, filters, request);
    const day = new Date().toISOString().slice(0, 10);
    return new NextResponse(file.csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="bodhinox-subscribers-${day}.csv"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Export-Truncated': file.truncated ? '1' : '0',
      },
    });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
