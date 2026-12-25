/** What "Find" looks through, and which entries fit what was typed. Pure. */
import { plainOfRich } from "@/lib/commerce/shop-rich-text";
import type { ShopSection } from "@/lib/commerce/shop-sections";

export type FindGroup = "actions" | "pages" | "sections" | "blocks" | "settings";
export interface FindEntry { id: string; group: FindGroup; label: string; /** Said beside it: the page or section it is on. */ detail?: string; /** Also searched: a section's words. */ words?: string; run: () => void }

/** The most shown of a list that can be long. */
export const FIND_LIMIT = 50;

const fold = (text: string) => text.normalize("NFKC").toLocaleLowerCase();

/** Every word of a section: of its settings and its blocks. Addresses and picture ids are not words. */
export const sectionWords = ({ settings, items }: Pick<ShopSection, "settings" | "items">): string =>
  [settings, ...items].flatMap((values) => Object.values(values))
    .flatMap((value) => (typeof value === "string" && !/^(?:https?:|media:|\/|#|@)/.test(value) ? [plainOfRich(value)] : [])).join(" ");

/** The entries every typed word is in, those whose name starts with what was typed first, then those with it in the name. Without words, `entries` as they are. */
export function findEntries<E extends Pick<FindEntry, "label" | "detail" | "words">>(entries: E[], query: string): E[] {
  const typed = fold(query).trim();
  if (!typed) return entries.slice(0, FIND_LIMIT);
  const parts = typed.split(/\s+/);
  return entries.flatMap((entry) => {
    const label = fold(entry.label), all = `${label} ${fold(`${entry.detail ?? ""} ${entry.words ?? ""}`)}`;
    return parts.every((part) => all.includes(part)) ? [{ entry, rank: label.startsWith(typed) ? 0 : parts.every((part) => label.includes(part)) ? 1 : 2 }] : [];
  }).sort((a, b) => a.rank - b.rank).slice(0, FIND_LIMIT).map(({ entry }) => entry);
}
