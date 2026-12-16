/** A messages file: strings, nested by namespace. */
export type Catalogue = Record<string, unknown>;

const isNode = (value: unknown): value is Catalogue => typeof value === 'object' && value !== null;

/**
 * `base` (English) with every string `override` translates. A missing or empty
 * translation, or one of another shape, keeps the base text; keys only in
 * `override` are dropped. Neither input is changed.
 */
export function mergeMessages(base: Catalogue, override: Catalogue): Catalogue {
  const out: Catalogue = {};
  for (const [key, own] of Object.entries(base)) {
    const other = Object.hasOwn(override, key) ? override[key] : undefined;
    if (isNode(own)) out[key] = isNode(other) ? mergeMessages(own, other) : own;
    else out[key] = typeof other === 'string' && other ? other : own;
  }
  return out;
}
