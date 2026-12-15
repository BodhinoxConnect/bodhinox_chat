/** Moving the blocks of a section: pure, over its items. In a blank section a block also has a column. */
import { BLOCK_SPLITS, SECTION_SPECS, type BlockSplit, type FieldValues, type ShopSection } from "@/lib/commerce/shop-sections";

/** The columns a section's blocks are in; 1 for every section but the blank one. */
export const columnsOf = (section: ShopSection): number => (section.type === "blocks" ? BLOCK_SPLITS[(section.settings.split as BlockSplit) ?? "one"].length : 1);
/** The column a block is drawn in (a block whose column is gone is in the last one). */
export const columnOf = (item: FieldValues, columns: number): number => Math.min(typeof item.col === "number" ? item.col : 1, columns);

/** Where to put a moved block: before or after another, or at the end of a column. */
export type Place = { item: number; after: boolean } | { col: number };

/** The items with one moved, and where it is now. */
export function moveItem(section: ShopSection, from: number, to: Place): { items: FieldValues[]; at: number } {
  const columns = columnsOf(section);
  const moved = section.items[from];
  const rest = section.items.filter((_, i) => i !== from);
  if ("item" in to && to.item === from) return { items: section.items, at: from };
  const target = "item" in to ? section.items[to.item] : null;
  const col = target ? columnOf(target, columns) : "col" in to ? to.col : 1;
  const at = target ? rest.indexOf(target) + ("item" in to && to.after ? 1 : 0) : rest.length;
  const next = columns > 1 ? { ...moved, col } : moved;
  return { items: [...rest.slice(0, at), next, ...rest.slice(at)], at };
}

/** One place up or down among the blocks of its column; null at the end. */
export function stepItem(section: ShopSection, from: number, by: 1 | -1): { items: FieldValues[]; at: number } | null {
  const columns = columnsOf(section);
  const mates = section.items.flatMap((item, i) => (columnOf(item, columns) === columnOf(section.items[from], columns) ? [i] : []));
  const target = mates[mates.indexOf(from) + by];
  return target === undefined ? null : moveItem(section, from, { item: target, after: by === 1 });
}

/** Puts the changes between two copies of a section on top of how it is now, so what was edited in between stays. */
export function withChanges(now: ShopSection, before: ShopSection, after: ShopSection): Pick<ShopSection, "settings" | "items"> {
  const merge = (mine: FieldValues, from: FieldValues = {}, to: FieldValues = {}) =>
    ({ ...mine, ...Object.fromEntries(Object.entries(to).filter(([key, value]) => value !== from[key] && mine[key] === from[key])) });
  return {
    settings: merge(now.settings, before.settings, after.settings),
    items: now.items === before.items ? after.items : now.items.length === before.items.length ? now.items.map((item, i) => merge(item, before.items[i], after.items[i])) : now.items,
  };
}

export const canAddItem = (section: ShopSection): boolean => section.items.length < (SECTION_SPECS[section.type].items?.max ?? 0);
export const canRemoveItem = (section: ShopSection): boolean => section.items.length > (SECTION_SPECS[section.type].items?.min ?? 0);
