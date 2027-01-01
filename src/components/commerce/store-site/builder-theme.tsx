"use client";

/** The builder's Theme workspace: colors, fonts, page, products and banner of the whole shop, and the layout pickers. */
import { useEffect, useRef, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Info, Plus, RotateCcw, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import {
  contrastRatio, OWN_COLOR_NAME, OWN_COLORS, OWN_FONT_FAMILY, SHOP_COLOR_KEYS, SHOP_FONT_IDS, SHOP_FONTS, SHOP_LAYOUT_OPTIONS, SHOP_STYLE_OPTIONS, SHOP_TEMPLATES, SHOP_TEXT_LIMITS,
  type ShopLayout, type ShopStyle, type ShopThemeSettings,
} from "@/lib/commerce/shop-templates";
import { SHOP_THEMES } from "@/lib/commerce/shop-theme-library";
import { useBuilder } from "./builder-context";
import { BadgeDesign, ButtonDesigns, CardDesign, CartDesign, FieldDesigns, OptionDesigns, SmallDesigns, StarDesign, TextDesign, ViewAllDesign, WindowDesigns } from "./builder-design";
import { ChoiceField, ColorInput, Field, ImageInput, MoreOptions } from "./builder-fields";
import { OwnFontField } from "./builder-own-font";
import { PanelHeader } from "./builder-panels";
import { LayoutSketch, type LayoutSketchId } from "./builder-sketch";

/** `values` with `key` set, or without it when `value` is the default; undefined when nothing is left (nothing is stored). */
function withChoice<T extends object>(values: Partial<T> | undefined, key: keyof T, value: T[keyof T], fallback: T[keyof T]): Partial<T> | undefined {
  const next: Partial<T> = { ...values };
  if (value === fallback) delete next[key];
  else next[key] = value;
  return Object.keys(next).length ? next : undefined;
}

function useLayoutSetter() {
  const { doc, setTheme } = useBuilder();
  return <K extends keyof ShopLayout>(key: K, value: ShopLayout[K]) =>
    setTheme({ layout: withChoice<ShopLayout>(doc.theme.layout, key, value, SHOP_TEMPLATES[doc.template].layout[key]) });
}

type SketchedPart = "hero" | "header" | "footer" | "card" | "product" | "categories";

/** One layout choice of the theme, picked by its drawing. */
export function LayoutChoice({ part }: { part: SketchedPart }) {
  const t = useTranslations("Commerce.storeEditor");
  const { theme, canEdit } = useBuilder();
  const setLayout = useLayoutSetter();
  const label = t(`look.${part}.label` as never);
  return (
    <Field label={label}>
      <div role="group" aria-label={label} className="grid grid-cols-2 gap-2">
        {(SHOP_LAYOUT_OPTIONS[part] as readonly string[]).map((option) => {
          const on = theme.layout[part] === option;
          return (
            <button key={option} type="button" aria-pressed={on} disabled={!canEdit} onClick={() => setLayout(part, option as never)}
              className={cn("overflow-hidden rounded-xl border bg-card text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                on ? "border-primary ring-1 ring-primary" : "border-border hover:border-foreground/30")}>
              <span className="block w-full bg-muted/60 p-1.5"><LayoutSketch id={`${part}.${option}` as LayoutSketchId} className="block w-full" /></span>
              <span className={cn("block px-2 py-1.5 text-xs font-medium", on && "text-primary")}>{t(`look.${part}.${option}` as never)}</span>
            </button>
          );
        })}
      </div>
    </Field>
  );
}

export function StyleChoice({ name }: { name: keyof ShopStyle }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, setTheme } = useBuilder();
  const options = SHOP_STYLE_OPTIONS[name] as readonly string[];
  const label = t(`look.${name}.label` as never);
  return (
    <ChoiceField label={label} value={theme.style[name] as string} options={options.map((o) => ({ value: o, label: t(`look.${name}.${o}` as never) }))}
      onChange={(value) => setTheme({ style: withChoice<ShopStyle>(doc.theme.style, name, value as never, options[0] as never) })} />
  );
}

function Group({ id, children }: { id: string; children: ReactNode }) {
  const t = useTranslations("Commerce.storeEditor");
  return (
    <AccordionItem value={id}>
      <AccordionTrigger className="rounded-none px-4 py-3 text-[13px] font-semibold hover:bg-muted hover:no-underline">{t(`themeGroups.${id}` as never)}</AccordionTrigger>
      <AccordionContent className="space-y-4 px-4 pb-5 pt-1 [&_p:not(:last-child)]:mb-0">{children}</AccordionContent>
    </AccordionItem>
  );
}

const OWN = "own";
/** One of the shop's fonts. `auto`: the words for none chosen. */
function FontChoice({ name, auto, hint }: { name: keyof ShopThemeSettings["font"]; auto: string; hint?: string }) {
  const t = useTranslations("Commerce.storeEditor");
  const ts = useTranslations("Commerce.storeSite");
  const { doc, view, setTheme, canEdit } = useBuilder();
  const saved = doc.theme.font[name];
  const own = view.pageDesign ? doc.theme.ownFont : undefined, isOwn = !!own?.use.includes(name);
  const choose = (v: string) => {
    if (v === OWN) return setTheme({ ownFont: own && { ...own, use: [...own.use, name] } });
    setTheme({ font: { ...doc.theme.font, [name]: (v || undefined) as never }, ...(isOwn && { ownFont: { ...own!, use: own!.use.filter((place) => place !== name) } }) });
  };
  // A font saved before the self-hosted fonts stays selectable until it is changed.
  const fonts = [...SHOP_FONT_IDS, ...(saved && !SHOP_FONT_IDS.includes(saved) ? [saved] : [])];
  return (
    <Field id={`font-${name}`} label={ts(`font.${name}`)} hint={hint}>
      <OptionSelect id={`font-${name}`} disabled={!canEdit} value={isOwn ? OWN : saved ?? ""} onValueChange={choose}
        options={[{ value: "", label: auto }, ...(own ? [{ value: OWN, label: <span style={{ fontFamily: OWN_FONT_FAMILY }}>{t("ownFont.option", { name: own.name })}</span> }] : []), ...fonts.map((f) => ({ value: f, label: <span style={{ fontFamily: SHOP_FONTS[f] }}>{ts(`fonts.${f}`)}</span> }))]} />
    </Field>
  );
}

/** Colors that go together, one tap each: the sets our themes use. */
function ColorSets() {
  const t = useTranslations("Commerce.storeEditor");
  const names = useTranslations("Commerce.storeThemes");
  const { theme, setTheme, canEdit } = useBuilder();
  return (
    <Field label={t("colorSets")}>
      <div role="group" aria-label={t("colorSets")} className="grid grid-cols-6 gap-2">
        {SHOP_THEMES.map(({ id, theme: { colors } }) => {
          const on = SHOP_COLOR_KEYS.every((key) => colors[key] === theme.colors[key]);
          const name = names(`themes.${id}.name` as never);
          return (
            <button key={id} type="button" disabled={!canEdit} aria-pressed={on} aria-label={name} title={name} onClick={() => setTheme({ colors: { ...colors } })}
              className={cn("flex aspect-square overflow-hidden rounded-full border border-border outline-none transition-transform hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
                on && "ring-2 ring-primary ring-offset-2 ring-offset-card")}>
              {[colors.background, colors.primary, colors.accent].map((c, i) => <span key={i} className="h-full flex-1" style={{ background: c }} />)}
            </button>
          );
        })}
      </div>
    </Field>
  );
}

/** Colors of the owner's own beside the five: offered wherever a color is picked. */
function OwnColorList() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, setTheme, canEdit } = useBuilder();
  const list = doc.theme.ownColors ?? [];
  const keep = (next: typeof list, key?: string) => setTheme({ ownColors: next.length ? next : undefined }, key);
  const change = (at: number, patch: Partial<(typeof list)[number]>, key: string) => keep(list.map((c, i) => (i === at ? { ...c, ...patch } : c)), key);
  return (
    <div className="space-y-2">
      <p className="text-[13px] font-medium">{t("myColors.title")}</p>
      <p className="pb-1 text-xs text-muted-foreground">{t("myColors.hint")}</p>
      {list.map((own, i) => (
        <div key={i} className="space-y-2 rounded-xl border border-border p-2">
          <div className="flex items-center gap-2">
            <Input className="min-w-0 flex-1" aria-label={t("myColors.name", { n: i + 1 })} placeholder={t("myColors.name", { n: i + 1 })} maxLength={OWN_COLOR_NAME} disabled={!canEdit}
              value={own.name} onChange={(e) => change(i, { name: e.target.value }, `own-color-name-${i}`)} />
            {canEdit && (
              <Button type="button" size="icon-sm" variant="ghost" className="shrink-0" aria-label={t("myColors.remove", { n: i + 1 })} title={t("myColors.remove", { n: i + 1 })}
                onClick={() => keep(list.filter((_, j) => j !== i))}><Trash2 /></Button>
            )}
          </div>
          <ColorInput label={t("colorCode")} value={own.color} onChange={(color) => change(i, { color }, `own-color-${i}`)} />
        </div>
      ))}
      {canEdit && list.length < OWN_COLORS && (
        <Button type="button" size="sm" variant="outline" onClick={() => keep([...list, { name: "", color: theme.colors.primary }])}><Plus />{t("myColors.add")}</Button>
      )}
    </div>
  );
}

export function ThemePanel({ themeName, onBrowse, group }: { themeName: string; onBrowse: () => void; /** Opened and brought into view: asked for by "Find". */ group?: string }) {
  const groups = useRef<HTMLDivElement>(null);
  // After the panel has its height.
  useEffect(() => { if (group) requestAnimationFrame(() => groups.current?.querySelector("[data-open]")?.scrollIntoView({ block: "start" })); }, [group]);
  const t = useTranslations("Commerce.storeEditor");
  const ts = useTranslations("Commerce.storeSite");
  const { doc, view, theme, setTheme, canEdit } = useBuilder();
  const setLayout = useLayoutSetter();
  const base = SHOP_TEMPLATES[doc.template];
  const { colors, layout } = theme;
  const weak = contrastRatio(colors.text, colors.background) < 4.5 || contrastRatio(colors.text, colors.surface) < 4.5;
  return (
    <>
      <PanelHeader title={t("tabs.theme")} hint={t("themeHint")} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex items-center gap-3 border-b border-border px-4 py-3">
          <div className="flex -space-x-1.5" aria-hidden>
            {[colors.background, colors.primary, colors.accent].map((c, i) => <span key={i} className="size-6 rounded-full border border-border" style={{ background: c }} />)}
          </div>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{themeName}</span>
          <Button type="button" size="sm" variant="outline" onClick={onBrowse}>{t("changeTheme")}</Button>
        </div>
        <div ref={groups}>
        <Accordion key={group} defaultValue={[group ?? "colors"]}>
          <Group id="colors">
            <ColorSets />
            {SHOP_COLOR_KEYS.map((key) => (
              <ColorInput key={key} label={ts(`colors.${key}`)} value={colors[key]} onChange={(v) => setTheme({ colors: { ...doc.theme.colors, [key]: v } }, `color-${key}`)} />
            ))}
            {weak && <p role="status" className="flex gap-2 text-xs text-muted-foreground"><Info className="mt-px size-3.5 shrink-0" aria-hidden />{t("weakContrast")}</p>}
            {Object.keys(doc.theme.colors).length > 0 && (
              <Button type="button" variant="ghost" size="sm" disabled={!canEdit} onClick={() => setTheme({ colors: {} })}><RotateCcw />{t("resetColors")}</Button>
            )}
            <OwnColorList />
          </Group>
          <Group id="type">
            {view.pageDesign && <OwnFontField />}
            {(["heading", "body"] as const).map((key) => <FontChoice key={key} name={key} auto={ts("templateFont", { font: ts(`fonts.${base.font[key]}`) })} />)}
            <MoreOptions label={t("extraFonts.more")} inUse={!!doc.theme.font.sub || !!doc.theme.font.accent}>
              {(["sub", "accent"] as const).map((key) => <FontChoice key={key} name={key} auto={t("automatic")} hint={t(`extraFonts.${key}`)} />)}
            </MoreOptions>
            <StyleChoice name="headingSize" />
            <StyleChoice name="headingCase" />
            <TextDesign />
          </Group>
          <Group id="buttons">
            <StyleChoice name="buttons" />
            <ButtonDesigns />
          </Group>
          <Group id="wholePage">
            <StyleChoice name="width" />
            <StyleChoice name="spacing" />
            <ChoiceField label={t("look.radius.label")} value={String(layout.radius)} onChange={(v) => setLayout("radius", Number(v))}
              options={SHOP_LAYOUT_OPTIONS.radius.map((r) => ({ value: String(r), label: t(`look.radius.r${r}` as never) }))} />
            <StyleChoice name="motion" />
          </Group>
          <Group id="products">
            <LayoutChoice part="card" />
            <StyleChoice name="cardHover" />
            <CardDesign />
            <ChoiceField label={t("look.columns.label")} value={String(layout.columns)} onChange={(v) => setLayout("columns", Number(v) as ShopLayout["columns"])}
              options={SHOP_LAYOUT_OPTIONS.columns.map((c) => ({ value: String(c), label: String(c) }))} />
            <ChoiceField label={t("look.image.label")} value={layout.image} onChange={(v) => setLayout("image", v)}
              options={SHOP_LAYOUT_OPTIONS.image.map((o) => ({ value: o, label: t(`look.image.${o}`) }))} />
            <ViewAllDesign />
            <LayoutChoice part="product" />
            <LayoutChoice part="categories" />
          </Group>
          <Group id="badges"><BadgeDesign /></Group>
          <Group id="stars"><StarDesign /></Group>
          <Group id="options"><OptionDesigns /></Group>
          <Group id="cart"><CartDesign /></Group>
          <Group id="fields"><FieldDesigns /></Group>
          <Group id="windows"><WindowDesigns /></Group>
          <Group id="small"><SmallDesigns /></Group>
          <Group id="banner">
            <LayoutChoice part="hero" />
            <Field id="theme-banner" label={ts("banner")}><ImageInput id="theme-banner" value={doc.theme.banner} onChange={(banner) => setTheme({ banner }, "theme-banner")} /></Field>
            {(["headline", "subheadline"] as const).map((key) => (
              <Field key={key} id={`theme-${key}`} label={ts(key)}>
                <Input id={`theme-${key}`} disabled={!canEdit} maxLength={SHOP_TEXT_LIMITS[key]} value={doc.theme[key] ?? ""} placeholder={ts(`templates.${doc.template}.${key}` as never)}
                  onChange={(e) => setTheme({ [key]: e.target.value || null }, `theme-${key}`)} />
              </Field>
            ))}
          </Group>
        </Accordion>
        </div>
      </div>
    </>
  );
}
