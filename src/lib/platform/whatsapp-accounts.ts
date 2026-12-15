// Platform console › WhatsApp accounts, for running the Meta Tech Provider:
// every WhatsApp number across workspaces (crm_platform_whatsapp_numbers), the
// recent Embedded Signup attempts (crm_platform_embedded_signups: the two
// whatsapp_number.embedded_signup_* audit actions, fixed fields only) and how
// many WABAs Embedded Signup newly onboarded in the last rolling 7 days
// (crm_platform_embedded_signup_week) against Meta's weekly onboarding limit
// (META_ONBOARDING_WEEKLY_LIMIT, default 10; Meta raises it to 200 after the
// verification steps). Ids, Meta status values and categories only: never a
// token, secret or message.

import type { PlatformOnboardingWeek, PlatformWhatsAppAccounts } from '@/types/platform';
import { platformEmbeddedSignups, platformEmbeddedSignupWeek, platformWhatsAppNumbers } from './db';

export const DEFAULT_ONBOARDING_WEEKLY_LIMIT = 10;
/** Numbers listed at most; one more is read to tell whether the list is cut short. */
export const NUMBERS_SHOWN = 1000;
export const SIGNUPS_SHOWN = 100;

/** META_ONBOARDING_WEEKLY_LIMIT as a positive whole number, else the default (10). */
export function onboardingWeeklyLimit(env: Record<string, string | undefined> = process.env): number {
  const raw = env.META_ONBOARDING_WEEKLY_LIMIT?.trim() ?? '';
  const value = /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
  return value > 0 ? value : DEFAULT_ONBOARDING_WEEKLY_LIMIT;
}

/** 'warning' from 80% of the limit, 'limit' at or past it. */
export function onboardingLevel(count: number, limit: number): PlatformOnboardingWeek['level'] {
  if (count >= limit) return 'limit';
  return count * 5 >= limit * 4 ? 'warning' : 'ok';
}

export interface WhatsAppAccountsFilters {
  status: 'all' | 'connected' | 'disconnected';
  problem: boolean;
  failuresOnly: boolean;
}

/** Query string -> filters; anything unknown falls back to the unfiltered view. */
export function whatsAppAccountsFilters(params: URLSearchParams): WhatsAppAccountsFilters {
  const status = params.get('status');
  return {
    status: status === 'connected' || status === 'disconnected' ? status : 'all',
    problem: params.get('problem') === '1',
    failuresOnly: params.get('failures') === '1',
  };
}

export async function loadWhatsAppAccounts(filters: WhatsAppAccountsFilters, env: Record<string, string | undefined> = process.env): Promise<PlatformWhatsAppAccounts> {
  const limit = onboardingWeeklyLimit(env);
  const [numbers, signups, count] = await Promise.all([
    platformWhatsAppNumbers(filters.status, filters.problem, NUMBERS_SHOWN + 1),
    platformEmbeddedSignups(filters.failuresOnly, SIGNUPS_SHOWN),
    platformEmbeddedSignupWeek(),
  ]);
  return {
    numbers: numbers.slice(0, NUMBERS_SHOWN),
    truncated: numbers.length > NUMBERS_SHOWN,
    signups,
    onboarding: { count, limit, level: onboardingLevel(count, limit) },
  };
}
