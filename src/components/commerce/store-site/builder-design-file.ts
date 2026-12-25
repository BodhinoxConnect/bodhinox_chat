/**
 * The whole design as a file, to keep or to bring into another shop. A file from another shop loses the pictures of that shop's library,
 * which this one cannot show. It is checked with the same rules as every draft, here and again when the draft is saved.
 */
import { parseShopDocument, type ShopDocument } from "@/lib/commerce/shop-sections";
import { MEDIA_REF } from "@/lib/commerce/shop-templates";

const KIND = "bodhinox-design";
/** Well over the largest draft there can be. */
export const DESIGN_FILE_MAX = 1_000_000;

/** Throws when the draft holds a value that could not be saved. */
export const designFile = (doc: ShopDocument, account: string): string => JSON.stringify({ kind: KIND, version: 1, account, document: parseShopDocument(doc) });

/** Null when it is not a whole design file. `dropped`: the pictures left out. */
export function readDesignFile(text: string, account: string): { doc: ShopDocument; dropped: number } | null {
  if (text.length > DESIGN_FILE_MAX) return null;
  try {
    const file = JSON.parse(text) as { kind?: unknown; version?: unknown; account?: unknown; document?: unknown } | null;
    if (file?.kind !== KIND || file.version !== 1) return null;
    const dropped = new Set<string>();
    const strip = (value: unknown): unknown => {
      if (typeof value === "string" && MEDIA_REF.test(value.trim().toLowerCase())) { dropped.add(value.trim().toLowerCase()); return null; }
      if (Array.isArray(value)) return value.map(strip);
      return value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, strip(inner)])) : value;
    };
    return { doc: parseShopDocument(file.account === account ? file.document : strip(file.document)), dropped: dropped.size };
  } catch { return null; }
}
