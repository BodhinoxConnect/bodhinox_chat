// GET /api/contacts/imports?offset=&limit= (any member; limit up to 50) — the workspace's contact imports, newest first:
// { imports: [{ id, created_at, finished_at, created_by: { id, name }, source, file_name, total, imported, updated,
//   skipped, failed, status }], total }. Counts only, never a row or a number (src/lib/contacts/import-runs.ts).

import { NextResponse } from 'next/server';

import { audienceError, tenantOf } from '@/lib/audience/http';
import { getCurrentAccount } from '@/lib/auth/account';
import { IMPORT_RUNS_MAX_LIMIT, listImportRuns } from '@/lib/contacts/import-runs';

const int = (value: string | null, fallback: number, max: number) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
};

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const query = new URL(request.url).searchParams;
    const page = await listImportRuns(tenantOf(ctx), {
      offset: int(query.get('offset'), 0, 1_000_000),
      limit: int(query.get('limit'), 25, IMPORT_RUNS_MAX_LIMIT) || 25,
    });
    return NextResponse.json(page, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    return audienceError(err);
  }
}
