// GET /api/commerce/discounts/usage — orders that used each automatic discount, discount rule and gift rule
//   (agents and above). 200 { usage: { "<kind>:<name>" | "gift:<variant id>": orders } }.

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { loadDiscountUsage } from '@/lib/commerce/discount-usage';
import { storeErrorResponse } from '@/lib/commerce/store-settings';

export async function GET() {
  try {
    const ctx = await requireRole('agent');
    return NextResponse.json({ usage: await loadDiscountUsage(tenantOf(ctx)) }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return storeErrorResponse(error);
  }
}
