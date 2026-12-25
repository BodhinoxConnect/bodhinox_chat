// GET /api/account/incoming-hooks/<id>/receipts?page= (v1.2-d, admins only): what happened to each post, newest
// first. Status, reason, time and contact id only: the posted body is never stored and its mapped values never leave
// the worker.

import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { withTenant } from '@/lib/db/tenant';
import { incomingHooksEnabled, RECEIPTS_PAGE_SIZE } from '@/lib/integrations/incoming-hooks/config';
import { hookError, hookNotFound, noStore } from '@/lib/integrations/incoming-hooks/http';
import { isUuid, listReceipts } from '@/lib/integrations/incoming-hooks/store';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!incomingHooksEnabled()) return hookNotFound();
  try {
    const ctx = await requireRole('admin');
    const { id } = await params;
    if (!isUuid(id)) return hookNotFound();
    const asked = Number(new URL(request.url).searchParams.get('page') ?? 1);
    const page = Number.isInteger(asked) && asked >= 1 && asked <= 10_000 ? asked : 1;
    const result = await withTenant(tenantOf(ctx), (tx) => listReceipts(tx, ctx.accountId, id, page));
    return result ? NextResponse.json({ ...result, page, page_size: RECEIPTS_PAGE_SIZE }, { headers: noStore }) : hookNotFound();
  } catch (err) {
    return hookError(err);
  }
}
