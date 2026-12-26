import type { SendTemplateNodeConfig } from "@/lib/flows/types";

type OldButton = NonNullable<SendTemplateNodeConfig["buttons"]>[number];

/** Saved steps are JSON, so a title can be missing. */
const plain = (text: string | null | undefined) => (text ?? "").trim().toLocaleLowerCase();

/**
 * Where a picked template's button leads: the route of the old button with the same text (at the same place first), else of a
 * button seen earlier while the form is open, else, when another template was picked before, the route at the same place. That
 * last one only when the old button there is gone from the new template (`texts`), so no two buttons share its route. A starter's
 * routes (no template picked yet) are never given to a button with another text: "Shop now" must not answer "Where is my order".
 */
export function keptRoute(
  cfg: Pick<SendTemplateNodeConfig, "template_name" | "buttons">, button: { index: number; text: string }, texts: string[], earlier: OldButton[] = [],
): string {
  const old = cfg.buttons ?? [];
  const same = (b: OldButton) => plain(b.title) !== "" && plain(b.title) === plain(button.text);
  const there = old.find((b) => b.index === button.index);
  const match = (there && same(there) ? there : undefined) ?? old.find(same) ?? earlier.find(same)
    ?? (cfg.template_name && there && !texts.some((text) => plain(text) === plain(there.title)) ? there : undefined);
  return match?.next_node_key ?? "";
}

/** The routes to remember across picks: the buttons shown now, then the earlier ones, those that lead to a step that still exists. */
export const rememberedRoutes = (now: OldButton[], earlier: OldButton[], keys: string[]): OldButton[] =>
  [...now, ...earlier].filter((b) => b.next_node_key && keys.includes(b.next_node_key)).slice(0, 50);
