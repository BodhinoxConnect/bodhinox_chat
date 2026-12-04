// The public price list: active plan_prices (platform catalogue, not tenant data)
// grouped by plan, monthly, quarterly and annual. Empty, so the page shows "Contact us", when
// platform billing is not configured or the catalogue cannot be read.

import { getPrisma } from '@/lib/db/prisma';
import { listPlanCatalogue, listPlanPrices } from '@/lib/billing/prices';
import type { PlanTermsView } from '@/lib/billing/entitlements-catalogue';
import { billingConfigured } from '@/lib/billing/razorpay-billing';

export interface PublicPlan {
  id: string;
  name: string;
  /** What the plan includes (live plans row); null if the plan row is missing. */
  terms: PlanTermsView | null;
  month: number | null;
  quarter: number | null;
  year: number | null;
  currency: string;
}

export async function loadPublicPlans(): Promise<PublicPlan[]> {
  if (!billingConfigured()) return [];
  try {
    const prices = await listPlanPrices();
    if (!prices.length) return [];
    const catalogue = new Map((await listPlanCatalogue(getPrisma())).map((p) => [p.id, p]));
    const plans = new Map<string, PublicPlan>();
    for (const price of prices) {
      const terms = catalogue.get(price.plan) ?? null;
      const plan = plans.get(price.plan) ?? { id: price.plan, name: terms?.name ?? price.plan, terms, month: null, quarter: null, year: null, currency: price.currency };
      plan[price.interval] = price.amountMinor;
      plans.set(price.plan, plan);
    }
    return [...plans.values()];
  } catch {
    // Category only; the page falls back to "Contact us".
    console.error('[pricing] price list unavailable');
    return [];
  }
}
