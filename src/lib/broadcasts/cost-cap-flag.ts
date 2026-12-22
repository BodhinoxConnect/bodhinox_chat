/**
 * Switch for the campaign cost cap (ie-e). Off unless exactly "true". Also the parts of the feature the browser needs
 * (no server imports here); the rest is lib/broadcasts/cost-cap.
 *
 * CAMPAIGN_COST_CAP_ENABLED (web and worker, worker first): the dispatch pass counts the estimated cost of every
 * WhatsApp campaign message before it is sent and pauses the campaign at its cap or at the workspace's monthly limit.
 * There is no build variable: the pages ask GET /api/broadcasts/cost-cap and show nothing new when it answers 404.
 * Off: the routes answer 404, a create request with a cap is refused, drafts drop it, nothing is counted and nothing is
 * paused for cost. Turned off later, campaigns already paused by a cap stay paused until someone presses Resume, and
 * then send without a cap.
 */
export function campaignCostCapEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_COST_CAP_ENABLED === 'true';
}

/** Rs 1 to Rs 1 crore, in paise (the same range as the database checks). */
export const COST_CAP_LIMITS = { minMinor: 100, maxMinor: 1_000_000_000 } as const;
export const COST_CAP_CURRENCY = 'INR';

export type CostCapHit = 'campaign' | 'month' | 'unpriced';
export type CostRateCategory = 'marketing' | 'utility' | 'authentication';

/** message_templates.category as a rate card category; the same rule as templateRateCategory (lib/analytics/campaign-cost). */
export function costRateCategory(category: string | null | undefined): CostRateCategory {
  const c = (category ?? '').toLowerCase();
  return c === 'utility' || c === 'authentication' ? c : 'marketing';
}

/** GET /api/broadcasts/cost-cap: the month's estimated spend and the workspace limit, in paise. */
export interface WorkspaceCost {
  monthly_cap_minor: number | null;
  month_spent_minor: number;
  month_messages: number;
  month_unpriced: number;
  /** Whether any INR price is loaded for the category; without one a cap cannot be set. */
  rate_available: Record<CostRateCategory, boolean>;
}

/** GET /api/broadcasts/[id]/cost-cap: one campaign's estimated spend, in paise. */
export interface CampaignCostStatus {
  cap_minor: number | null;
  /** null: it cannot be estimated (no price), which is not the same as 0. */
  spent_minor: number | null;
  messages: number;
  unpriced: number;
  /** Why it is paused, only while a cap holds it. */
  hit: CostCapHit | null;
  unpriced_allowed: boolean;
  monthly_cap_minor: number | null;
  month_spent_minor: number;
}
