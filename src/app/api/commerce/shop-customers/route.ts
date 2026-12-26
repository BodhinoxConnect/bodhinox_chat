// GET /api/commerce/shop-customers?q=&sort=recent|spent|orders&cursor= — contacts with orders (agents and above).
//   200 { customers, next_cursor, currency }; numbers are masked, and searchable only by their last digits, for masked members.

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { listShopCustomers, parseCustomerQuery } from '@/lib/commerce/shop-customers';
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import { maskEmbeddedContact, resolvePhoneMask } from '@/lib/inbox/masking-apply';

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('agent');
    const query = parseCustomerQuery(new URL(request.url).searchParams);
    const mask = await resolvePhoneMask(tenantOf(ctx));
    const page = await listShopCustomers(tenantOf(ctx), query, mask);
    return NextResponse.json(mask ? { ...page, customers: page.customers.map((c) => maskEmbeddedContact(c, true)) } : page,
      { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
