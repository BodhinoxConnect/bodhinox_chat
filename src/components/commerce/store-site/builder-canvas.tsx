"use client";

/**
 * The builder's canvas: the shop drawn from the draft by its own components, at the width of a computer, tablet or phone
 * (scaled down to fit). Pointing at a part names it; clicking selects it for editing. The selected section has its tools on
 * the canvas, its words can be typed over right there, and a "+" between sections adds one. A right click (Shift+F10, the menu key) gives
 * a section's or block's menu. In browse mode the links open their page of the builder instead. Nothing in the preview opens, buys or stores anything.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ArrowDown, ArrowUp, Copy, CornerLeftUp, EyeOff, GripVertical, ImageUp, Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { CartLines } from "@/components/shop-public/cart-lines";
import { priceText } from "@/components/shop-public/price-text";
import { ProductBuy } from "@/components/shop-public/product-buy";
import { ReviewsBlock, TogetherBlock } from "@/components/shop-public/product-extras";
import { AccountSignIn } from "@/components/shop-public/account-sign-in";
import { LandingPage } from "@/components/shop-public/landing-page";
import { ProductList } from "@/components/shop-public/product-list";
import { leadAttributes, ShopFrameView, type FrameShop } from "@/components/shop-public/shop-frame";
import type { ShopT } from "@/components/shop-public/shop-link";
import { ShopMissingView } from "@/components/shop-public/shop-missing";
import { ShopPageView } from "@/components/shop-public/shop-page";
import { OrderTracking } from "@/components/shop-public/order-tracking";
import { ShopLockView } from "@/components/shop-public/shop-lock-view";
import { screenWords } from "@/components/shop-public/screen-words";
import type { OrderTrackingView } from "@/lib/commerce/order-tracking";
import shopCss from "@/components/shop-public/shop.module.css";
import { ShopSectionsView } from "@/components/shop-public/shop-sections";
import type { ExtraContext } from "@/components/shop-public/shop-sections-new";
import type { PublicProduct } from "@/lib/commerce/shop-products";
import { shownFooter } from "@/lib/commerce/shop-menu";
import { offersFor, runningOffers } from "@/lib/commerce/shop-offers";
import { chatOnLeft, contentOf, drawnSection, groupsOver, isModuleId, isPageSlug, moduleOf, pagesOn, partFields, shownLinks, type ShopModuleId } from "@/lib/commerce/shop-sections";
import { STEADY_MS } from "./builder-blocks";
import { useBuilder, type Device, type Selection } from "./builder-context";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { startDrag, type Dragged, type Line } from "./builder-drag";
import { canMove, duplicateItem, moveItem, removeItem, stepItem } from "./builder-groups";
import { designOf, exampleOf, hasMainSettings, listPageOf, mainPageOf, ownPageOf, placesOf, productPageOf, sectionPageOf, sectionsOf, underHeader, type Chosen, type PreviewPage } from "./builder-pages";
import { browseTarget, type BrowseTarget } from "./builder-browse";
import { CanvasMenu, type CanvasMenuAt } from "./builder-canvas-menu";
import { RichTools } from "./builder-rich";
import { startTyping, typingFieldAt, withTyped } from "./builder-typing";

/** The widest computer shows a shop whose pages are set to "wide" (84rem) as wide as it is. */
const WIDTH: Record<Device, number> = { desktop: 1440, tablet: 820, phone: 390 };
/** The narrowest computer: the shop's widest layout starts at 1024 (and the scroll bar takes 10), and it is easier to read than a wider one scaled down more. */
const DESKTOP_MIN = 1040;

type Box = { left: number; top: number; width: number; height: number };
const same = (a: Selection, b: Selection) => a?.kind === b?.kind && JSON.stringify({ ...a, item: undefined, col: undefined }) === JSON.stringify({ ...b, item: undefined, col: undefined });

/** The part of the shop an element belongs to. */
function partAt(target: EventTarget | null): Selection {
  if (!(target instanceof Element)) return null;
  const id = target.closest<HTMLElement>("[data-module]")?.dataset.module;
  if (isModuleId(id)) return { kind: "module", id };
  const section = target.closest<HTMLElement>("[data-section]");
  if (section?.dataset.section) {
    const item = target.closest<HTMLElement>("[data-item]")?.dataset.item;
    const col = target.closest<HTMLElement>("[data-col]");
    return { kind: "section", id: section.dataset.section, item: item === undefined ? undefined : Number(item),
      ...(col && !col.querySelector("[data-item]") && { col: Number(col.dataset.col) }) };
  }
  // Only the main part of some pages has settings of its own.
  if (target.closest("[data-main-settings]")) return { kind: "main" };
  const part = target.closest<HTMLElement>("[data-part]")?.dataset.part;
  return part === "footer" ? { kind: "footer" } : part ? { kind: "header" } : null;
}

/** The selected block on the canvas. */
const itemSelector = (part: Selection): string | null => (part?.kind === "section" && part.item !== undefined ? `[data-section="${part.id}"] [data-item="${part.item}"]` : null);
const selectorOf = (part: Selection): string | null =>
  part?.kind === "section" ? `[data-section="${part.id}"]` : part?.kind === "module" ? `[data-module="${part.id}"]`
    : part?.kind === "main" ? "[data-main-settings]" : part?.kind === "header" || part?.kind === "footer" ? `[data-part="${part.kind}"]` : null;

/** What the shop's own header covers at the top of the canvas, with room for the name of the selected part. */
const coveredTop = (root: HTMLElement): number => (root.querySelector<HTMLElement>('[data-part="header"]')?.offsetHeight ?? 0) + 36;

export function Canvas({ device, zoom = 1, onAdd, onPick, onSettings, browse, example }: {
  device: Device; /** The share of the true size (1 is as large as fits). */ zoom?: number; onAdd: (at: number, above?: boolean) => void; /** A part was picked on the page. */ onPick: () => void;
  /** Given while the settings are hidden: brings them back. */ onSettings?: () => void;
  /** Given in browse mode. */ browse?: { onLink: (target: BrowseTarget) => void; onExit: () => void };
  /** What the owner picked to see the product page and the lists with. */ example?: Chosen;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { view, doc, sections, sectionPage, selection, select, setWorkspace, page, canEdit, placeSection, stepSection, duplicateSection, removeSection, setSection, pickImage } = useBuilder();
  const [menu, setMenu] = useState<CanvasMenuAt | null>(null);
  const tShop = useTranslations("ShopPublic");
  const outer = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const pressed = useRef(-STEADY_MS);
  const pointedAt = useRef<HTMLElement | null>(null);
  const [hovered, setHovered] = useState<Selection>(null);
  const [boxes, setBoxes] = useState<{ selected: Box | null; hovered: Box | null; item: Box | null; typing: Box | null }>({ selected: null, hovered: null, item: null, typing: null });
  /** Where a dragged section or block would land. */
  const [line, setLine] = useState<Line | null>(null);
  /** The marked text being typed in: its tools float beside it. */
  const writing = useRef<HTMLElement | null>(null);
  const [rich, setRich] = useState(false);

  useLayoutEffect(() => {
    const el = outer.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(timer);
      const wait = pressed.current + STEADY_MS - performance.now();
      if (wait > 0) timer = setTimeout(update, wait);
      else setSize({ width: el.clientWidth, height: el.clientHeight });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, []);

  const width = device === "desktop" ? Math.min(WIDTH.desktop, Math.max(DESKTOP_MIN, size.width)) : WIDTH[device];
  const scale = Math.min(zoom, size.width ? size.width / width : 1);

  /** Where a part is on the canvas, in the canvas's own pixels. */
  const boxOf = useCallback((of: string | HTMLElement | null): Box | null => {
    const el = typeof of === "string" ? scroller.current?.querySelector(of) : of;
    const root = outer.current;
    if (!el || !root) return null;
    const a = el.getBoundingClientRect();
    // Not shown on this page, like the header of a page without one.
    if (!a.width && !a.height) return null;
    const b = root.getBoundingClientRect();
    return { left: a.left - b.left, top: a.top - b.top, width: a.width, height: a.height };
  }, []);
  const measure = useCallback(() => setBoxes({
    selected: boxOf(selectorOf(selection)), hovered: same(hovered, selection) ? null : boxOf(selectorOf(hovered)), item: boxOf(itemSelector(selection)), typing: boxOf(writing.current),
  }), [boxOf, selection, hovered]);

  // Measured again whenever something can move: the draft, the page, the size, a picture that loads, a scroll.
  useLayoutEffect(() => { measure(); }, [measure, doc, page, device, size.width, zoom, rich]);
  useEffect(() => {
    const content = scroller.current?.firstElementChild;
    if (!content) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(content);
    return () => observer.disconnect();
  }, [measure]);

  // Another page starts at its top.
  useEffect(() => { scroller.current?.scrollTo({ top: 0 }); }, [page]);

  // A part picked in a list scrolls into view; one picked on the canvas already is.
  const picked = useRef<string | null>(null);
  const part = selection;
  const target = selectorOf(part);
  // Moved over the main part or under it, a section is a page away: the canvas goes with it.
  const over = part?.kind === "section" && !!sections.find((s) => s.id === part.id)?.above;
  useEffect(() => {
    if (!target || picked.current === target) { picked.current = null; return; }
    const el = scroller.current?.querySelector(target);
    const root = scroller.current;
    if (!el || !root) return;
    const a = el.getBoundingClientRect();
    const b = root.getBoundingClientRect();
    const covered = part?.kind === "section" ? coveredTop(root) : 60;
    if (a.top < b.top + covered * scale || a.top > b.bottom - 80) root.scrollBy({ top: (a.top - b.top) / scale - covered, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new selection or side scrolls, not a new size
  }, [target, over]);

  // On a phone the settings take half the screen: bring the selected part to the top of what is left.
  useEffect(() => {
    const root = scroller.current;
    const el = target && size.height < 460 ? root?.querySelector(target) : null;
    if (!root || !el) return;
    root.scrollBy({ top: (el.getBoundingClientRect().top - root.getBoundingClientRect().top) / scale - (part?.kind === "section" ? coveredTop(root) : 80) });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when the room shrinks or another part is picked
  }, [target, size.height]);

  const index = selection?.kind === "section" ? sections.findIndex((s) => s.id === selection.id) : -1;
  const label = (part: Selection): string => {
    if (part?.kind === "section") { const s = sections.find((x) => x.id === part.id); return s ? s.name ?? t(`sections.${s.type}`) : ""; }
    if (part?.kind === "module") return t(`modules.${part.id}.name` as never);
    if (part?.kind === "main") return t(`mainPart.${mainPageOf(doc, page) ?? "product"}`);
    return part?.kind === "footer" ? t("footer") : t("header");
  };

  // The newest sections, for words typed while something else changed.
  const latest = useRef(sections);
  useEffect(() => { latest.current = sections; }, [sections]);
  const wordsAt = (el: Element, part: Selection) => (canEdit && part?.kind === "section"
    ? typingFieldAt(el, sections.find((s) => s.id === part.id), part.item, (key) => (tShop.has(`sample.${key}` as never) ? tShop(`sample.${key}` as never) : null)) : null);
  const type = (el: HTMLElement, part: Selection, point: { x: number; y: number }) => {
    const found = wordsAt(el, part);
    const section = found && sections.find((s) => s.id === found.field.section);
    if (!section) return;
    const { field } = found;
    const saved = (field.item === undefined ? section.settings : section.items[field.item])[field.key];
    const started = startTyping(found, typeof saved === "string" ? saved : null, point, (value) => {
      writing.current = null;
      setRich(false);
      const now = latest.current.find((s) => s.id === field.section);
      if (now && value !== undefined) setSection(now.id, withTyped(now, field, value));
    });
    if (started && field.rich) { writing.current = found.el; setRich(true); }
  };

  // The selected section's picture (or its selected block's), when there is just one to change.
  const pictureOf = () => {
    const section = sections[index];
    if (!section || selection?.kind !== "section") return null;
    const item = selection.item !== undefined && section.items[selection.item] ? selection.item : undefined;
    const keys = partFields(section, item).filter((f) => f.kind === "image" && f.key !== "phoneImage" && f.key !== "cover").map((f) => f.key);
    if (keys.length !== 1) return null;
    // A group is a place for blocks first, and an icon or a window needs no picture: the first one is added in the settings.
    if (item !== undefined && !section.items[item].image && (section.type === "trust_badges" || ["group", "icon", "popup"].includes(String(section.items[item].kind)))) return null;
    return () => pickImage((ref) => {
      const now = latest.current.find((s) => s.id === section.id);
      if (now) setSection(now.id, withTyped(now, { item, key: keys[0] }, ref));
    });
  };
  const changePicture = canEdit ? pictureOf() : null;

  /** The menu of a section or block, at a place in the window. */
  const openMenu = (part: Selection, x: number, y: number): boolean => {
    if (!canEdit || browse || part?.kind !== "section") return false;
    picked.current = selectorOf(part);
    select(part);
    onPick();
    setWorkspace("sections");
    setMenu({ x, y, id: part.id, item: part.item });
    return true;
  };
  // Shift+F10 and the menu key open it for what is selected, from the page or from its line in the outline (a block's line has its own).
  const byKey = useRef<() => boolean>(() => false);
  useEffect(() => {
    byKey.current = () => {
      const at = boxes.item ?? boxes.selected, root = outer.current?.getBoundingClientRect();
      return !!at && !!root && openMenu(selection, root.left + Math.max(0, at.left) + 8, root.top + Math.max(0, at.top) + 8);
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) return;
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable], [role=dialog], [role=menu], [data-line*=":"]')) return;
      if (!byKey.current()) return;
      e.preventDefault();
      // Some browsers ask for their own menu as well.
      const stop = (event: Event) => event.preventDefault();
      window.addEventListener("contextmenu", stop, true);
      window.setTimeout(() => window.removeEventListener("contextmenu", stop, true), 300);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /** Browse mode: a link opens its page of the builder, or goes to its place on this one. */
  const follow = (el: HTMLElement) => {
    const href = el.closest("a")?.getAttribute("href");
    if (!href || !browse) return;
    const { preview } = view;
    const target = browseTarget(href, { handle: preview.handle, products: preview.products, categories: preview.categories, tree: preview.tree, collections: preview.collections }, doc);
    if (!target) { toast(t("browse.noPage"), { id: "browse" }); return; }
    if (target.page) browse.onLink(target);
    else scroller.current?.querySelector(`[id="${CSS.escape(target.anchor!)}"]`)?.scrollIntoView({ block: "start" });
  };

  const drag = (what: Dragged) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || !scroller.current || !outer.current) return;
    e.preventDefault();
    startDrag(e.currentTarget, e.pointerId, what, scroller.current, outer.current, scale, setLine, (landing) => {
      if (landing.kind === "section") {
        if (what.kind === "section") placeSection(what.id, landing.before);
        return;
      }
      const section = what.kind === "item" ? latest.current.find((s) => s.id === what.section) : null;
      if (!section || what.kind !== "item") return;
      const { items, at } = moveItem(section, what.item, landing.place);
      if (items !== section.items && !setSection(section.id, { items })) return;
      select({ kind: "section", id: section.id, item: at });
    });
  };

  // The selected block's own tools; without a block they are the section's.
  const section = index >= 0 ? sections[index] : null;
  const item = section && selection?.kind === "section" && selection.item !== undefined && section.items[selection.item] ? selection.item : null;
  const toItem = (next: { items: typeof sections[number]["items"]; at: number | null } | null) => {
    if (!next || !section || !setSection(section.id, { items: next.items })) return;
    select({ kind: "section", id: section.id, item: next.at ?? undefined });
  };
  const around = section && item !== null ? groupsOver(section.items, item)[0] : undefined;
  const places = placesOf(doc, sectionPage);
  const tools = !canEdit || !section ? null : item !== null ? (
    <>
      <Grip label={t("dragBlock")} onPointerDown={drag({
        kind: "item", section: section.id, item, can: (place) => canMove(section, item, place), groupOf: (i) => (section.items[i]?.groupId as string | undefined) ?? null,
      })} />
      {around !== undefined && <Tool label={t("blockMenu.around")} onClick={() => select({ kind: "section", id: section.id, item: around })}><CornerLeftUp /></Tool>}
      {changePicture && <Tool label={t("swapPicture")} onClick={changePicture}><ImageUp /></Tool>}
      <Tool label={t("moveUp")} disabled={!stepItem(section, item, -1)} onClick={() => toItem(stepItem(section, item, -1))}><ArrowUp /></Tool>
      <Tool label={t("moveDown")} disabled={!stepItem(section, item, 1)} onClick={() => toItem(stepItem(section, item, 1))}><ArrowDown /></Tool>
      <Tool label={t("duplicate")} disabled={!duplicateItem(section, item)} onClick={() => toItem(duplicateItem(section, item))}><Copy /></Tool>
      <Tool label={t("removeItem")} disabled={!removeItem(section, item)} onClick={() => toItem(removeItem(section, item))}><Trash2 /></Tool>
    </>
  ) : (
    <>
      <Grip label={t("dragSection", { name: label(selection) })} onPointerDown={drag({ kind: "section", id: section.id })} />
      {changePicture && <Tool label={t("swapPicture")} onClick={changePicture}><ImageUp /></Tool>}
      <Tool label={t("moveUp")} disabled={places[0] === section.id} onClick={() => stepSection(section.id, -1)}><ArrowUp /></Tool>
      <Tool label={t("moveDown")} disabled={places.at(-1) === section.id} onClick={() => stepSection(section.id, 1)}><ArrowDown /></Tool>
      <Tool label={t("duplicate")} onClick={() => duplicateSection(section.id)}><Copy /></Tool>
      <Tool label={t("hide")} onClick={() => setSection(section.id, { hidden: true })}><EyeOff /></Tool>
      <Tool label={t("remove")} onClick={() => removeSection(section.id)}><Trash2 /></Tool>
    </>
  );
  // While something is dragged the tools are only unseen: the handle being held is one of them, and must stay on the page.
  const framed = item !== null ? boxes.item : boxes.selected;
  const settings = onSettings && <Tool label={t("openSettings")} onClick={onSettings}><SlidersHorizontal /></Tool>;
  const toolbar = tools && !rich && framed && (
    // A section has its tools in the middle under it, or at the bottom of what is in view of it. A low block has no room inside, so they
    // sit above it. Either way its words stay readable.
    <div className={cn(item !== null
      ? framed.height < 88 && framed.top > 44 ? "absolute bottom-full right-0" : "sticky top-0 flex items-start justify-end"
      : framed.top + framed.height + 76 < size.height ? "absolute inset-x-0 top-full flex justify-center pt-5"
      : framed.height < 120 ? "absolute inset-x-0 bottom-full flex justify-center pb-5"
      : "flex h-full flex-col items-center justify-end pb-5 pointer-coarse:pb-7", line && "opacity-0")}>
      <div role="toolbar" aria-label={label(selection)}
        className={cn("pointer-events-auto hidden rounded-lg border border-border bg-popover p-0.5 text-popover-foreground shadow-md sm:flex", item !== null ? "m-1" : "sticky bottom-4")}>{settings}{tools}</div>
    </div>
  );

  const under = hovered?.kind === "section" ? sections.findIndex((s) => s.id === hovered.id) : -1;
  const addAt = [...(index >= 0 && item === null && boxes.selected ? [{ index, box: boxes.selected }] : []), ...(under >= 0 && boxes.hovered ? [{ index: under, box: boxes.hovered }] : [])]
    .flatMap(({ index: i, box }) => { const over = !!sections[i].above; return [{ at: i, above: true, over, box }, { at: i + 1, above: false, over, box }]; })
    .filter((a, i, all) => all.findIndex((b) => b.at === a.at && b.over === a.over) === i);

  return (
    <div ref={outer} data-canvas className="relative min-h-0 flex-1 overflow-hidden" onMouseLeave={() => setHovered(null)}>
      <div className={cn("absolute top-0 overflow-hidden bg-white shadow-sm", device !== "desktop" && "rounded-2xl border border-border")}
        style={{ width, height: size.height / scale, left: Math.max(0, (size.width - width * scale) / 2), transform: `scale(${scale})`, transformOrigin: "top left" }}>
        <div ref={scroller} className="h-full overflow-y-auto overflow-x-hidden [&_main]:outline-none!" onScroll={measure} onAnimationEnd={measure}
          onContextMenu={(e) => {
            const el = e.target as HTMLElement;
            // Words being typed keep the browser's own menu.
            if (!el.isContentEditable && openMenu(partAt(el), e.clientX, e.clientY)) e.preventDefault();
          }}
          onMouseMove={(e) => { if (browse) return; const next = partAt(e.target); setHovered((h) => (same(h, next) ? h : next));
            // A text cursor over words that can be typed over.
            const el = e.target as HTMLElement;
            if (el !== pointedAt.current) { pointedAt.current?.style.removeProperty("cursor"); pointedAt.current = el; if (wordsAt(el, next)) el.style.cursor = "text"; } }}
          onPointerDownCapture={() => { pressed.current = performance.now(); }}
          onSubmitCapture={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onClickCapture={(e) => {
            const el = e.target as HTMLElement;
            if (el.isContentEditable) { e.preventDefault(); return; }
            // Menus, questions and sliders can be tried; links, buying and forms do nothing here.
            if (!el.closest("summary, [data-preview-control]")) { e.preventDefault(); e.stopPropagation(); }
            if (browse) { follow(el); return; }
            const part = partAt(el);
            if (!part) return;
            picked.current = selectorOf(part);
            select(part);
            onPick();
            setWorkspace(part.kind === "module" ? "modules" : "sections");
            // With a mouse one click starts typing; on a touch screen the first tap only selects, so the keyboard stays away.
            if (matchMedia("(pointer: fine)").matches || same(part, selection)) type(el, part, { x: e.clientX, y: e.clientY });
          }}>
          <PagePreview example={example} />
        </div>
      </div>

      {browse && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center px-2">
          <div role="status" className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-2xl border border-border bg-popover px-3 py-2 text-popover-foreground shadow-lg">
            <span className="text-[13px]">{t("browse.note")}</span>
            <Button type="button" size="sm" onClick={browse.onExit}>{t("browse.done")}</Button>
          </div>
        </div>
      )}
      <CanvasMenu at={menu} onClose={() => setMenu(null)} />
      <div className={cn("pointer-events-none absolute inset-0 overflow-hidden", browse && "hidden")}>
        {boxes.hovered && (
          <div className="absolute border border-primary/70" style={boxes.hovered}>
            <NameTag above={boxes.hovered.top >= 24}>{label(hovered)}</NameTag>
          </div>
        )}
        {boxes.selected && selection && (
          <div className="absolute border-2 border-primary" style={boxes.selected}>
            {/* With a block selected, the name takes you back to the whole section. */}
            <NameTag above={boxes.selected.top >= 24} onClick={item !== null && section ? () => select({ kind: "section", id: section.id }) : undefined}>{label(selection)}</NameTag>
            {item === null && toolbar}
          </div>
        )}
        {boxes.item && item !== null && <div className="absolute rounded-sm outline-2 outline-offset-2 outline-primary" style={boxes.item}>{toolbar}</div>}
        {line && <div className="absolute rounded-full bg-primary" style={line} />}
        {rich && boxes.typing && (
          <div className="pointer-events-auto absolute z-10 rounded-lg border border-border bg-popover p-0.5 text-popover-foreground shadow-md"
            style={{ left: Math.max(4, Math.min(boxes.typing.left, size.width - 232)), ...(boxes.typing.top > 44 ? { top: boxes.typing.top - 40 } : { top: boxes.typing.top + boxes.typing.height + 8 }) }}>
            <RichTools target={writing} />
          </div>
        )}
        {/* Around the selected section, and the one that is pointed at. */}
        {canEdit && !line && !rich && addAt.map(({ at, above, over, box }) => (
          <button key={`${at}${over}`} type="button" aria-label={t(above ? "addAbove" : "addBelow")} title={t(above ? "addAbove" : "addBelow")} onClick={() => onAdd(at, over)}
            className="pointer-events-auto absolute grid size-7 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-primary text-primary-foreground shadow-md outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 pointer-coarse:size-11"
            style={{ left: box.left + box.width / 2, top: box.top + (above ? 0 : box.height) }}>
            <Plus className="size-4" aria-hidden />
          </button>
        ))}
      </div>
    </div>
  );
}

/** Sits on top of the frame, so it never covers the part's own words; inside only when there is no room above. */
function NameTag({ above, onClick, children }: { above: boolean; onClick?: () => void; children: React.ReactNode }) {
  const look = cn("absolute -left-px bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground", above ? "bottom-full rounded-t-md" : "top-0 rounded-br-md");
  return onClick
    ? <button type="button" onClick={onClick} className={cn(look, "pointer-events-auto outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring")}>{children}</button>
    : <span className={look}>{children}</span>;
}

/** A handle to drag the selected section or block with; the arrows beside it do the same for the keyboard. */
function Grip({ label, onPointerDown }: { label: string; onPointerDown: (e: React.PointerEvent<HTMLElement>) => void }) {
  return (
    <span title={label} aria-hidden onPointerDown={onPointerDown} className="grid size-7 cursor-grab touch-none place-items-center rounded-md hover:bg-muted active:cursor-grabbing pointer-coarse:size-11 [&_svg]:size-4">
      <GripVertical />
    </span>
  );
}

function Tool({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick}
      className="grid size-7 place-items-center rounded-md outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 pointer-coarse:size-11 [&_svg]:size-4">
      {children}
    </button>
  );
}

/** The orders buyers can choose on the list pages (CATEGORY_SORTS, COLLECTION_SORTS and SEARCH_SORTS, which only the server can load). */
const LIST_SORTS = ["featured", "price_asc", "price_desc", "name", "newest"];
const SEARCH_SORTS = ["relevance", "name", "price_asc", "price_desc"];
/** What buyers can choose by on a list of these products: each option with its values. */
function optionsOf(products: PublicProduct[]): Record<string, string[]> {
  const found = new Map<string, Set<string>>();
  for (const { variants } of products) for (const v of variants) for (const [name, value] of Object.entries(v.options)) found.set(name, (found.get(name) ?? new Set()).add(value));
  return Object.fromEntries([...found].map(([name, values]) => [name, [...values]]));
}

/** The order status page is shown with an order made up for the canvas, in the shop's money and with its own products. */
const sampleOrder = (currency: string | null, products: PublicProduct[]): OrderTrackingView => {
  const at = "2026-01-15T10:00:00.000Z";
  const lines = products.flatMap((p) => p.variants.slice(0, 1).map((v) => ({ name: p.name, price: v.priceMinor }))).slice(0, 2);
  const total = lines.reduce((sum, line) => sum + line.price, 0);
  return {
    reference: "1A2B3C4D", status: "confirmed", currency: currency ?? "INR", placedAt: at,
    timeline: [{ key: "placed", state: "done", at }, { key: "confirmed", state: "current", at }, { key: "shipped", state: "upcoming", at: null }, { key: "delivered", state: "upcoming", at: null }],
    items: lines.map((line) => ({ name: line.name, quantity: 1 })), subtotalMinor: total, discountMinor: 0, shippingMinor: 0, codFeeMinor: 0, taxMinor: 0, totalMinor: total,
    paymentMethod: "online", deliveryTo: null, shipment: null,
  };
};

/** A shop page drawn from the draft: the one on the canvas, or `on`, a page of the page board. */
export function PagePreview({ on: other, example }: { on?: PreviewPage; example?: Chosen }) {
  const tShop = useTranslations("ShopPublic") as unknown as ShopT;
  const locale = useLocale();
  const { view, doc, sections: shown, theme, image, page: canvas, selection } = useBuilder();
  const page = other ?? canvas;
  const own = useMemo(() => (other ? sectionsOf(doc, sectionPageOf(doc, other)) : shown), [other, doc, shown]);
  // Colors that follow the palette are drawn as it is now; the draft keeps them as they are.
  const sections = useMemo(() => own.map((s) => drawnSection(s, theme.colors)), [own, theme.colors]);
  const { preview } = view;
  const { timeZone } = useWorkspaceTime();
  const content = useMemo(() => contentOf(doc), [doc]);
  const shop: FrameShop = {
    handle: preview.handle, name: preview.name, theme, logoUrl: image(theme.logo), whatsappPhone: preview.whatsappPhone,
    menu: shownLinks(doc.menu, doc.customPages).filter((m) => m.label), footer: shownFooter(doc.footer, doc.customPages), pages: pagesOn(content), languages: doc.languages,
    // A popup or a bar would cover a small picture of a page.
    modules: other ? undefined : doc.modules,
    lead: page === "home" ? underHeader(sections).find((s) => !s.hidden) : null,
  };
  const collections = useMemo(() => Object.fromEntries(preview.collections.map((c) => [c.id, { slug: c.slug, title: c.title, productIds: c.productIds }])), [preview.collections]);
  const ctx: ExtraContext = {
    base: `/s/${preview.handle}`, handle: preview.handle, shopName: preview.name, timeZone, theme, currency: preview.currency, locale,
    products: preview.products, categories: preview.categories, tree: preview.tree, collections,
    whatsappPhone: preview.whatsappPhone, image, t: tShop, preview: true, contact: doc.footer.contact, newest: preview.newest, reviews: preview.reviews, forms: preview.forms, posts: preview.posts, ownCss: page, chatLeft: chatOnLeft(doc.modules),
  };
  const kind = mainPageOf(doc, page);
  const ownPage = ownPageOf(doc, page);
  const { contact } = doc.footer;
  // The locked shop and "page not found" are on the canvas while their words are being written.
  const opened = !other && selection?.kind === "module" ? selection.id : null;
  const missingView = () => <div data-module="missing_page" className="w-full"><ShopMissingView base={ctx.base} t={tShop} own={screenWords(doc.modules, "missing_page", image)} /></div>;
  if (opened === "lock_screen") return (
    <div data-module="lock_screen">
      <ShopLockView preview theme={theme} name={preview.name} logoUrl={image(theme.logo)} own={screenWords(doc.modules, "lock_screen", image)} lines
        heading={tShop("lock.comingSoonTitle")} text={tShop("lock.comingSoonDefault")} />
    </div>
  );
  if (opened === "missing_page" && kind !== "missing") return <ShopFrameView shop={shop} t={tShop} preview image={image} openModule={null}>{missingView()}</ShopFrameView>;
  let body: React.ReactNode;
  if (page === "home") body = <ShopSectionsView key={page} sections={sections} ctx={ctx} />;
  else if (ownPage?.frame) body = <LandingPage frame={ownPage.frame} shop={shop} t={tShop} preview><ShopSectionsView key={page} sections={sections} ctx={ctx} /></LandingPage>;
  else if (ownPage) body = <div {...leadAttributes(underHeader(sections), ctx)}><ShopSectionsView key={page} sections={sections} ctx={ctx} /></div>;
  else if (kind) {
    const { product, title, products: listed, ofCollection } = exampleOf(doc, page, preview, example);
    // Two of the shop's own products, so the cart is seen as buyers see it.
    const inCart = preview.products.flatMap((p) => p.variants.slice(0, 1).map((v) => ({
      variantId: v.id, productId: p.id, name: p.name, options: v.options, qty: 1, unitPriceMinor: v.priceMinor, lineTotalMinor: v.priceMinor, available: null, shipsBy: v.shipsBy, digital: p.digital, image: p.images[0] ?? null,
    }))).slice(0, 2);
    const money = (minor: number) => priceText(minor, preview.currency, locale);
    // The results of a search for the first product's category.
    const searched = preview.products[0]?.categoryName ?? preview.products[0]?.name ?? "";
    const products = kind === "search" ? listed.filter((p) => (p.categoryName ?? p.name) === searched) : listed;
    const main = kind === "product" && product
      ? <ProductBuy key={product.id} handle={preview.handle} product={product} currency={preview.currency} canNotify={false} layout={theme.layout} whatsappPhone={preview.whatsappPhone} modules={doc.modules} main={productPageOf(doc, page)}
          offers={runningOffers(offersFor(preview.offerRules ?? [], product))} cod={{ available: !!preview.cod?.available && !product.digital, feeMinor: preview.cod?.feeMinor ?? 0 }} taxIncluded={preview.pricesIncludeTax} preview />
      : kind === "cart" ? (
        <div className="flex flex-col gap-4">
          <h1 className={`text-2xl font-semibold ${shopCss.heading}`}>{tShop("cart")}</h1>
          {!inCart.length ? <p className="opacity-70">{tShop("cartEmpty")}</p> : (
            <div className="grid grid-cols-[minmax(0,1fr)] gap-6 @5xl:grid-cols-[minmax(0,1fr)_380px]">
              <CartLines handle={preview.handle} lines={inCart} money={money} onQty={() => {}} preview />
              <div className="flex h-fit flex-col gap-3 rounded-[var(--shop-radius)] bg-[var(--shop-surface)] p-4 ring-1 ring-black/5">
                <p className="flex justify-between gap-3 text-sm"><span>{tShop("subtotal")}</span><span className="font-semibold">{money(inCart.reduce((sum, line) => sum + line.lineTotalMinor, 0))}</span></p>
                <span className="grid min-h-11 place-items-center rounded-full bg-[var(--shop-primary)] px-4 text-center font-semibold text-[var(--shop-on-primary)]">{tShop("estimate.checkout")}</span>
              </div>
            </div>
          )}
        </div>
      ) : kind === "missing" ? missingView()
      : isPageSlug(kind) ? <ShopPageView slug={kind} base={ctx.base} content={{ ...content, pages: { ...content.pages, about: { ...content.pages.about, image: image(content.pages.about.image) } } }}
          facts={preview.facts} shopName={preview.name} t={tShop} locale={locale} contactDetails={!!(contact.phone || contact.email || contact.address || contact.hours)} />
      : kind === "track" ? <OrderTracking view={sampleOrder(preview.currency, preview.products)} locale={locale} timeZone={timeZone} />
      : kind === "account" ? <AccountSignIn handle={preview.handle} available={preview.otp} otpBySms={preview.otpBySms} otpByBoth={preview.otpByBoth} />
      : kind === "catalogue" || kind === "search" ? (
        <div className="flex flex-col gap-5">
          <h1 className={`text-2xl font-semibold @2xl:text-3xl ${shopCss.heading}`}>
            {kind === "search" ? (searched ? tShop("search.resultsFor", { query: searched }) : tShop("search.title")) : title ?? tShop("allProducts")}
          </h1>
          {kind === "search" && !searched ? <p className="opacity-80">{tShop("search.prompt")}</p> : <ProductList key={page} handle={preview.handle} products={products} currency={preview.currency} layout={theme.layout} locale={locale} t={tShop} list={listPageOf(doc, page)} circles={moduleOf(doc.modules, "color_circles")} empty={tShop("noProducts")}
            {...((title || kind === "search" || designOf(doc, page) || doc.listPage?.all) && { total: products.length, filters: {
              action: "", sort: kind === "search" ? "relevance" : "featured", sorts: kind === "search" ? SEARCH_SORTS : LIST_SORTS,
              // A collection has its own order, and no price or options to choose by.
              ...(kind === "catalogue" && !ofCollection && { price: { min: "", max: "" }, options: optionsOf(products) }),
            } })} />}
        </div>
      ) : <p>{tShop("noProducts")}</p>;
    const on = (id: ShopModuleId) => kind === "product" && !!product && moduleOf(doc.modules, id).on;
    const above = sections.filter((s) => s.above), under = sections.filter((s) => !s.above);
    body = (
      <div className="flex flex-col gap-10">
        {above.length > 0 && <div {...leadAttributes(underHeader(above), ctx)} className="[--shop-tail:0px]"><ShopSectionsView sections={above} ctx={ctx} under /></div>}
        <div data-main={kind} data-main-settings={hasMainSettings(kind) ? "" : undefined} className="flex flex-col gap-10">
          {main}
          {on("reviews") && <ReviewsBlock reviews={null} locale={locale} timeZone="UTC" t={tShop} preview />}
          {on("bought_together") && <TogetherBlock products={preview.products.filter((p) => p !== product).slice(0, 8)} related={false} handle={preview.handle} currency={preview.currency} layout={theme.layout} locale={locale} t={tShop} />}
        </div>
        {under.length > 0 && <div className="[--shop-lead:0px]"><ShopSectionsView sections={under} ctx={ctx} under /></div>}
      </div>
    );
  }
  return <ShopFrameView shop={shop} t={tShop} preview image={image} openModule={!other && selection?.kind === "module" ? selection.id : null}>{body}</ShopFrameView>;
}
