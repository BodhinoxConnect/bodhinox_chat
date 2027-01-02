// GET /api/meta-ads/status — any member. Always 200:
//   { enabled: false, reason, connection: null, missingScopes }  while the feature is off or not configured
//   { enabled: true, appId, loginConfigId, connection, missingScopes }  otherwise
// connection is the live connection's DTO (never a token); missingScopes lists,
// per feature, the permissions the grant lacks; manageEnabled says whether ad
// changes may be sent (META_ADS_MANAGE_ENABLED); leadFollowup: true only while
// AD_LEAD_FOLLOWUP_ENABLED is on; leadDeals: true only while AD_LEAD_DEALS_ENABLED is on; leadSheet: true only
// while AD_LEAD_SHEET_ENABLED and Google Sheets are on. No Meta or Google call.

import { NextResponse } from 'next/server';
import { requireSession } from '@/lib/auth/session';
import { adLeadDealsEnabled, metaAdsManageEnabled, metaAdsStatus, missingScopes } from '@/lib/meta-ads/config';
import { getConnection } from '@/lib/meta-ads/connection';
import { adLeadFollowupEnabled } from '@/lib/meta-ads/lead-followup-flag';
import { adLeadSheetEnabled } from '@/lib/meta-ads/lead-sheet-queue';
import { googleSheetsStatus } from '@/lib/integrations/google-sheets/config';
import { actorOf, metaAdsRouteError, NO_STORE } from '@/lib/meta-ads/http';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    const status = metaAdsStatus();
    const connection = status.enabled ? await getConnection(actorOf(session)) : null;
    const scopes = connection?.scopes ?? [];
    return NextResponse.json({
      ...status,
      manageEnabled: metaAdsManageEnabled(),
      ...(adLeadFollowupEnabled() ? { leadFollowup: true } : {}),
      ...(adLeadDealsEnabled() ? { leadDeals: true } : {}),
      ...(adLeadSheetEnabled() && googleSheetsStatus().enabled ? { leadSheet: true } : {}),
      connection,
      missingScopes: {
        insights: missingScopes(scopes, 'insights'),
        leads: missingScopes(scopes, 'leads'),
        capi: missingScopes(scopes, 'capi'),
        manage: missingScopes(scopes, 'manage'),
      },
    }, { headers: NO_STORE });
  } catch (error) {
    return metaAdsRouteError(error);
  }
}
