/** The colors used last in the builder, the latest first. Kept in this browser only. */
import { colorValue } from "@/lib/commerce/shop-color-value";

const KEY = "bodhinox-store-colors";
export const RECENT_COLORS = 8;

/** What was kept, checked again: anything may have written there. */
export function recentColors(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(kept)) return [];
    return [...new Set(kept.flatMap((c) => (typeof c === "string" && c.startsWith("#") ? colorValue(c) ?? [] : [])))].slice(0, RECENT_COLORS);
  } catch { return []; }
}

/** Colors of the palette are always at hand, so only others are kept. */
export function rememberColor(color: string): void {
  if (!color.startsWith("#")) return;
  try {
    localStorage.setItem(KEY, JSON.stringify([color, ...recentColors().filter((c) => c !== color)].slice(0, RECENT_COLORS)));
  } catch { /* a browser that keeps nothing */ }
}
