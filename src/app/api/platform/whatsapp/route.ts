// GET /api/platform/whatsapp?status=all|connected|disconnected&problem=1&failures=1 (platform admins with the
//   'health' permission) - 200 { numbers, truncated, signups, onboarding }: every WhatsApp number across workspaces
//   (problems first, at most 1000), the 100 most recent Embedded Signup attempts (failures only with failures=1) and
//   the WABAs Embedded Signup newly onboarded in the last rolling 7 days against META_ONBOARDING_WEEKLY_LIMIT.
//   Ids, Meta status values and categories only: no token, secret or message content. Read-only.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { loadWhatsAppAccounts, whatsAppAccountsFilters } from '@/lib/platform/whatsapp-accounts';

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'health' });
    const filters = whatsAppAccountsFilters(new URL(request.url).searchParams);
    return NextResponse.json(await loadWhatsAppAccounts(filters), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
