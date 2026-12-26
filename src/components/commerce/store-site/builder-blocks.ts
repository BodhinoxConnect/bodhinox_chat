/** The values and the look of sections and blocks: pure. In a blank section a block also has a column. Changing the list of blocks is in builder-groups.ts. */
import {
  BLOCK_DESIGN_GROUPS, BLOCK_SPLITS, fieldsOf, reachesEdge, SECTION_DESIGN_FIELDS, SECTION_SPECS, SECTION_STYLE_OPTIONS,
  type BlockSplit, type FieldValue, type FieldValues, type SectionSpec, type SectionStyle, type ShopField, type ShopSection,
} from "@/lib/commerce/shop-sections";
import type { ResolvedShopTheme } from "@/lib/commerce/shop-templates";

/** Within this time a second click makes a double click: what was clicked stays under the pointer that long. */
export const STEADY_MS = 400;

/** The columns a section's blocks are in; 1 for every section but the blank one. */
export const columnsOf = (section: { type?: ShopSection["type"]; settings?: FieldValues }): number => (section.type === "blocks" ? BLOCK_SPLITS[(section.settings?.split as BlockSplit) ?? "one"].length : 1);
/** The column a block is drawn in (a block whose column is gone is in the last one). */
export const columnOf = (item: FieldValues, columns: number): number => Math.min(typeof item.col === "number" ? item.col : 1, columns);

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

const POSTER_HAS_NO = new Set(["style", "heading", "text", "buttonLabel", "button2Label", "button2Link", "height", "align", "overlay", "textPlace", "shadeColor", "shadeLook", "videoPhone"]);
/** The settings that do something in a section as it is now: a layer lies over tiles with words on a picture, and a panel keeps its picture inside. */
export const usedFields = ({ type, settings, items, style }: ShopSection, { layout, banner }: { layout: Pick<ResolvedShopTheme["layout"], "categories" | "hero">; /** The shop's own picture for banners without one. */ banner?: ResolvedShopTheme["banner"] }) => SECTION_SPECS[type].fields.filter(({ key }) => {
  const look = !settings.categoryLook || settings.categoryLook === "theme" ? layout.categories : settings.categoryLook, hero = !settings.style || settings.style === "auto" ? layout.hero : settings.style;
  // Words under a slide have no picture behind them.
  const below = type === "slideshow" && settings.wordsAt === "below";
  // A picture alone has no words, no buttons and its own height; one whole link has no second one.
  if (type === "banner" && settings.press === "picture" && (settings.image || banner) && !settings.backVideo && POSTER_HAS_NO.has(key)) return false;
  // Uneven tiles have a shape and places of their own.
  if (settings.arrange === "bento" && ["view", "perRow", "arrowsAt", "shape", "nameAt", "cardGap", "rowGap"].includes(key)) return false;
  switch (key) {
    case "button2Label": case "button2Link": return settings.press !== "all";
    case "textPlace": return !below;
    case "overlay": case "shadeColor": case "shadeLook":
      switch (type) {
        case "categories": return items.some((item) => item.image) && look !== "chips" && look !== "round";
        case "collection_list": return settings.nameAt === "on" || settings.arrange === "bento";
        case "banner": return hero === "full" || !!settings.backVideo;
        default: return !below;
      }
    case "cardGap": case "rowGap": return type !== "categories" || (items.length > 0 && look !== "chips");
    case "toEdge": return reachesEdge(style);
    default: return true;
  }
});

/** Sections with a height of their own, so the look has none to set. */
export const OWN_HEIGHT: ReadonlySet<ShopSection["type"]> = new Set(["banner", "blocks"]);
/** A section with the look of another: not the name its links lead to or the days it shows, and no height it does not use. */
export const pasteStyle = (to: ShopSection, look: SectionStyle): SectionStyle | undefined =>
  styleOf({ ...look, anchor: to.style?.anchor, from: to.style?.from, until: to.style?.until, ...(OWN_HEIGHT.has(to.type) && { minHeight: undefined }) });

const DESIGN_KEYS: ReadonlySet<string> = new Set(Object.values(BLOCK_DESIGN_GROUPS).flat());
/** Whether a field is how a block looks; every other one is what it says or shows. */
export const isDesign = (field: ShopField): boolean => DESIGN_KEYS.has(field.key);
/** The settings of a block that can be other ones on phones, and the field each is kept in there. */
export const ON_PHONE: Readonly<Record<string, string>> = {
  align: "phoneAlign", width: "phoneWidth", above: "phoneAbove", pad: "phonePad", size: "phoneSize", textSize: "phoneTextSize", px: "phonePx", corners: "phoneCorners",
};
/** What a phone shows while a block has no value of its own there, as the shop draws it (design.ts). `side`: where its group puts it; `stacked`: its row is a column on phones. */
export function usualOnPhone(key: string, values: FieldValues, { side, stacked }: { side: string; stacked: boolean }): FieldValue | undefined {
  const value = values[key] ?? undefined, size = typeof value === "number" ? value : 0;
  switch (key) {
    case "align": return values.left === "yes" ? "left" : value ?? side;
    case "width": return stacked ? 100 : value;
    case "above": case "pad": return Math.round(size * 0.6);
    case "px": return size <= 20 ? size : Math.round(20 + (size - 20) * 0.45);
    default: return value;
  }
}

/** `left` goes with the alignment: on the left in a group that puts its blocks elsewhere. */
export const withoutLook = (item: FieldValues): FieldValues => Object.fromEntries(Object.entries(item).filter(([key]) => !DESIGN_KEYS.has(key) && key !== "left"));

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
    if (field.key === "align") { delete next.left; if (from.left && to.inGroup) next.left = from.left; }
  }
  return next;
}
