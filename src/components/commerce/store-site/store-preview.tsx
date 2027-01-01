"use client";

/**
 * Small live pictures of the shop for the Online store page and the theme gallery: the real shop frame and
 * sections drawn at a phone's or a desktop's width and scaled to the space there is. Nothing in them can be
 * clicked or focused. With `samples` (the theme shown) the gaps of a shop that is still empty (products, categories, pictures)
 * are filled with our own pictures from /public/shop-samples, in the preview only; they are never saved.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ShopFrameView, type FrameShop } from "@/components/shop-public/shop-frame";
import { OwnFontFace } from "@/components/shop-public/own-font-face";
import { SHOP_FONT_CLASSES } from "@/components/shop-public/shop-fonts";
import type { ShopT } from "@/components/shop-public/shop-link";
import { ShopSectionsView, type SectionContext } from "@/components/shop-public/shop-sections";
import { underHeader } from "./builder-pages";
import { withoutPageDesign } from "@/lib/commerce/page-design-config";
import type { PublicProduct } from "@/lib/commerce/public-shop";
import type { ThemeEditorView } from "@/lib/commerce/shop-theme";
import { currentTheme, SHOP_THEMES, type ShopThemeIndustry, type ShopThemePreset } from "@/lib/commerce/shop-theme-library";
import { shownFooter } from "@/lib/commerce/shop-menu";
import { contentOf, drawnSection, moduleOf, pagesOn, shownLinks, type FieldValues, type ShopDocument, type ShopSection } from "@/lib/commerce/shop-sections";
import { resolveTheme, themeCssVars } from "@/lib/commerce/shop-templates";
import { useWorkspaceTime } from "@/hooks/use-workspace-time";
import { cn } from "@/lib/utils";

export const PREVIEW_WIDTHS = { desktop: 1280, phone: 390 } as const;
export type PreviewDevice = keyof typeof PREVIEW_WIDTHS;
/** The width a large preview opens with: the one the person is holding. */
export const firstDevice = (): PreviewDevice => (typeof window !== "undefined" && window.innerWidth < 640 ? "phone" : "desktop");

/** Sample prices in minor units of the shop's own currency. */
const SAMPLES = {
  tote_tan: 289900, tote_blue: 249900, serum: 89900, cream: 69900, mug: 44900, candle: 59900, bowl: 64900, vase: 119900,
  box: 99900, speaker: 349900, ring: 899900, bottle: 79900, jar: 39900,
} as const;
type SampleId = keyof typeof SAMPLES;
const samplePicture = (id: string) => `/shop-samples/${id}.webp`;

/** What a kind of shop shows while it has nothing of its own: products in order, and one wide picture. */
const SETS: Record<ShopThemeIndustry, { hero: string; products: SampleId[] }> = {
  fashion: { hero: "hero-fashion", products: ["tote_tan", "bottle", "tote_blue", "box", "ring", "mug", "candle", "vase"] },
  beauty: { hero: "hero-beauty", products: ["serum", "cream", "candle", "box", "jar", "vase", "bottle", "bowl"] },
  food: { hero: "hero-food", products: ["jar", "bowl", "mug", "box", "candle", "bottle", "vase", "tote_tan"] },
  home: { hero: "hero-home", products: ["vase", "bowl", "mug", "candle", "box", "jar", "speaker", "tote_tan"] },
  jewellery: { hero: "hero-jewellery", products: ["ring", "box", "candle", "vase", "tote_tan", "serum", "bowl", "cream"] },
  electronics: { hero: "hero-tech", products: ["speaker", "bottle", "mug", "box", "candle", "tote_blue", "vase", "bowl"] },
};

/** Themes with a wide picture of their own. */
const HEROES: Record<string, string> = { line: "hero-line", stride: "hero-sport", pure: "hero-pure", grove: "hero-grove" };

/** The first part of a picture ref that only exists in previews. */
const SAMPLE_REF = "sample:";

export function useShopPreview(view: ThemeEditorView) {
  const t = useTranslations("Commerce.storeThemes");
  const tShop = useTranslations("ShopPublic") as unknown as ShopT;
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  return useMemo(() => {
    const { preview, mediaUrls } = view;
    const image = (ref: string | null) => {
      if (!ref) return null;
      if (ref.startsWith(SAMPLE_REF)) return ref.slice(SAMPLE_REF.length);
      if (ref.startsWith("media:")) return mediaUrls[ref.slice(6)] ?? null;
      return /^https:\/\//.test(ref) ? ref : null;
    };
    const pictured = preview.products.filter((p) => p.images[0]);
    const ownProducts = pictured.length >= 4;
    const categoryNames = ["a", "b", "c", "d"].map((key, i) => ({ id: `00000000-0000-4000-8000-0000000002${i}0`, name: t(`sampleCategories.${key}` as never) }));
    const sampleProducts = (industry: ShopThemeIndustry): PublicProduct[] => SETS[industry].products.map((id, i) => ({
      id: `00000000-0000-4000-8000-0000000000${i + 10}`, slug: null, categorySlug: null, name: t(`products.${id}` as never), description: null,
      disclosure: null, categoryId: categoryNames[i % 4].id, categoryName: categoryNames[i % 4].name, images: [samplePicture(id)], details: [], digital: false, rating: null,
      variants: [{ id: `00000000-0000-4000-8000-0000000001${i + 10}`, options: {}, priceMinor: SAMPLES[id], compareAtMinor: null, inStock: true, available: null, imageIndex: null, shipsBy: null }],
    }));

    /** The sections with a sample in every empty picture: the wide one for banners, product pictures elsewhere. */
    const withPictures = (sections: ShopSection[], hero: string | null, pictures: string[]): ShopSection[] => {
      let next = 0;
      const picture = () => `${SAMPLE_REF}${pictures[next++ % pictures.length]}`;
      const fill = (values: FieldValues, sample: () => string): FieldValues => ("image" in values && !image(values.image as string | null) ? { ...values, image: sample() } : values);
      return sections.map((s) => {
        if (s.type === "banner") return hero ? { ...s, settings: fill(s.settings, () => `${SAMPLE_REF}${hero}`) } : s;
        if (s.type === "image_text") return { ...s, settings: fill(s.settings, picture) };
        if (s.type === "blocks") return { ...s, items: s.items.map((item) => (item.kind === "image" ? fill({ image: null, ...item }, picture) : item)) };
        if (s.type === "collage" || s.type === "slideshow" || s.type === "gallery") return { ...s, items: s.items.map((item) => fill(item, picture)) };
        return s;
      });
    };

    /** What the sections draw with: the shop's own products and categories, or samples where it has none yet. */
    const contextOf = (doc: ShopDocument, samples?: ShopThemePreset): SectionContext => {
      const sampled = !!samples && (!ownProducts || !preview.categories.length);
      return {
        base: `/s/${preview.handle}`, handle: preview.handle, shopName: preview.name, timeZone, theme: resolveTheme(doc.template, view.pageDesign ? doc.theme : withoutPageDesign(doc.theme)), currency: preview.currency, locale,
        products: samples && !ownProducts ? sampleProducts(samples.industry) : preview.products, categories: sampled ? categoryNames : preview.categories,
        tree: sampled ? categoryNames.map((c) => ({ ...c, parentId: null })) : preview.tree,
        collections: Object.fromEntries(preview.collections.map((c) => [c.id, { slug: c.slug, title: c.title, productIds: c.productIds }])),
        whatsappPhone: preview.whatsappPhone, contact: doc.footer.contact, image, t: tShop, preview: true, newest: preview.newest, ownCss: "home",
      };
    };
    const sampled = (sections: ShopSection[], samples: ShopThemePreset, { theme, products }: SectionContext) =>
      withPictures(sections, image(theme.banner) ? null : samplePicture(HEROES[samples.id] ?? SETS[samples.industry].hero), products.flatMap((p) => p.images.slice(0, 1)));

    return {
      /** One section on the shop's own colors and fonts, without the shop around it. With `samples`, its gaps show our pictures and a product. */
      drawSection: (doc: ShopDocument, section: ShopSection, samples = false): ReactNode => {
        const preset = samples ? currentTheme(doc) ?? SHOP_THEMES[0] : undefined;
        const ctx = contextOf(doc, preset);
        const product = ctx.products[0]?.id ?? null;
        const [shown] = preset ? sampled([section], preset, ctx) : [section];
        const items = preset ? shown.items.map((item) => (item.kind === "product" ? { product, ...item } : item)) : shown.items;
        return (
          <div style={{ ...themeCssVars(ctx.theme), fontFamily: "var(--shop-font-body)" } as CSSProperties} className={`@container bg-[var(--shop-bg)] text-[var(--shop-text)] ${SHOP_FONT_CLASSES}`}>
            <OwnFontFace url={image(ctx.theme.ownFont?.file ?? null)} />
            {/* A section with its own band fills the picture; the others keep a margin. */}
            <div className="mx-auto max-w-[var(--shop-width)] px-4 py-6 [--shop-lead:-1.5rem] [--shop-tail:-1.5rem]"><ShopSectionsView sections={[drawnSection({ ...shown, items, hidden: false }, ctx.theme.colors)]} ctx={ctx} /></div>
          </div>
        );
      },
      /** Whether previews with samples show pictures that are not the shop's own. */
      usesSamples: (doc: ShopDocument) => !ownProducts || !image(doc.theme.banner),
      draw: (doc: ShopDocument, { samples, sections = doc.sections, small = false }: { samples?: ShopThemePreset; sections?: ShopSection[]; small?: boolean } = {}): ReactNode => {
        const ctx = contextOf(doc, samples);
        const { theme } = ctx;
        const shop: FrameShop = {
          handle: preview.handle, name: preview.name, theme, logoUrl: image(theme.logo), whatsappPhone: preview.whatsappPhone,
          menu: shownLinks(doc.menu, doc.customPages).filter((m) => m.label), footer: shownFooter(doc.footer, doc.customPages), pages: pagesOn(contentOf(doc)), languages: doc.languages,
          // Popups and bars would cover the picture; the chat button shows only in a large one, if the shop has it on.
          modules: { chat_button: { ...moduleOf(doc.modules, "chat_button"), ...(small && { on: false }) } },
        };
        const shown = (samples ? sampled(sections, samples, ctx) : sections).map((s) => drawnSection(s, theme.colors));
        return <ShopFrameView shop={{ ...shop, lead: underHeader(shown).find((s) => !s.hidden) }} t={tShop} preview image={image}><ShopSectionsView sections={shown} ctx={ctx} /></ShopFrameView>;
      },
    };
  }, [view, t, tShop, locale, timeZone]);
}

/** The width of an element, followed as it changes (0 until known). */
export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

/**
 * A shop drawn at a device's width and scaled to fill this box's width; the box cuts off what is below. Drawn
 * when it first comes near the screen, so a page with many previews stays light.
 */
export function ScaledShop({ device, children, className }: { device: PreviewDevice; children: () => ReactNode; className?: string }) {
  const { ref, width } = useWidth<HTMLDivElement>();
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) { setNear(true); observer.disconnect(); } }, { rootMargin: "300px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  const full = PREVIEW_WIDTHS[device];
  return (
    <div ref={ref} aria-hidden className={cn("relative overflow-hidden bg-muted", className)}>
      {near && width > 0 && (
        <div inert className="pointer-events-none absolute left-0 top-0 origin-top-left" style={{ width: full, transform: `scale(${width / full})` }}>
          {children()}
        </div>
      )}
    </div>
  );
}

/** The whole page at a device's width, scaled down to fit when there is less room; the wheel and the keyboard scroll it. */
export function PreviewWindow({ device, label, children }: { device: PreviewDevice; label: string; children: ReactNode }) {
  const { ref, width } = useWidth<HTMLDivElement>();
  const full = PREVIEW_WIDTHS[device];
  const scale = width ? Math.min(1, width / full) : 0;
  // Scaling does not change the page's own height, so the box around it takes the scaled height.
  const page = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const drawn = scale > 0;
  useEffect(() => {
    const el = page.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [drawn]);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-muted p-3 sm:p-5" role="region" aria-label={label} tabIndex={0}>
      <div ref={ref}>
        {drawn && (
          <div className="mx-auto overflow-hidden rounded-lg border bg-white" style={{ width: full * scale, height: height * scale || undefined }}>
            <div ref={page} inert className="pointer-events-none origin-top-left" style={{ width: full, transform: `scale(${scale})` }}>{children}</div>
          </div>
        )}
      </div>
    </div>
  );
}

/** The width a section's small picture is drawn at: the shop's computer layout, at its narrowest, so the words stay as large as they can. */
const SECTION_WIDTH = 820;

/** One section, drawn when it first comes near the screen and scaled to this box's width; the box is as high as the section, up to its `max-h`. */
export function ScaledSection({ children, className }: { children: () => ReactNode; className?: string }) {
  const { ref, width } = useWidth<HTMLDivElement>();
  const page = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) { setNear(true); observer.disconnect(); } }, { rootMargin: "300px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  const drawn = near && width > 0;
  useEffect(() => {
    const el = page.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [drawn]);
  const scale = width / SECTION_WIDTH;
  return (
    <div ref={ref} aria-hidden className={cn("relative overflow-hidden bg-muted", className)} style={{ height: height * scale || 96 }}>
      {drawn && <div ref={page} inert className="pointer-events-none absolute left-0 top-0 origin-top-left" style={{ width: SECTION_WIDTH, transform: `scale(${scale})` }}>{children()}</div>}
    </div>
  );
}
