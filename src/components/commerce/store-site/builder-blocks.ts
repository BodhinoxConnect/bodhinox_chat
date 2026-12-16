/** The blocks of a section and the look of sections and blocks: pure, over their values. In a blank section a block also has a column. */
import {
  BLOCK_DESIGN_GROUPS, BLOCK_SPLITS, fieldsOf, SECTION_DESIGN_FIELDS, SECTION_SPECS, SECTION_STYLE_OPTIONS,
  type BlockSplit, type FieldValue, type FieldValues, type SectionSpec, type SectionStyle, type ShopField, type ShopSection,
} from "@/lib/commerce/shop-sections";

/** Within this time a second click makes a double click: what was clicked stays under the pointer that long. */
export const STEADY_MS = 400;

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

// ---------------------------------------------------------------------------
// Values and looks

export const defaultOf = (field: ShopField): FieldValue => (field.kind === "choice" ? field.options[0] : field.kind === "number" ? field.default : null);
/** Added to a section type after shops were saved with it: stored only when it differs from the default. */
export const isExtra = (field: ShopField): boolean => "extra" in field && !!field.extra;
const changed = (field: ShopField, values: FieldValues): boolean => (values[field.key] ?? null) !== null && values[field.key] !== defaultOf(field);
/** Whether any of these fields says something else than its default. */
export const inUse = (fields: readonly ShopField[], values: FieldValues): boolean => fields.some((field) => changed(field, values));

/** The values without the defaults that are not stored: those of the fields added later, or of `all` fields for a part that keeps only what differs. */
export function withoutDefaults(fields: readonly ShopField[], values: FieldValues, all = false): FieldValues {
  const drop = new Set(fields.filter((field) => field.key !== "kind" && (all || isExtra(field)) && !changed(field, values)).map((field) => field.key));
  return Object.fromEntries(Object.entries(values).filter(([key]) => !drop.has(key)));
}

const STYLE_FIELDS: readonly ShopField[] = [
  ...Object.entries(SECTION_STYLE_OPTIONS).map(([key, options]): ShopField => ({ key, kind: "choice", options })), ...SECTION_DESIGN_FIELDS,
];
/** A section's look as it is stored; undefined when it is the default one. */
export function styleOf(values: SectionStyle | FieldValues): SectionStyle | undefined {
  const style = withoutDefaults(STYLE_FIELDS, values as FieldValues, true);
  return Object.keys(style).length ? style as SectionStyle : undefined;
}

/** Sections with a height of their own, so the look has none to set. */
export const OWN_HEIGHT: ReadonlySet<ShopSection["type"]> = new Set(["banner", "blocks"]);
/** A section with the look of another: not the name its links lead to or the days it shows, and no height it does not use. */
export const pasteStyle = (to: ShopSection, look: SectionStyle): SectionStyle | undefined =>
  styleOf({ ...look, anchor: to.style?.anchor, from: to.style?.from, until: to.style?.until, ...(OWN_HEIGHT.has(to.type) && { minHeight: undefined }) });

const DESIGN_KEYS: ReadonlySet<string> = new Set(Object.values(BLOCK_DESIGN_GROUPS).flat());
/** Whether a field is how a block looks; every other one is what it says or shows. */
export const isDesign = (field: ShopField): boolean => DESIGN_KEYS.has(field.key);
export const withoutLook = (item: FieldValues): FieldValues => Object.fromEntries(Object.entries(item).filter(([key]) => !DESIGN_KEYS.has(key)));

const fits = (field: ShopField, value: FieldValue | undefined): boolean =>
  (field.kind === "choice" ? field.options.includes(value as string) : field.kind === "number" ? typeof value === "number" && value >= field.min && value <= field.max : typeof value === "string");
/** A block with the look of another one. What only its own kind has stays as it is. */
export function pasteLook(spec: SectionSpec["items"], to: FieldValues, from: FieldValues): FieldValues {
  const theirs = new Set(fieldsOf(spec, from).map((field) => field.key));
  const next = { ...to };
  for (const field of fieldsOf(spec, to)) {
    if (!isDesign(field) || !theirs.has(field.key)) continue;
    if (fits(field, from[field.key])) next[field.key] = from[field.key];
    else delete next[field.key];
  }
  return next;
}

export const canAddItem = (section: ShopSection): boolean => section.items.length < (SECTION_SPECS[section.type].items?.max ?? 0);
export const canRemoveItem = (section: ShopSection): boolean => section.items.length > (SECTION_SPECS[section.type].items?.min ?? 0);
