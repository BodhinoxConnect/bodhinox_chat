// GET /api/broadcasts/personalise — which parts of safer personalised campaigns (v3.1-a), one-time codes (backlog 341),
// product templates (backlog 75), who gets the replies (backlog 71), a time per person (backlog 92), several numbers (backlog 74), who
// may get it by opt-in and country (backlog 72), a recommended product per person (backlog 357) and what an Instagram campaign may send, and when (backlog 69) the
// wizard may show. 404 while every switch is off, which is how the wizard knows to show nothing new. Reads no workspace data.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { areaRole } from '@/lib/auth/custom-roles';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { campaignFallbackValuesEnabled, campaignMediaPerPersonEnabled } from '@/lib/broadcasts/personalise-flag';
import { campaignAudienceLimitsEnabled } from '@/lib/broadcasts/audience-limits-flag';
import { campaignInstagramContentEnabled } from '@/lib/broadcasts/instagram-content-flag';
import { campaignLocalTimeEnabled } from '@/lib/broadcasts/local-time-flag';
import { campaignMultiNumberEnabled } from '@/lib/broadcasts/several-numbers-flag';
import { campaignReplyRoutingEnabled } from '@/lib/broadcasts/reply-routing-flag';
import { productPicksEnabled } from '@/lib/commerce/product-picks-config';
import { oneTimeCodesEnabled } from '@/lib/flows/one-time-code-config';
import { productTemplatesEnabled } from '@/lib/whatsapp/product-templates';

export const runtime = 'nodejs';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  const fallbackValues = campaignFallbackValuesEnabled();
  const mediaPerPerson = campaignMediaPerPersonEnabled();
  const oneTimeCodes = oneTimeCodesEnabled();
  const productTemplates = productTemplatesEnabled();
  const replyRouting = campaignReplyRoutingEnabled();
  const localTime = campaignLocalTimeEnabled();
  const multiNumber = campaignMultiNumberEnabled();
  const audienceLimits = campaignAudienceLimitsEnabled();
  const instagramContent = campaignInstagramContentEnabled();
  const productPicks = productPicksEnabled();
  if (!productPicks && !instagramContent && !audienceLimits && !multiNumber && !localTime && !replyRouting && !fallbackValues && !mediaPerPerson && !oneTimeCodes && !productTemplates) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('Campaigns require an agent role');
    const shopRole = areaRole(session, 'shop');
    return NextResponse.json({ fallback_values: fallbackValues, media_per_person: mediaPerPerson,
      // Only admins (with a custom role: of the shop) create coupons, so only they are offered one-time codes.
      ...(oneTimeCodes && shopRole && hasMinRole(shopRole, 'admin') ? { one_time_codes: true } : {}),
      ...(productTemplates ? { product_templates: true } : {}),
      ...(replyRouting ? { reply_routing: true } : {}),
      ...(localTime ? { local_time: true } : {}),
      ...(multiNumber ? { multi_number: true } : {}),
      ...(audienceLimits ? { audience_limits: true } : {}),
      ...(productPicks ? { product_picks: true } : {}),
      ...(instagramContent ? { instagram_content: true } : {}) }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
