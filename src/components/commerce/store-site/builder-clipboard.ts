/**
 * A copied section between browser tabs. The clipboard holds the share code (shop-section-code.ts), which is safe in any shop but leaves
 * pictures, products and links behind; the whole section is kept beside it in this browser, for tabs of the same shop to paste as it was.
 */
import { readSectionCode, sectionCode } from "@/lib/commerce/shop-section-code";
import { parseSection, type ShopSection } from "@/lib/commerce/shop-sections";

const keyOf = (account: string) => `bodhinox-section-clip:${account}`;

export function writeSectionClip(account: string, section: ShopSection): void {
  const code = sectionCode(section.name ?? section.type, section);
  try { localStorage.setItem(keyOf(account), JSON.stringify({ code, section })); } catch { /* storage is full or off: the code still works */ }
  // Refused by the browser: the section can still be pasted in this tab.
  void navigator.clipboard?.writeText(code).catch(() => {});
}

/** The section a pasted text holds, or null when it is not a whole code. The caller gives it its own id. */
export function readSectionClip(account: string, pasted: string): ShopSection | null {
  const read = readSectionCode(pasted);
  if (!read) return null;
  try {
    const kept = JSON.parse(localStorage.getItem(keyOf(account)) ?? "null") as { code?: unknown; section?: unknown } | null;
    if (kept?.code === pasted.trim()) return parseSection(kept.section, "section");
  } catch { /* what is kept is not usable: the code is */ }
  return read.section;
}
