// GET /api/analytics/spend?preset=&from=&to=[&detail=countries|numbers]
// What the workspace's WhatsApp messages cost at Meta (backlog 321, behind WHATSAPP_SPEND_REPORT_ENABLED; 404 while it is off): by month,
// country, category and number, or with `detail` one line per day for the download. Meta's approximate figures, never an invoice.
// Owners and admins; a custom role needs Manage in Reports and in Billing. The tables' RLS hides the figures from every other role too.

import { NextResponse } from 'next/server';

import { analyticsReport } from '@/lib/analytics/http';
import { whatsappSpendReportEnabled } from '@/lib/analytics/spend-config';
import { spendDetail, spendReport } from '@/lib/analytics/whatsapp-spend';

export async function GET(request: Request) {
  if (!whatsappSpendReportEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return analyticsReport(request, 'admin', async ({ tx, accountId, range, params, role }) => {
    const detail = params.get('detail');
    return detail === null ? { spend: await spendReport(tx, accountId, range, role) } : { rows: await spendDetail(tx, accountId, range, detail) };
  }, undefined, 'billing');
}
