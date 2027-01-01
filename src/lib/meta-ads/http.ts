// Shared response helpers for the /api/meta-ads routes. Every response is
// private and uncached; errors carry a fixed code plus a translated message,
// never Meta's text.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import type { AuthContext } from '@/lib/auth/session';
import { getT } from '@/lib/i18n/translate';
import { MetaAdsError, type MetaAdsActor, type MetaAdsErrorCode } from './connection';
import { requirePlanFeature } from '@/lib/billing/feature-gate';

export const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

const t = getT('Api.metaAds');
const MESSAGE: Record<MetaAdsErrorCode, string> = {
  meta_ads_not_enabled: 'notEnabled',
  forbidden: 'forbidden',
  invalid_request: 'invalidRequest',
  not_connected: 'notConnected',
  already_connected: 'alreadyConnected',
  start_again: 'startAgain',
  page_in_use: 'pageInUse',
  token_invalid: 'tokenInvalid',
  invalid_choice: 'invalidChoice',
  invalid_number: 'invalidNumber',
  missing_scope: 'missingScope',
  revoke_failed: 'revokeFailed',
  meta_error: 'metaError',
  rate_limited: 'rateLimited',
  manage_not_enabled: 'manageNotEnabled',
  change_pending: 'changePending',
  over_budget_cap: 'overBudgetCap',
  limit_needed: 'limitNeeded',
  currency_not_supported: 'currencyNotSupported',
  end_date_passed: 'endDatePassed',
  no_scheduled_time: 'noScheduledTime',
  pixel_not_available: 'pixelNotAvailable',
  not_found: 'notFound',
  name_taken: 'nameTaken',
  limit_reached: 'limitReached',
  all_chats_only: 'allChatsOnly',
};

export function metaAdsErrorResponse(code: MetaAdsErrorCode): NextResponse {
  const error = new MetaAdsError(code);
  return NextResponse.json({ error: code, message: t(MESSAGE[code]) }, { status: error.status, headers: NO_STORE });
}

/** 503 meta_ads_not_enabled: answered before any DB write or Graph call. */
export const notEnabledResponse = () => metaAdsErrorResponse('meta_ads_not_enabled');

/** MetaAdsError -> its fixed code; auth errors -> 401/403; anything else -> 500 (logged by name only). */
export function metaAdsRouteError(error: unknown): NextResponse {
  if (error instanceof MetaAdsError) return metaAdsErrorResponse(error.code);
  return toErrorResponse(error);
}

export const actorOf = (session: Pick<AuthContext, 'accountId' | 'userId' | 'role'>): MetaAdsActor => ({
  accountId: session.accountId,
  userId: session.userId,
  role: session.role,
});

/** 402 plan_limit when the plan has no Meta ads: new ad actions are refused; reading, disconnecting and reconciling stay allowed. */
export const requireMetaAdsPlan = (session: Pick<AuthContext, 'accountId' | 'userId' | 'role'>) => requirePlanFeature(actorOf(session), 'meta_ads');
