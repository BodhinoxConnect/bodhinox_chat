/**
 * Meta's per-message pricing object on a messages status webhook (pricing model PMP):
 * `{ billable, pricing_model: "PMP", type: "regular" | "free_customer_service" | "free_entry_point", category }`,
 * plus `subtype: "free_tier"` for service messages in the monthly free tier. No imports, so the ingest
 * and webhook modules (and their test mocks) share it.
 */
export interface MetaStatusPricing { billable?: unknown; pricing_model?: unknown; type?: unknown; category?: unknown }

export interface StatusPricing { category: string; type: string | null; billable: boolean | null }

const PRICING_ENUM = /^[a-z_]{1,40}$/;

/**
 * The parts of a status's `pricing` object we keep, lowercased and checked (Meta enum names only);
 * null without a valid category. Anything else in the object is ignored.
 */
export function statusPricing(pricing: MetaStatusPricing | undefined): StatusPricing | null {
  if (!pricing || typeof pricing !== "object") return null;
  const enumOf = (value: unknown) => typeof value === "string" && PRICING_ENUM.test(value.toLowerCase()) ? value.toLowerCase() : null;
  const category = enumOf(pricing.category);
  if (!category) return null;
  return { category, type: enumOf(pricing.type), billable: typeof pricing.billable === "boolean" ? pricing.billable : null };
}
