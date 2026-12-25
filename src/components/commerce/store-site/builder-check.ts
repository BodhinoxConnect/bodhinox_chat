/**
 * What is worth a look before the draft goes live: links that lead nowhere or to something hidden, pictures without a description, words
 * that are hard to read on their color, sections buyers would not see, and missing contact or policy details. It only tells. Pure, over the
 * draft and what the builder has loaded; what it cannot know (a product in a link, another site) is never called wrong.
 */
import { SHOP_DESIGN, type DesignGroup } from "@/lib/commerce/shop-design";
import { isSeeThrough, solidOn } from "@/lib/commerce/shop-color-value";
import { ownCssColors } from "@/lib/commerce/shop-css";
import { parseRichText } from "@/lib/commerce/shop-rich-text";
import { postsKey } from "@/lib/commerce/shop-section-data";
import {
  contentOf, drawnSection, groupsOver, isHidden, isPageSlug, MODULE_SPECS, moduleOf, pagesOn, partFields, SHOP_MODULE_IDS, TAB_COUNT, takesOwnCss, fieldsOf,
  type FieldValues, type ShopDocument, type ShopField, type ShopMenuLink, type ShopSection,
} from "@/lib/commerce/shop-sections";
import { colorCssVars, contrastRatio, readableOn, type ResolvedShopTheme } from "@/lib/commerce/shop-templates";
import type { ThemeEditorView } from "@/lib/commerce/shop-theme";
import { sectionLook } from "@/components/shop-public/design";
import type { SectionContext } from "@/components/shop-public/section-kit";
import { reviewsOf } from "@/components/shop-public/shop-reviews";
import { filled as isFilled } from "@/components/shop-public/shop-section-blocks";
import { usedFields } from "./builder-blocks";
import type { PreviewPage, Selection, SettingsTab, Workspace } from "./builder-context";
import { hardToRead } from "./builder-design";
import { sectionPages } from "./builder-links";
import { designOf, ownPageOf, sectionsOf } from "./builder-pages";

export const CHECK_GROUPS = ["unfinished", "link", "hidden", "empty", "missing", "contrast", "picture"] as const;
export type CheckGroup = (typeof CHECK_GROUPS)[number];
export type CheckWhy = "page" | "section" | "product" | "category" | "collection" | "hiddenPage" | "hiddenSection" | "someVisitors" | "hiddenCollection" | "contact" | "shipping" | "terms" | "palette" | "css" | "video" | "tabTitle" | "tabWords" | "popupLabel" | "popupWords" | "cssColor" | "cssOff" | "dates" | "noForm" | "noArticle";
export interface Finding {
  group: CheckGroup;
  why?: CheckWhy;
  /** Where it is, to open it. Without a page the one on the canvas stays. */
  workspace: Workspace;
  page?: PreviewPage;
  selection: Selection;
  tab?: SettingsTab;
  /** The section it is in, to name it, or the group of the shop's own design. */
  section?: ShopSection;
  design?: DesignGroup;
}
type Known = Pick<ThemeEditorView["preview"], "products" | "gone" | "tree" | "collections" | "whatsappPhone" | "facts" | "name" | "reviews" | "forms" | "posts">;

/** A product buyers cannot open: it was looked for and not found, and was not picked since. */
const isGone = (id: string, known: Known): boolean => known.gone.includes(id) && !known.products.some((p) => p.id === id);

/** What is wrong with a link of the shop; null when it is right, or when nobody here can know. `menu`: buyers never see an entry that leads to a hidden page. */
function linkTrouble(link: string, doc: ShopDocument, known: Known, menu: boolean): { group: "link" | "hidden"; why: CheckWhy } | null {
  if (!link.startsWith("/")) return null;
  const [path, anchor] = link.split("#"), [, kind, id] = path.split("/");
  let sections: readonly ShopSection[] = doc.sections;
  if (kind === "p") return isGone(id, known) ? { group: "link", why: "product" } : null;
  if (kind === "c") return known.tree.some((c) => c.id === id) ? null : { group: "link", why: "category" };
  if (kind === "collections") {
    const collection = known.collections.find((c) => c.slug === id);
    return !collection ? { group: "link", why: "collection" } : collection.published ? null : { group: "hidden", why: "hiddenCollection" };
  }
  if (kind === "pages") {
    if (isPageSlug(id)) return (id === "about" || id === "contact" || id === "faq") && !pagesOn(contentOf(doc))[id] ? { group: "link", why: "page" } : null;
    const page = doc.customPages?.find((p) => p.slug === id);
    if (!page) return { group: "link", why: "page" };
    if (page.hidden) return menu ? null : { group: "hidden", why: "hiddenPage" };
    ({ sections } = page);
  } else if (path !== "/") return null;
  if (!anchor) return null;
  const named = sections.filter((s) => s.style?.anchor === anchor);
  if (!named.length) return { group: "link", why: "section" };
  const shown = named.filter((s) => !s.hidden);
  return !shown.length ? { group: "hidden", why: "hiddenSection" } : shown.every((s) => s.visitors) ? { group: "hidden", why: "someVisitors" } : null;
}

/** The links in a marked text. */
const linksIn = (text: string | null): string[] => (text ? parseRichText(text).flatMap((b) => b.lines.flat().flatMap((piece) => piece.link ?? [])) : []);

/** The words, options and pictures of one part, looked at field by field. */
function partTroubles(fields: readonly ShopField[], values: FieldValues, doc: ShopDocument, known: Known): Pick<Finding, "group" | "why">[] {
  const found: (Pick<Finding, "group" | "why"> | null)[] = [];
  const gone = (why: CheckWhy, there: boolean) => found.push(there ? null : { group: "link", why });
  for (const field of fields) {
    const value = values[field.key];
    if (typeof value !== "string" || !value) continue;
    switch (field.kind) {
      case "link":
        // The link of a button without words is not drawn, unless the whole banner or slide is the link.
        if ((field.key === "buttonLink" && (values.press === "all" || values.press === "picture")) || !/^button\d?Link$/.test(field.key) || values[field.key.replace("Link", "Label")]) found.push(linkTrouble(value, doc, known, false));
        break;
      case "text": if (field.rich) for (const link of linksIn(value)) found.push(linkTrouble(link, doc, known, false)); break;
      case "product": gone("product", !isGone(value, known)); break;
      // A collection wins over the category beside it.
      case "category": if (!values.collection) gone("category", known.tree.some((c) => c.id === value)); break;
      case "collection": {
        const collection = known.collections.find((c) => c.id === value);
        if (collection && !collection.published) found.push({ group: "hidden", why: "hiddenCollection" });
        else gone("collection", !!collection);
        break;
      }
      // An icon beside words says nothing more than they do.
      case "image": if (field.key === "image" && fields.some((f) => f.key === "alt") && !values.alt && !(values.kind === "icon" && values.text)) found.push({ group: "picture" });
    }
  }
  return found.filter((f) => f !== null);
}

/** What buyers need to find in a section for it to be there at all; one of each list. A type that is not named always shows something, or says itself that it does not. */
const NEEDS: Partial<Record<ShopSection["type"], string[][]>> = {
  image_text: [["image", "heading", "text"]], video: [["video"]], text: [["heading", "text"]], announcement: [["text"]], offer: [["heading"], ["endsAt"]], featured_product: [["product"]],
  before_after: [["before"], ["after"]], lookbook: [["image"]], quote: [["quote"]], form: [["form"]],
};
/** The same for at least one of its repeated blocks. */
const ITEM_NEEDS: typeof NEEDS = {
  slideshow: [["image", "heading", "backVideo"]], testimonials: [["quote"]], faq: [["question"], ["answer"]], trust_badges: [["text"]], logo_strip: [["image"]], gallery: [["image"]], columns: [["image", "heading", "text"]],
  collage: [["image"]], collection_list: [["collection"]], stats: [["value"]], marquee: [["text", "image"]], steps: [["heading", "text"]], content_tabs: [["label"]], branches: [["name"]],
};
const has = (values: FieldValues, needs: string[][]): boolean => needs.every((any) => any.some((key) => !!values[key]));

/** A list of products whose collection or category is there: which products are in it, the builder does not all know. */
const hasList = (item: FieldValues, ctx: SectionContext): boolean => item.kind === "products"
  && (item.collection ? !!ctx.collections?.[item.collection as string] : !!item.category && ctx.tree.some((c) => c.id === item.category));

/** Reviews that were looked for and are not there. Those of a scope that was picked since the draft was saved are not known. */
const noReviews = (values: FieldValues, ctx: SectionContext): boolean => reviewsOf(values, ctx)?.latest.length === 0;

/** A form or articles section with nothing live to show. What the builder was not told about is never called wrong. */
function nothingLive({ type, settings }: ShopSection, known: Known): "noForm" | "noArticle" | null {
  if (type === "form") return !settings.form || (known.forms && !known.forms[settings.form as string]) ? "noForm" : null;
  return type === "blog_posts" && known.posts?.[postsKey(settings)]?.length === 0 ? "noArticle" : null;
}

/** Whether buyers see nothing of a section, which is there in the builder only. */
export function isEmptySection(section: ShopSection, ctx: SectionContext): boolean {
  const { type, settings, items } = section;
  if (type === "whatsapp" || type === "signup") return !ctx.whatsappPhone;
  if (type === "shop_reviews") return noReviews(settings, ctx);
  if (type === "blocks") return !settings.image && !settings.backVideo && !items.some((item, i) => item.kind !== "group" && !isHidden(items, i) && (hasList(item, ctx) || (item.kind === "reviews" ? !noReviews(item, ctx) : isFilled(item, ctx, items))));
  const needs = NEEDS[type], each = ITEM_NEEDS[type];
  return (!!needs && !has(settings, needs)) || (!!each && !items.some((item) => has(item, each)));
}

/** Sections whose words can lie on a box of their own color, or on their own picture. */
const OWN_BOX: ReadonlySet<ShopSection["type"]> = new Set(["banner", "slideshow", "announcement", "offer", "whatsapp", "signup", "marquee", "lookbook", "video", "collage", "categories"]);
/** Blocks whose text color is not that of words on what is behind them. */
const NOT_WORDS: ReadonlySet<unknown> = new Set(["line", "icon", "image", "video", "product", "products", "group", "search", "reviews"]);
/** Blocks with a color of their own behind their words, unless they are an outline or plain. */
const FILLED: ReadonlySet<unknown> = new Set(["button", "label"]);

/** Which words of a section were given a color that is hard to read: null for the section's own, else the block. Over a picture nobody knows. */
export function weakWords(given: ShopSection, { colors, design }: Pick<ResolvedShopTheme, "colors" | "design">): (number | null)[] {
  const section = drawnSection(given, colors), { type, style, settings, items } = section;
  const look = sectionLook(style, colors, { picture: "x", full: false, box: false, inside: false, design });
  if (look.pictured || (type === "blocks" && (settings.image || settings.backVideo))) return [];
  const { background, surface } = look.on, weak: (number | null)[] = [];
  const words = style?.textColor;
  if (words && (look.backed || !OWN_BOX.has(type) || (type === "slideshow" && settings.wordsAt === "below")) && contrastRatio(words, background) < 4.5) weak.push(null);
  if (type !== "blocks") return weak;
  const column = settings.box === "card" ? surface : background;
  items.forEach((item, i) => {
    const color = item.textColor as string | null | undefined, fill = item.fill as string | null | undefined;
    if (!color || NOT_WORDS.has(item.kind) || isHidden(items, i)) return;
    const around = groupsOver(items, i).map((g) => items[g]);
    const painted = around.findIndex((g) => g.image || g.fill);
    if (!fill && ((painted >= 0 && around[painted].image) || item.kind === "chat" || (item.kind === "popup" && (item.tone === "filled" || item.tone === "accent")) || (FILLED.has(item.kind) && !["outline", "plain"].includes(String(item.tone ?? "filled"))))) return;
    const behind = painted >= 0 && !around[painted].image ? solidOn(around[painted].fill as string, column) : column;
    // Large letters can be read with less.
    const least = item.kind === "heading" && item.size !== "small" ? 3 : 4.5;
    if (contrastRatio(color, fill ? solidOn(fill, behind) : behind) < least) weak.push(i);
  });
  return weak;
}

/** A part of a tabs block, or a window, that buyers do not see because the other half is not written. */
function halfWritten(item: FieldValues): "tabTitle" | "tabWords" | "popupLabel" | "popupWords" | null {
  if (item.kind === "popup") return !item.buttonLabel === !(item.heading || item.text || item.image) ? null : item.buttonLabel ? "popupWords" : "popupLabel";
  if (item.kind !== "tabs") return null;
  for (let n = 1; n <= TAB_COUNT; n++) if (!item[`tab${n}`] !== !item[`tabText${n}`]) return item[`tab${n}`] ? "tabWords" : "tabTitle";
  return null;
}

/** Sections whose smaller words are on their pictures: there only their title is on the section itself. */
const ON_PICTURES: ReadonlySet<ShopSection["type"]> = new Set(["video", "collage"]);
/** What words of their own lie on: several colors for a blend, null where nobody knows. */
interface Ground { backs: string[] | null; ink: string }

/** Whether the owner's own CSS makes words hard to read, where both colors are known: not over pictures. Every color of a blend counts, and so does the one under the pointer. */
export function weakCss(given: ShopSection, { colors, design, banner, layout }: ResolvedShopTheme): boolean {
  const { type, style, settings, items } = drawnSection(given, colors);
  if (!style?.css) return false;
  const look = sectionLook(style, colors, { picture: "x", full: false, box: false, inside: false, design }), { on } = look, names = colorCssVars(on);
  const laid = (fills: string[], under: string[] | null) => fills.flatMap((fill) => (isSeeThrough(fill) ? under?.map((back) => solidOn(fill, back)) ?? [] : [fill]));
  const low = (ink: string, backs: string[] | null, least = 4.5) => !!backs?.some((back) => contrastRatio(ink, back) < least);
  const picture = settings.image ?? banner, hero = !settings.style || settings.style === "auto" ? layout.hero : settings.style;
  const tiles = !settings.categoryLook || settings.categoryLook === "theme" ? layout.categories : settings.categoryLook;
  return (["phone", "wide"] as const).some((width) => {
    const paints = ownCssColors(style.css!, names, width), { section = {} } = paints;
    // A blend of the section's own fields lies over a background from the CSS.
    const backs = look.pictured ? null : section.backs && style.back !== "blend" ? laid(section.backs, [colors.background]) : [on.background];
    // The color of the section's own field is in its style, where no rule reaches.
    const ink = style.textColor ?? section.color ?? on.text, page: Ground = { backs, ink };
    const filled = (color: string): Ground => ({ backs: [color], ink: readableOn(color) }), hidden: Ground = { backs: null, ink };
    const panel: Ground = { backs: [on.surface], ink };
    const ground = type === "whatsapp" ? (look.painted ? page : panel)
      : type === "blocks" ? (settings.box === "card" ? panel : settings.image || settings.backVideo ? hidden : page)
        : type === "banner" ? (settings.backVideo || (picture && (hero === "full" || settings.press === "picture")) ? hidden : picture && hero === "split" ? panel : look.backed ? page : filled(on.primary))
          : type === "slideshow" && settings.wordsAt === "below" ? page : type === "slideshow" ? (items.every((item) => item.image) ? hidden : filled(on.primary))
            : look.backed ? page : type === "announcement" ? filled(on.accent) : type === "offer" ? filled(on.primary) : page;
    if ((section.color || section.backs) && ground.ink === ink && low(ink, ground.backs)) return true;
    return (["h1", "h2", "h3", "text", "link", "button"] as const).some((name) => {
      const button = name === "button", around = name !== "h1" && name !== "h2" && !button && (ON_PICTURES.has(type) || (type === "collection_list" && (settings.nameAt === "on" || settings.arrange === "bento"))) ? hidden : ground;
      return [paints[name], paints[`${name}:hover`] && { ...paints[name], ...paints[`${name}:hover`] }].some((part) => {
        if (!part) return false;
        // The categories are links on tiles of their own.
        const behind = name !== "link" || type !== "categories" || tiles === "round" ? around.backs : tiles === "chips" ? [on.surface] : items.some((item) => item.image) ? null : [on.accent];
        // Nobody knows which button it is, so only both colors together count.
        const color = part.color ?? (button ? null : around.ink), under = part.backs ? laid(part.backs, behind) : button ? null : behind;
        return !!color && low(color, under, name.startsWith("h") ? 3 : 4.5);
      });
    });
  });
}

/** What waits in a field of a section because it cannot be used yet (builder-unfinished.ts). */
export type Waits = (section: ShopSection, field: "css" | "backVideo") => boolean;

/** Everything worth a look. A check that fails finds nothing: it never stands between the owner and publishing. */
export function checkDraft(doc: ShopDocument, theme: ResolvedShopTheme, known: Known, waits?: Waits): Finding[] {
  try { return lookThrough(doc, theme, known, waits); } catch { return []; }
}

/** In the order of the pages. */
export function lookThrough(doc: ShopDocument, theme: ResolvedShopTheme, known: Known, waits: Waits = () => false): Finding[] {
  const found: Finding[] = [], seen = new Set<string>();
  const ctx = {
    products: known.products, collections: Object.fromEntries(known.collections.map((c) => [c.id, c])), tree: known.tree, reviews: known.reviews, whatsappPhone: known.whatsappPhone, contact: doc.footer.contact,
    shopName: known.name, theme, image: (ref: string | null) => ref,
  } as unknown as SectionContext;

  for (const page of sectionPages(doc)) {
    const design = designOf(doc, page);
    // Nobody can open a hidden page, or a design that is for nothing.
    if (ownPageOf(doc, page)?.hidden || (design && !design.categories.length && !design.products.length && !design.collections.length)) continue;
    for (const section of sectionsOf(doc, page)) {
      if (section.hidden) continue;
      // Linked copies say the same: one line for all of them.
      const linked = section.linked && `${section.linked}.${section.type}`;
      if (linked && seen.has(linked)) continue;
      if (linked) seen.add(linked);
      const add = (item: number | undefined, trouble: Pick<Finding, "group" | "why">, tab: SettingsTab = "content") =>
        found.push({ ...trouble, workspace: "sections", page, selection: { kind: "section", id: section.id, item }, tab, section });
      if (waits(section, "backVideo")) add(undefined, { group: "unfinished", why: "video" });
      if (!takesOwnCss(page, section)) { if (section.style?.css) add(undefined, { group: "unfinished", why: "cssOff" }, "design"); }
      else {
        if (waits(section, "css")) add(undefined, { group: "unfinished", why: "css" }, "design");
        if (weakCss(section, theme)) add(undefined, { group: "contrast", why: "cssColor" }, "design");
      }
      section.items.forEach((item, i) => { const half = isHidden(section.items, i) ? null : halfWritten(item); if (half) add(i, { group: "unfinished", why: half }); });
      // Buyers would never see it: its time is over before it begins.
      const { from, until } = section.style ?? {};
      if (from && until && Date.parse(until) <= Date.parse(from)) add(undefined, { group: "unfinished", why: "dates" }, "design");
      const bare = nothingLive(section, known);
      if (bare) add(undefined, { group: "empty", why: bare });
      else if (isEmptySection(section, ctx)) add(undefined, { group: "empty" });
      // A setting that does nothing now, like the second button of a banner that is one link, has nothing wrong.
      for (const trouble of partTroubles(usedFields(section, theme), section.settings, doc, known)) add(undefined, trouble);
      section.items.forEach((item, i) => { if (!isHidden(section.items, i)) for (const trouble of partTroubles(partFields(section, i), section.settings.press === "all" ? { ...item, press: "all" } : item, doc, known)) add(i, trouble); });
      for (const at of weakWords(section, theme)) add(at ?? undefined, { group: "contrast" }, "design");
    }
  }

  const menu = (links: readonly ShopMenuLink[], selection: Selection) => {
    for (const { link, under, wide, picture } of links) for (const target of [link, ...(under ?? []).map((u) => u.link), ...(wide && picture?.link ? [picture.link] : [])]) {
      const trouble = linkTrouble(target, doc, known, true);
      if (trouble) found.push({ ...trouble, workspace: "sections", selection });
    }
  };
  menu(doc.menu, { kind: "header" });
  menu([...doc.footer.links, ...(doc.footer.columns ?? []).flatMap((c) => c.links)], { kind: "footer" });
  const { phone, email, address } = doc.footer.contact;
  if (!phone && !email && !address) found.push({ group: "missing", why: "contact", workspace: "sections", selection: { kind: "footer" } });

  for (const id of SHOP_MODULE_IDS) {
    const entry = moduleOf(doc.modules, id), spec = MODULE_SPECS[id];
    if (!entry.on) continue;
    const add = (item: number | undefined) => (trouble: Pick<Finding, "group" | "why">) => found.push({ ...trouble, workspace: "modules", selection: { kind: "module", id, item } });
    partTroubles(spec.fields, entry.settings, doc, known).forEach(add(undefined));
    entry.items.forEach((item, i) => partTroubles(fieldsOf(spec.items, item), item, doc, known).forEach(add(i)));
  }

  const { pages, policies } = doc;
  const texts = [["about", pages.about.body], ["contact", pages.contact.body], ...pages.faq.items.map(({ answer }) => ["faq", answer] as const), ...Object.entries(policies)] as ["about", string | null][];
  for (const [slug, text] of texts) for (const link of linksIn(text)) {
    const trouble = linkTrouble(link, doc, known, false);
    if (trouble) found.push({ ...trouble, workspace: "pages", page: slug, selection: { kind: "page", slug } });
  }
  // The shop writes these pages from its settings; without them there is nothing in them that helps a buyer.
  const { shippingRates, legalName, address: office } = known.facts;
  const policy = (slug: "shipping" | "terms") => found.push({ group: "missing", why: slug, workspace: "pages", page: slug, selection: { kind: "page", slug } });
  if (!shippingRates.length && !policies.shipping) policy("shipping");
  if (!legalName && !office && !policies.terms) policy("terms");

  const { colors } = theme;
  if (contrastRatio(colors.text, colors.background) < 4.5 || contrastRatio(colors.text, colors.surface) < 4.5) found.push({ group: "contrast", why: "palette", workspace: "theme", selection: null });
  for (const design of Object.keys(SHOP_DESIGN) as DesignGroup[]) if (hardToRead(design, theme, moduleOf(doc.modules, "promo_bar").on)) {
    // The colors of the announcement and the offer bar are in the header's settings.
    const part = design === "header" || design === "news" ? "header" : design === "footer" ? design : null;
    found.push({ group: "contrast", design, workspace: part ? "sections" : "theme", selection: part && { kind: part } });
  }
  const emptied = theme.design?.cart?.emptyLink, trouble = emptied && linkTrouble(emptied, doc, known, false);
  if (trouble) found.push({ ...trouble, design: "cart", workspace: "theme", selection: null });
  return found;
}
