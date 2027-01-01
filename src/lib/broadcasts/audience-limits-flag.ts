/**
 * "Only people who opted in" and "Only these countries" in a campaign's audience (backlog 72): the switch and what the wizard needs
 * (no server imports here); the rules are in ./audience-limits.
 *
 * CAMPAIGN_AUDIENCE_LIMITS_ENABLED (web and worker, worker first): exactly "true". There is no build variable: the wizard asks
 * GET /api/broadcasts/personalise. Off: the wizard offers neither and a count or a create request that names one is refused, so
 * nobody is added by a choice that is ignored. A draft or a copied campaign keeps them and the wizard says they are not available.
 * Turned off later, a campaign made for people who opted in keeps checking that before each send: broadcasts.audience_filter
 * decides then, not the switch.
 */
import { CALLING_CODES } from '@/lib/analytics/calling-codes';

export function campaignAudienceLimitsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_AUDIENCE_LIMITS_ENABLED === 'true';
}

export interface AudienceLimits { onlyOptedIn?: boolean; countries?: string[] }

/** The countries a phone number can be told to be of, each with its calling code. Every +1 number counts as the United States, as in the cost estimate. */
export const CAMPAIGN_COUNTRIES: ReadonlyMap<string, string> = new Map(
  Object.entries(CALLING_CODES).sort(([a], [b]) => b.length - a.length).map(([code, country]) => [country, country === 'KZ' ? '7' : code]));

export const hasAudienceLimits = (audience: AudienceLimits): boolean => audience.onlyOptedIn === true || !!audience.countries?.length;

/** Only what is set, for the requests and for a copied campaign's stored audience (`from` may be anything). */
export function audienceLimitsOf(from: { onlyOptedIn?: unknown; countries?: unknown } | null | undefined): AudienceLimits {
  const countries = Array.isArray(from?.countries) ? from.countries.filter((c): c is string => typeof c === 'string' && CAMPAIGN_COUNTRIES.has(c)) : [];
  return { ...(from?.onlyOptedIn === true ? { onlyOptedIn: true } : {}), ...(countries.length ? { countries } : {}) };
}
