// GET /api/meta-ads/status — any member. Always 200:
//   { enabled: false, reason, connection: null, missingScopes }  while the feature is off or not configured
//   { enabled: true, appId, loginConfigId, connection, missingScopes }  otherwise
// multiLogin: true only while META_ADS_MULTI_LOGIN_ENABLED is on; connections: every live login, oldest first, while it is on
// or there are several, each with its own missingScopes. connection is then the first one that works, else the first. pages: the Pages of every login, while it is on or a login has several.
// connection is the live connection's DTO (never a token); missingScopes lists,
// per feature, the permissions the grant lacks; manageEnabled says whether ad
// changes may be sent (META_ADS_MANAGE_ENABLED); leadFollowup: true only while
// AD_LEAD_FOLLOWUP_ENABLED is on; leadDeals: true only while AD_LEAD_DEALS_ENABLED is on; leadSheet: true only
// while AD_LEAD_SHEET_ENABLED and Google Sheets are on. No Meta or Google call.

import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/session';
import { adLeadDealsEnabled, metaAdsManageEnabled, metaAdsMultiLoginEnabled, metaAdsStatus, missingScopes } from '@/lib/meta-ads/config';
import { listConnections } from '@/lib/meta-ads/connection';
import { listLinkedPages } from '@/lib/meta-ads/pages';
import { adLeadFollowupEnabled } from '@/lib/meta-ads/lead-followup-flag';
import { adLeadSheetEnabled } from '@/lib/meta-ads/lead-sheet-queue';
import { googleSheetsStatus } from '@/lib/integrations/google-sheets/config';
import { actorOf, metaAdsRouteError, NO_STORE } from '@/lib/meta-ads/http';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    const status = metaAdsStatus();
    const connections = status.enabled ? await listConnections(actorOf(session)) : [];
    // One expired login of several says nothing about the others.
    const connection = connections.find((c) => c.status === 'active') ?? connections[0] ?? null;
    const multiLogin = status.enabled && metaAdsMultiLoginEnabled();
    const pages = connection ? await listLinkedPages(actorOf(session)) : [];
    const missingOf = (scopes: readonly string[]) => ({
      insights: missingScopes(scopes, 'insights'),
      leads: missingScopes(scopes, 'leads'),
      capi: missingScopes(scopes, 'capi'),
      manage: missingScopes(scopes, 'manage'),
      create: missingScopes(scopes, 'create'),
    });
    return NextResponse.json({
      ...status,
      manageEnabled: metaAdsManageEnabled(),
      ...(adLeadFollowupEnabled() ? { leadFollowup: true } : {}),
      ...(adLeadDealsEnabled() ? { leadDeals: true } : {}),
      ...(adLeadSheetEnabled() && googleSheetsStatus().enabled ? { leadSheet: true } : {}),
      ...(multiLogin ? { multiLogin: true } : {}),
      ...(multiLogin || connections.length > 1 ? { connections: connections.map((c) => ({ ...c, missingScopes: missingOf(c.scopes) })) } : {}),
      ...(multiLogin || pages.some((page) => !page.isFirst) ? { pages } : {}),
      connection,
      missingScopes: missingOf(connection?.scopes ?? []),
    }, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}
