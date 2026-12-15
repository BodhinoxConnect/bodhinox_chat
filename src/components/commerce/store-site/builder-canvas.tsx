"use client";

/**
 * The builder's canvas: the shop drawn from the draft by its own components, at the width of a computer, tablet or phone
 * (scaled down to fit). Pointing at a part names it; clicking selects it for editing. The selected section has its tools on
 * the canvas, its words can be typed over right there, and a "+" between sections adds one. Nothing in the preview opens, buys or stores anything.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ArrowDown, ArrowUp, Copy, EyeOff, ImageUp, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { ProductBuy } from "@/components/shop-public/product-buy";
import { ReviewsBlock, TogetherBlock } from "@/components/shop-public/product-extras";
import { cardLabels, ProductCard, ProductGrid } from "@/components/shop-public/product-card";
import { ShopFrameView, type FrameShop } from "@/components/shop-public/shop-frame";
import type { ShopT } from "@/components/shop-public/shop-link";
import { ShopPageView } from "@/components/shop-public/shop-page";
import { ShopSectionsView, type SectionContext } from "@/components/shop-public/shop-sections";
import { contentOf, isModuleId, moduleOf, pagesOn, SECTION_SPECS, type ShopModuleId } from "@/lib/commerce/shop-sections";
import { useBuilder, type Device, type Selection } from "./builder-context";
import { startTyping, typingFieldAt, withTyped } from "./builder-typing";

const WIDTH: Record<Device, number> = { desktop: 1280, tablet: 820, phone: 390 };

type Box = { left: number; top: number; width: number; height: number };
const same = (a: Selection, b: Selection) => a?.kind === b?.kind && JSON.stringify({ ...a, item: undefined }) === JSON.stringify({ ...b, item: undefined });

/** The part of the shop an element belongs to. */
function partAt(target: EventTarget | null): Selection {
  if (!(target instanceof Element)) return null;
  const id = target.closest<HTMLElement>("[data-module]")?.dataset.module;
  if (isModuleId(id)) return { kind: "module", id };
  const section = target.closest<HTMLElement>("[data-section]");
  if (section?.dataset.section) {
    const item = target.closest<HTMLElement>("[data-item]")?.dataset.item;
    return { kind: "section", id: section.dataset.section, item: item === undefined ? undefined : Number(item) };
  }
  const part = target.closest<HTMLElement>("[data-part]")?.dataset.part;
  return part === "footer" ? { kind: "footer" } : part ? { kind: "header" } : null;
}

const selectorOf = (part: Selection): string | null =>
  part?.kind === "section" ? `[data-section="${part.id}"]` : part?.kind === "module" ? `[data-module="${part.id}"]`
    : part?.kind === "header" || part?.kind === "footer" ? `[data-part="${part.kind}"]` : null;

export function Canvas({ device, onAdd }: { device: Device; onAdd: (at: number) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, sections, selection, select, setWorkspace, page, canEdit, moveSection, duplicateSection, removeSection, setSection, pickImage } = useBuilder();
  const tShop = useTranslations("ShopPublic");
  const outer = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const over = useRef<HTMLElement | null>(null);
  const [hovered, setHovered] = useState<Selection>(null);
  const [boxes, setBoxes] = useState<{ selected: Box | null; hovered: Box | null }>({ selected: null, hovered: null });

  useLayoutEffect(() => {
    const el = outer.current;
    if (!el) return;
    const update = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const width = WIDTH[device];
  const scale = size.width ? Math.min(1, size.width / width) : 1;

  /** Where a part is on the canvas, in the canvas's own pixels. */
  const boxOf = useCallback((part: Selection): Box | null => {
    const selector = selectorOf(part);
    const el = selector && scroller.current?.querySelector(selector);
    const root = outer.current;
    if (!el || !root) return null;
    const a = el.getBoundingClientRect();
    const b = root.getBoundingClientRect();
    return { left: a.left - b.left, top: a.top - b.top, width: a.width, height: a.height };
  }, []);
  const measure = useCallback(() => setBoxes({ selected: boxOf(selection), hovered: same(hovered, selection) ? null : boxOf(hovered) }), [boxOf, selection, hovered]);

  // Measured again whenever something can move: the draft, the page, the size, a picture that loads, a scroll.
  useLayoutEffect(() => { measure(); }, [measure, doc, page, device, scale]);
  useEffect(() => {
    const content = scroller.current?.firstElementChild;
    if (!content) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(content);
    return () => observer.disconnect();
  }, [measure]);

  // A part picked in a list scrolls into view; one picked on the canvas already is.
  const picked = useRef<string | null>(null);
  const target = selectorOf(selection);
  useEffect(() => {
    if (!target || picked.current === target) { picked.current = null; return; }
    const el = scroller.current?.querySelector(target);
    const root = scroller.current;
    if (!el || !root) return;
    const a = el.getBoundingClientRect();
    const b = root.getBoundingClientRect();
    if (a.top < b.top || a.top > b.bottom - 80) root.scrollBy({ top: (a.top - b.top) / scale - 60, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new selection scrolls, not a new size
  }, [target]);

  // On a phone the settings take half the screen: bring the selected part to the top of what is left.
  useEffect(() => {
    const root = scroller.current;
    const el = target && size.height < 460 ? root?.querySelector(target) : null;
    if (!root || !el) return;
    root.scrollBy({ top: (el.getBoundingClientRect().top - root.getBoundingClientRect().top) / scale - 80 });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- when the room shrinks or another part is picked
  }, [target, size.height]);

  const index = selection?.kind === "section" ? sections.findIndex((s) => s.id === selection.id) : -1;
  const label = (part: Selection): string => {
    if (part?.kind === "section") { const s = sections.find((x) => x.id === part.id); return s ? t(`sections.${s.type}`) : ""; }
    if (part?.kind === "module") return t(`modules.${part.id}.name` as never);
    return part?.kind === "footer" ? t("footer") : t("header");
  };

  // The newest sections, for words typed while something else changed.
  const latest = useRef(sections);
  useEffect(() => { latest.current = sections; }, [sections]);
  const fieldAt = (el: Element, part: Selection) => (canEdit && part?.kind === "section"
    ? typingFieldAt(el, sections.find((s) => s.id === part.id), part.item, (key) => (tShop.has(`sample.${key}` as never) ? tShop(`sample.${key}` as never) : null)) : null);
  const type = (el: HTMLElement, part: Selection, point: { x: number; y: number }) => {
    const field = fieldAt(el, part);
    if (field) startTyping(el, field, point, (value) => {
      const section = latest.current.find((s) => s.id === field.section);
      if (section) setSection(section.id, withTyped(section, field, value));
    });
  };

  // The selected section's picture (or its selected block's), when there is just one to change.
  const pictureOf = () => {
    const section = sections[index];
    if (!section || selection?.kind !== "section") return null;
    const spec = SECTION_SPECS[section.type];
    const item = selection.item !== undefined && section.items[selection.item] ? selection.item : undefined;
    const keys = ((item === undefined ? spec.fields : spec.items?.fields) ?? []).filter((f) => f.kind === "image").map((f) => f.key);
    if (keys.length !== 1) return null;
    return () => pickImage((ref) => {
      const now = latest.current.find((s) => s.id === section.id);
      if (now) setSection(now.id, withTyped(now, { section: now.id, item, key: keys[0], max: 0, lines: false, empty: false }, ref));
    });
  };
  const changePicture = canEdit ? pictureOf() : null;

  return (
    <div ref={outer} className="relative min-h-0 flex-1 overflow-hidden" onMouseLeave={() => setHovered(null)}>
      <div className={cn("absolute top-0 overflow-hidden bg-white shadow-sm", device !== "desktop" && "rounded-2xl border border-border")}
        style={{ width, height: size.height / scale, left: Math.max(0, (size.width - width * scale) / 2), transform: `scale(${scale})`, transformOrigin: "top left" }}>
        <div ref={scroller} className="h-full overflow-y-auto overflow-x-hidden" onScroll={measure}
          onMouseMove={(e) => { const next = partAt(e.target); setHovered((h) => (same(h, next) ? h : next));
            // A text cursor over words that can be typed over.
            const el = e.target as HTMLElement;
            if (el !== over.current) { over.current?.style.removeProperty("cursor"); over.current = el; if (fieldAt(el, next)) el.style.cursor = "text"; } }}
          onSubmitCapture={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onClickCapture={(e) => {
            const el = e.target as HTMLElement;
            if (el.isContentEditable) { e.preventDefault(); return; }
            // Menus, questions and sliders can be tried; links, buying and forms do nothing here.
            if (!el.closest("summary, [data-preview-control]")) { e.preventDefault(); e.stopPropagation(); }
            const part = partAt(el);
            if (!part) return;
            picked.current = selectorOf(part);
            select(part);
            setWorkspace(part.kind === "module" ? "modules" : "sections");
            // With a mouse one click starts typing; on a touch screen the first tap only selects, so the keyboard stays away.
            if (matchMedia("(pointer: fine)").matches || same(part, selection)) type(el, part, { x: e.clientX, y: e.clientY });
          }}>
          <PreviewPage />
        </div>
      </div>

      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        {boxes.hovered && (
          <div className="absolute border border-primary/70" style={boxes.hovered}>
            <NameTag above={boxes.hovered.top >= 24}>{label(hovered)}</NameTag>
          </div>
        )}
        {boxes.selected && selection && (
          <div className="absolute border-2 border-primary" style={boxes.selected}>
            <NameTag above={boxes.selected.top >= 24}>{label(selection)}</NameTag>
            <div className="sticky top-0 flex items-start justify-end">
              {canEdit && index >= 0 && (
                <div role="toolbar" aria-label={label(selection)} className="pointer-events-auto m-1 hidden rounded-lg border sm:flex border-border bg-popover p-0.5 text-popover-foreground shadow-md">
                  {changePicture && <Tool label={t("swapPicture")} onClick={changePicture}><ImageUp /></Tool>}
                  <Tool label={t("moveUp")} disabled={index === 0} onClick={() => moveSection(index, index - 1)}><ArrowUp /></Tool>
                  <Tool label={t("moveDown")} disabled={index === sections.length - 1} onClick={() => moveSection(index, index + 1)}><ArrowDown /></Tool>
                  <Tool label={t("duplicate")} onClick={() => duplicateSection(sections[index].id)}><Copy /></Tool>
                  <Tool label={t("hide")} onClick={() => setSection(sections[index].id, { hidden: true })}><EyeOff /></Tool>
                  <Tool label={t("remove")} onClick={() => removeSection(sections[index].id)}><Trash2 /></Tool>
                </div>
              )}
            </div>
          </div>
        )}
        {canEdit && index >= 0 && boxes.selected && [index, index + 1].map((at) => (
          <button key={at} type="button" aria-label={t(at === index ? "addAbove" : "addBelow")} title={t(at === index ? "addAbove" : "addBelow")} onClick={() => onAdd(at)}
            className="pointer-events-auto absolute grid size-7 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-primary text-primary-foreground shadow-md outline-none transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 pointer-coarse:size-11"
            style={{ left: boxes.selected!.left + boxes.selected!.width / 2, top: boxes.selected!.top + (at === index ? 0 : boxes.selected!.height) }}>
            <Plus className="size-4" aria-hidden />
          </button>
        ))}
      </div>
    </div>
  );
}

/** Sits on top of the frame, so it never covers the part's own words; inside only when there is no room above. */
function NameTag({ above, children }: { above: boolean; children: React.ReactNode }) {
  return <span className={cn("absolute -left-px bg-primary px-2 py-0.5 text-xs font-medium text-primary-foreground", above ? "bottom-full rounded-t-md" : "top-0 rounded-br-md")}>{children}</span>;
}

function Tool({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} disabled={disabled} onClick={onClick}
      className="grid size-7 place-items-center rounded-md outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40 pointer-coarse:size-11 [&_svg]:size-4">
      {children}
    </button>
  );
}

/** The shop page shown on the canvas, drawn from the draft. */
function PreviewPage() {
  const tShop = useTranslations("ShopPublic") as unknown as ShopT;
  const locale = useLocale();
  const { view, doc, sections, theme, image, page, selection } = useBuilder();
  const { preview } = view;
  const content = useMemo(() => contentOf(doc), [doc]);
  const shop: FrameShop = {
    handle: preview.handle, name: preview.name, theme, logoUrl: image(theme.logo), whatsappPhone: preview.whatsappPhone,
    menu: doc.menu.filter((m) => m.label), footer: { ...doc.footer, links: doc.footer.links.filter((l) => l.label) }, pages: pagesOn(content), modules: doc.modules,
  };
  const collections = useMemo(() => Object.fromEntries(preview.collections.map((c) => [c.id, { slug: c.slug, title: c.title, productIds: c.productIds }])), [preview.collections]);
  const ctx: SectionContext = {
    base: `/s/${preview.handle}`, handle: preview.handle, theme, currency: preview.currency, locale,
    products: preview.products, categories: preview.categories, tree: preview.tree, collections,
    whatsappPhone: preview.whatsappPhone, image, t: tShop, preview: true, contact: doc.footer.contact,
  };
  const { contact } = doc.footer;
  let body: React.ReactNode;
  if (page === "home") body = <ShopSectionsView sections={sections} ctx={ctx} />;
  else if (page === "product" || page === "catalogue" || page === "cart") {
    const product = preview.products[0];
    const main = page === "product" && product
      ? <ProductBuy handle={preview.handle} product={product} currency={preview.currency} canNotify={false} layout={theme.layout} whatsappPhone={preview.whatsappPhone} modules={doc.modules} preview />
      : page === "cart" ? (
        <div className="flex flex-col gap-4">
          <h1 className="text-2xl font-semibold" style={{ fontFamily: "var(--shop-font-heading)" }}>{tShop("cart")}</h1>
          <p className="opacity-70">{tShop("cartEmpty")}</p>
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          <h1 className="text-2xl font-semibold" style={{ fontFamily: "var(--shop-font-heading)" }}>{tShop("allProducts")}</h1>
          <ProductGrid columns={theme.layout.columns}>
            {preview.products.map((p) => <ProductCard key={p.id} handle={preview.handle} product={p} currency={preview.currency} layout={theme.layout} locale={locale} labels={cardLabels(tShop)} />)}
          </ProductGrid>
          {preview.products.length === 0 && <p>{tShop("noProducts")}</p>}
        </div>
      );
    const on = (id: ShopModuleId) => page === "product" && !!product && moduleOf(doc.modules, id).on;
    body = (
      <div className="flex flex-col gap-10">
        {main}
        {on("reviews") && <ReviewsBlock reviews={null} locale={locale} timeZone="UTC" t={tShop} preview />}
        {on("bought_together") && <TogetherBlock products={preview.products.slice(1, 5)} related={false} handle={preview.handle} currency={preview.currency} layout={theme.layout} locale={locale} t={tShop} />}
        {sections.length > 0 && <ShopSectionsView sections={sections} ctx={ctx} under />}
      </div>
    );
  } else {
    body = <ShopPageView slug={page} content={{ ...content, pages: { ...content.pages, about: { ...content.pages.about, image: image(content.pages.about.image) } } }}
      facts={preview.facts} shopName={preview.name} t={tShop} locale={locale} contactDetails={!!(contact.phone || contact.email || contact.address || contact.hours)} />;
  }
  return <ShopFrameView shop={shop} t={tShop} preview image={image} openModule={selection?.kind === "module" ? selection.id : null}>{body}</ShopFrameView>;
}
