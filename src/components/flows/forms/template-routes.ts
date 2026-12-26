import type { SendTemplateNodeConfig } from "@/lib/flows/types";

const same = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

/**
 * Where a picked template's button leads: the route of the old button with the same text, else, when another template
 * was picked before, the route at the same position. A starter's routes (no template picked yet) are never given to a
 * button with another text: "Shop now" must not answer "Where is my order".
 */
export function keptRoute(cfg: Pick<SendTemplateNodeConfig, "template_name" | "buttons">, button: { index: number; text: string }): string {
  const old = cfg.buttons ?? [];
  const match = old.find((b) => same(b.title, button.text))
    ?? (cfg.template_name ? old.find((b) => b.index === button.index) : undefined);
  return match?.next_node_key ?? "";
}
