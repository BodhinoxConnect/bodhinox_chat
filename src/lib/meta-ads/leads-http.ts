// Shared responses for the /api/meta-ads/leads routes.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { areaRole, requireAreaRole, type RoleHolder } from '@/lib/auth/custom-roles';
import { getT } from '@/lib/i18n/translate';
import { adLeadDealsEnabled } from './config';
import type { LeadDeals } from './lead-deals';
import { LeadsInputError } from './leads';

export const NO_STORE = { 'Cache-Control': 'private, no-store' };

/** 503 before any DB or Graph work while the feature is off or unconfigured. */
export function notEnabledResponse(): NextResponse {
  return NextResponse.json({ error: 'meta_ads_not_enabled', message: getT('Api.metaAds')('notEnabled') }, { status: 503, headers: NO_STORE });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * What a lead list may say about deals, for LeadsFilter.deals: undefined while AD_LEAD_DEALS_ENABLED is off or when the
 * member's custom role has no access to the area Deals (the routes themselves belong to Ads). ?stage= is a stage id or
 * 'none'; it is refused with 400 while the switch is off or malformed, and with 403 without access to Deals.
 */
export function leadDealsOf(member: RoleHolder, query: URLSearchParams): LeadDeals | undefined {
  const stage = query.get('stage')?.trim() || null;
  if (stage) {
    if (!adLeadDealsEnabled() || (stage !== 'none' && !UUID.test(stage))) throw new LeadsInputError('stage');
    requireAreaRole(member, 'deals', 'viewer');
  }
  return adLeadDealsEnabled() && areaRole(member, 'deals') ? { stage } : undefined;
}

export function leadsErrorResponse(error: unknown): NextResponse {
  if (error instanceof LeadsInputError) {
    const tooMany = error.message === 'too_many';
    return NextResponse.json(
      { error: tooMany ? 'too_many_rows' : 'invalid_request', message: getT('Api.metaAds')(tooMany ? 'exportTooLarge' : 'invalidRequest') },
      { status: 400, headers: NO_STORE },
    );
  }
  return toErrorResponse(error);
}
