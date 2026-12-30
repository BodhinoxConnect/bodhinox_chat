/**
 * Meta's per-message pricing object on a messages status webhook (pricing model PMP):
 * `{ billable, pricing_model: "PMP", type: "regular" | "free_customer_service" | "free_entry_point", category }`,
 * plus `subtype: "free_tier"` (the monthly free messages) or `"paid_exempt"` (an organisation Meta does not charge). No imports, so the ingest
 * and webhook modules (and their test mocks) share it.
 */
export interface MetaStatusPricing { billable?: unknown; pricing_model?: unknown; type?: unknown; subtype?: unknown; category?: unknown }

/** `subtype` only when Meta sent a valid one (backlog 318). */
export interface StatusPricing { category: string; type: string | null; billable: boolean | null; subtype?: string }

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
  const subtype = enumOf(pricing.subtype);
  return { category, type: enumOf(pricing.type), billable: typeof pricing.billable === "boolean" ? pricing.billable : null, ...(subtype && { subtype }) };
}
