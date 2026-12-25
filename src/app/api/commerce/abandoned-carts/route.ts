// GET /api/commerce/abandoned-carts?cursor= — carts with no placed order, and those a reminder brought back, newest
//   first (agents and above). 200 { carts, next_cursor, currency }; numbers are masked for masked members.

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { listAbandonedCarts } from '@/lib/commerce/abandoned-carts';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { maskEmbeddedContact, resolvePhoneMask } from '@/lib/inbox/masking-apply';

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const page = await listAbandonedCarts(tenantOf(ctx), new URL(request.url).searchParams.get('cursor'));
    const mask = await resolvePhoneMask(tenantOf(ctx));
    return NextResponse.json(mask ? { ...page, carts: page.carts.map((c) => maskEmbeddedContact(c, true)) } : page,
      { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
