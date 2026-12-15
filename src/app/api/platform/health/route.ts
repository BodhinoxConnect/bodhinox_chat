// GET /api/platform/health?dismissed=1 (platform admins only) - 200 { integrations, backlog, failedJobs, unroutableWebhooks, slowQueries, sharedKeyCheck }:
//   per-workspace attention counts from stored status columns, failed/overdue jobs and unprocessed
//   webhook receipts, WhatsApp webhook entries no workspace took, the slowest database statement
//   shapes of the last 7 days (literals replaced by ?, never values). Counts and ids only; no provider calls. A workspace whose commerce Razorpay key
//   equals the platform billing key is flagged (and a reconciliation item opened) only while
//   BILLING_RAZORPAY_* is configured. failedJobs leaves out dismissed failures unless dismissed=1.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { loadPlatformHealth } from '@/lib/platform/health';

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'health' });
    const dismissed = new URL(request.url).searchParams.get('dismissed') === '1';
    return NextResponse.json(await loadPlatformHealth(process.env, dismissed), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
