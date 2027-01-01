"use client";

/** The shop's own design of its cards, buttons, badges, letters, header, options, fields, windows, cart and small things (shop-design.ts): the controls of the Theme panel, the product lists and the header. */
import { Fragment, useId, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Info, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { solidOn } from "@/lib/commerce/shop-color-value";
import {
  CARD_PARTS, HEADING_LEVELS, SHOP_DESIGN, TEXT_LEVELS, USUAL_PARTS, withDesign,
  type CardPart, type DesignField as DesignSpec, type DesignGroup, type DesignOf, type ShopDesign,
} from "@/lib/commerce/shop-design";
import { opensMenu, showsPicture } from "@/lib/commerce/shop-menu";
import { moduleOf } from "@/lib/commerce/shop-sections";
import { cardButton, contrastRatio, type ResolvedShopTheme, type ShopLayout } from "@/lib/commerce/shop-templates";
import { Draggable, useDragWords } from "./builder-block-list";
import { useBuilder } from "./builder-context";
import { ChoiceField, ColorRow, Field, ImageInput, LinkInput, MoreOptions, NumberInput, PartRow, SwitchRow } from "./builder-fields";

// ---------------------------------------------------------------------------
// What is set, without any drawing

type FieldName<G extends DesignGroup> = keyof (typeof SHOP_DESIGN)[G] & string;

export const shownParts = (look: ShopLayout["card"], own: CardPart[] | undefined): readonly CardPart[] => own ?? USUAL_PARTS[look];
/** The parts to store: none when they are what the look shows anyway. */
export const partsToKeep = (look: ShopLayout["card"], shown: CardPart[]): CardPart[] | undefined => (shown.join() === USUAL_PARTS[look].join() ? undefined : shown);
/** A part that is turned on goes before those it usually stands before. */
export function withPart(shown: readonly CardPart[], part: CardPart): CardPart[] {
  const at = shown.findIndex((p) => CARD_PARTS.indexOf(p) > CARD_PARTS.indexOf(part));
  return at < 0 ? [...shown, part] : [...shown.slice(0, at), part, ...shown.slice(at)];
}

/** Whether the header's menu has a row of its own: below the logo, or the one of phones. Its colors can be chosen only then. */
export function hasMenuRow(own: DesignOf<"header"> | undefined, look: ShopLayout["header"]): boolean {
  if (own?.phoneRow) return true;
  return look !== "minimal" && (own?.menu === "below" || ((own?.logo ?? (look === "centered" ? "center" : "left")) === "center" && (!own?.menu || own.menu === "center")));
}

/** Whether a text color the shop chose is hard to read on what is behind it. Without one the shop picks a readable color by itself. `offers`: the offer bar stands in the place of the announcement. */
export function hardToRead(group: DesignGroup, { design, colors, layout }: Pick<ResolvedShopTheme, "design" | "colors" | "layout">, offers = false): boolean {
  // What is see-through shows the page behind it.
  const weak = (text: string | undefined, back: string) => !!text && contrastRatio(text, solidOn(back, colors.background)) < 4.5;
  switch (group) {
    // The words of this look are white on the picture.
    case "card": {
      const { fill, text, priceColor, button } = design?.card ?? {}, onButton = design && cardButton(design, colors, layout.card, colors.background);
      // A see-through button lies on its card.
      if (button !== "hide" && onButton?.buttonText && contrastRatio(onButton.buttonText, solidOn(onButton.buttonFill!, solidOn(fill ?? (layout.card === "plain" ? colors.background : colors.surface), colors.background))) < 4.5) return true;
      if (layout.card === "overlay") return weak(priceColor, "#1c1c1c");
      // A plain card has no color of its own: it stands on the page.
      const back = fill ?? (layout.card === "plain" ? colors.background : colors.surface);
      return weak(text, back) || weak(priceColor, back);
    }
    case "main": return weak(design?.main?.text, design?.main?.fill ?? colors.primary);
    case "second": return weak(design?.second?.text, design?.second?.fill ?? colors.background);
    case "badge": return layout.card !== "row" && (weak(design?.badge?.saleText, design?.badge?.saleFill ?? colors.accent) || weak(design?.badge?.soldText, design?.badge?.soldFill ?? "#000000"));
    case "footer": return weak(design?.footer?.text, design?.footer?.fill ?? (layout.footer === "dark" ? colors.text : layout.footer === "centered" ? colors.background : colors.surface));
    case "header": {
      const { fill, text, rowFill, rowText, countFill, countText, cartCount } = design?.header ?? {};
      const back = fill ?? (layout.header === "band" ? colors.primary : layout.header === "minimal" ? colors.background : colors.surface);
      // What has no control now is not drawn either.
      return weak(text, back) || (hasMenuRow(design?.header, layout.header) && weak(rowText, rowFill ?? back)) || (cartCount !== "dot" && weak(countText, countFill ?? colors.primary));
    }
    case "options": {
      const { fill, text, chosenFill, chosenText, look } = design?.options ?? {};
      return weak(text, fill ?? colors.surface) || (look !== "list" && weak(chosenText, chosenFill ?? colors.primary));
    }
    case "news": return weak(design?.news?.text, design?.news?.fill ?? (offers ? colors.text : layout.header === "band" ? colors.accent : colors.primary));
    case "fields": return weak(design?.fields?.text, design?.fields?.fill ?? "#ffffff");
    case "window": case "panel": case "pill": case "summary": return weak(design?.[group]?.text, design?.[group]?.fill ?? colors.surface);
    // Stars are a picture, not words, so less is enough.
    case "stars": return !!design?.stars?.color && contrastRatio(design.stars.color, colors.background) < 3;
    default: return false;
  }
}

// ---------------------------------------------------------------------------
// The controls of any group

/** Names the builder has already; the others are under ownDesign.fields. */
const KNOWN_NAMES: Record<string, string> = {
  fill: "fill", text: "textColor", border: "border", borderColor: "borderColor", corners: "corners", shadow: "shadow", align: "align", pad: "pad",
  font: "font", letterCase: "letterCase", spacing: "spacing", pictureLine: "borderColor",
};
/** Where the words of a choice are, by its field. */
const OPTION_WORDS: Record<string, string> = {
  align: "choices.align", logo: "choices.align", menu: "choices.align", shadow: "choices.shadow", font: "choices.font", letterCase: "choices.letterCase", spacing: "choices.spacing",
  nameWeight: "choices.weight", place: "ownDesign.places", button: "ownDesign", leading: "choices.leading", weight: "ownDesign.weights", look: "ownDesign.looks", coupon: "ownDesign.coupons",
  phoneMenu: "choices.align", tools: "ownDesign.toolLooks", cartCount: "ownDesign.counts",
  phoneLinks: "ownDesign.phoneLinks", lineWidth: "ownDesign.lineWidths", logoHome: "ownDesign", searchSide: "choices.align", shotShape: "ownDesign.shapes", itemCount: "ownDesign", added: "ownDesign.addedLooks",
  fit: "photoLook.fits", buttonPhone: "ownDesign", dots: "ownDesign.dotLooks",
  phone: "photoLook.phones", details: "photoLook.shares", arrow: "photoLook.signs", arrowBox: "photoLook.boxes",
};
/** What a choice is called while it is left as it is, where "Automatic" would not say what that looks like. */
const USUAL_WORDS: Record<string, string> = { tools: "ownDesign.toolLooks.icons", cartCount: "ownDesign.counts.number", phoneLinks: "ownDesign.phoneLinks.closed", lineWidth: "ownDesign.lineWidths.full", logoHome: "ownDesign.show",
  fit: "photoLook.fits.fill", buttonPhone: "ownDesign.show", dots: "ownDesign.dotLooks.circles", arrow: "photoLook.signs.thin", arrowBox: "photoLook.boxes.circle", itemCount: "ownDesign.sideOnly", added: "ownDesign.addedLooks.open" };
/** "titleSpacing" has the words of "spacing". */
const ENDINGS = { Leading: "leading", Spacing: "spacing", Font: "font", Case: "letterCase" } as const;

/** One setting of the table. `label`: other words than its usual ones. `merged`: choices that come to the same as another one now. */
export function DesignField<G extends DesignGroup>({ group, name, label: given, hint, auto, merged: same }: { group: G; name: FieldName<G>; label?: string; /** Not for a color and a choice. */ hint?: string; /** Other words than "Automatic". */ auto?: string; merged?: Record<string, string> }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, setTheme, canEdit } = useBuilder();
  const id = useId();
  // The two extra fonts are there to choose once the shop has them.
  const noFont: Record<string, string> = { ...(!theme.font.sub && { sub: "" }), ...(!theme.font.accent && { accent: "" }) };
  // Where the words lie on the picture they take its lower part, so a badge stands at the top.
  const merged = same ?? (name === "font" || name.endsWith("Font") ? noFont : name === "place" && theme.layout.card === "overlay" ? { "bottom-left": "top-left", "bottom-right": "top-right" } as Record<string, string> : undefined);
  const spec = (SHOP_DESIGN[group] as Record<string, DesignSpec>)[name];
  const value = (doc.theme.design?.[group] as Record<string, unknown> | undefined)?.[name];
  const set = (next: unknown, key?: string) => setTheme({ design: withDesign(doc.theme.design, group, { [name]: next } as DesignOf<G>) }, key);
  // Fast changes of one setting are one step back.
  const slide = (next: unknown) => set(next, `design-${group}-${name}`);
  const label = given ?? t((name in KNOWN_NAMES ? `fields.${KNOWN_NAMES[name]}` : `ownDesign.fields.${name}`) as never);
  switch (spec.kind) {
    case "color": return <ColorRow auto label={label} value={(value as string | undefined) ?? null} onChange={(v) => slide(v ?? undefined)} />;
    case "px": return (
      <Field id={id} row label={label} hint={hint}>
        <NumberInput id={id} auto first={spec.min} value={(value as number | undefined) ?? spec.min - 1} min={spec.min} max={spec.max} unit="px" onChange={(n) => slide(n < spec.min ? undefined : n)} />
      </Field>
    );
    case "pick": {
      const ending = (Object.keys(ENDINGS) as (keyof typeof ENDINGS)[]).find((end) => name.endsWith(end));
      const words = OPTION_WORDS[name] ?? (ending && OPTION_WORDS[ENDINGS[ending]]);
      const now = (value as string | undefined) ?? "";
      return (
        <ChoiceField id={id} label={label} value={merged?.[now] ?? now} onChange={(v) => set(v || undefined)}
          options={[{ value: "", label: auto ?? t((USUAL_WORDS[name] ?? "automatic") as never) }, ...spec.options.filter((o) => merged?.[o] === undefined).map((o) => ({ value: o, label: t((o === "below" ? "ownDesign.below" : `${words}.${o}`) as never) }))]} />
      );
    }
    case "on": return <SwitchRow label={label} hint={hint} checked={value === true} onChange={(on) => set(on || undefined)} />;
    // An address and words are kept as they are typed, and checked when the draft is saved, like the logo's.
    case "image": case "link": case "words": {
      const keep = (next: string | null) => (next ? setTheme({ design: { ...doc.theme.design, [group]: { ...doc.theme.design?.[group], [name]: next } } }, `design-${group}-${name}`) : set(undefined));
      if (spec.kind === "words") return (
        <Field id={id} label={label} hint={hint}><Input id={id} disabled={!canEdit} maxLength={spec.max} value={(value as string | undefined) ?? ""} onChange={(e) => keep(e.target.value || null)} /></Field>
      );
      const props = { id, value: (value as string | undefined) ?? null, onChange: keep };
      return <Field id={id} label={label} hint={hint}>{spec.kind === "image" ? <ImageInput {...props} /> : <LinkInput {...props} />}</Field>;
    }
    // The words of a card have a list of their own (CardParts).
    case "parts": return null;
  }
}

/** The first settings of a group, the finer ones behind "More options", and the way back to the theme's own look. */
function DesignFields<G extends DesignGroup>({ group, first, more, folded, hints }: { group: G; hints?: Partial<Record<FieldName<G>, string>>; first: readonly FieldName<G>[]; more: readonly FieldName<G>[]; /** Settings behind a line of their own, above "More options". */ folded?: { label: string; names: readonly FieldName<G>[]; hint?: string } }) {
  const { theme } = useBuilder();
  const own = theme.design?.[group] as Record<string, unknown> | undefined;
  const draw = (names: readonly FieldName<G>[]) => names.map((name) => <DesignField key={name} group={group} name={name} hint={hints?.[name]} />);
  return (
    <>
      {draw(first)}
      {folded && (
        <MoreOptions label={folded.label} inUse={folded.names.some((name) => own?.[name] !== undefined)}>
          {draw(folded.names)}
          {folded.hint && <p className="text-xs text-muted-foreground">{folded.hint}</p>}
        </MoreOptions>
      )}
      {more.length > 0 && <MoreOptions inUse={more.some((name) => own?.[name] !== undefined)}>{draw(more)}</MoreOptions>}
      <WeakNote group={group} />
      <DesignReset group={group} />
    </>
  );
}

function WeakNote({ group }: { group: DesignGroup }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme } = useBuilder();
  if (!hardToRead(group, theme, moduleOf(doc.modules, "promo_bar").on)) return null;
  return <p role="status" className="flex gap-2 text-xs text-muted-foreground"><Info className="mt-px size-3.5 shrink-0" aria-hidden />{t(group === "stars" ? "stars.weak" : "ownDesign.weak")}</p>;
}

function DesignReset({ group, named = false }: { group: DesignGroup; /** Says which group, where several stand together. */ named?: boolean }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, setTheme, canEdit } = useBuilder();
  if (!doc.theme.design?.[group]) return null;
  const reset = () => {
    const rest: ShopDesign = { ...doc.theme.design };
    delete rest[group];
    setTheme({ design: Object.keys(rest).length ? rest : undefined });
  };
  return (
    <div>
      <Button type="button" variant="ghost" size="sm" disabled={!canEdit} aria-label={`${t("ownDesign.reset")}: ${t(`ownDesign.groups.${group}`)}`} onClick={reset}><RotateCcw />{t("ownDesign.reset")}{named && `: ${t(`ownDesign.groups.${group}`)}`}</Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Letters, buttons and badges

export function TextDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc } = useBuilder();
  const own = doc.theme.design?.text;
  return (
    <>
      <div className="space-y-1.5">
        <h4 className="text-[13px] font-semibold">{t("ownDesign.groups.text")}</h4>
        <p className="text-xs text-muted-foreground">{t("ownDesign.textHint")}</p>
      </div>
      {TEXT_LEVELS.map((level) => <DesignField key={level} group="text" name={`${level}Size`} label={t(`ownDesign.levels.${level}`)} />)}
      <MoreOptions label={t("ownDesign.textMore")} inUse={Object.keys(own ?? {}).some((name) => !name.endsWith("Size"))}>
        {TEXT_LEVELS.map((level) => (
          <div key={level} role="group" aria-label={t(`ownDesign.levels.${level}`)} className="space-y-3">
            <p className="text-[13px] font-medium">{t(`ownDesign.levels.${level}`)}</p>
            {HEADING_LEVELS.filter((l) => l === level).map((l) => (
              <Fragment key={l}>
                <DesignField group="text" name={`${l}Font`} label={t("fields.font")} />
                <DesignField group="text" name={`${l}Case`} label={t("fields.letterCase")} />
              </Fragment>
            ))}
            <DesignField group="text" name={`${level}Leading`} label={t("fields.leading")} />
            <DesignField group="text" name={`${level}Spacing`} label={t("fields.spacing")} />
          </div>
        ))}
      </MoreOptions>
      <DesignReset group="text" />
    </>
  );
}

/** A named part of a group of the Theme panel. */
function Part({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="space-y-4 border-t border-border pt-4">
      <div className="space-y-1">
        <h4 className="text-[13px] font-semibold">{title}</h4>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

export function ButtonDesigns() {
  const t = useTranslations("Commerce.storeEditor");
  const { theme, view } = useBuilder();
  const { main, second } = theme.design ?? {};
  // Backlog 297.
  const shadow = view.pageDesign ? ["shadow"] as const : [];
  return (
    <>
      <div className="text-xs text-muted-foreground">{t("ownDesign.checkoutHint")}</div>
      <Part title={t("ownDesign.groups.main")} hint={t("ownDesign.mainHint")}>
        {/* It has no edge until it is given one; the second one always has. */}
        <DesignFields group="main" first={["fill", "text", "corners", ...shadow]} more={["border", ...(main?.border ? ["borderColor"] as const : []), "font", "letterCase", "spacing"]} />
      </Part>
      <Part title={t("ownDesign.groups.second")} hint={t("ownDesign.secondHint")}>
        <DesignFields group="second" first={["text", "corners", ...shadow]} more={["fill", "border", ...(second?.border === 0 ? [] : ["borderColor"] as const), "font", "letterCase", "spacing"]} />
      </Part>
    </>
  );
}

export function BadgeDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { theme } = useBuilder();
  const inWords = theme.layout.card === "row";
  return (
    <>
      {inWords && <p className="text-xs text-muted-foreground">{t("ownDesign.rowBadge")}</p>}
      <DesignFields group="badge" first={inWords ? ["letterCase"] : ["place", "saleFill", "saleText", "soldFill", "soldText", "corners", "letterCase"]} more={[]} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Options and color circles, fields, small buttons, windows and panels, the cart, small things

/** The color of an edge only counts where there is one: "has" when the thing has an edge by itself. */
const edgeOf = (border: number | undefined, has: boolean) => ["border", ...((has ? border !== 0 : border) ? ["borderColor"] as const : [])] as const;

export function OptionDesigns() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme } = useBuilder();
  const { options, circles } = theme.design ?? {};
  // A list has no button of its own for what is chosen.
  const buttons = options?.look !== "list";
  const shown = moduleOf(doc.modules, "color_circles").on;
  return (
    <>
      <section className="space-y-4">
        <div className="space-y-1">
          <h4 className="text-[13px] font-semibold">{t("ownDesign.groups.options")}</h4>
          <p className="text-xs text-muted-foreground">{t("ownDesign.optionsHint")}</p>
        </div>
        <div className="space-y-1.5">
          <DesignField group="options" name="look" auto={t("ownDesign.looks.buttons")} />
          <p className="text-xs text-muted-foreground">{t("ownDesign.lookHint")}</p>
        </div>
        <DesignFields group="options" first={["fill", "text", ...(buttons ? ["chosenFill", "chosenText"] as const : []), "corners", ...(buttons ? ["stretch"] as const : [])]}
          more={[...edgeOf(options?.border, true), ...(buttons && options?.border !== 0 ? ["chosenBorder"] as const : [])]} />
      </section>
      <Part title={t("ownDesign.groups.circles")} hint={shown ? undefined : t("ownDesign.circlesOff", { name: t("modules.color_circles.name") })}>
        {shown && <DesignFields group="circles" first={["size", "corners"]} more={[...edgeOf(circles?.border, true)]} />}
      </Part>
    </>
  );
}

export function FieldDesigns() {
  const t = useTranslations("Commerce.storeEditor");
  const own = useBuilder().theme.design?.fields;
  return (
    <>
      <section className="space-y-4">
        <div className="space-y-1">
          <h4 className="text-[13px] font-semibold">{t("ownDesign.groups.fields")}</h4>
          <p className="text-xs text-muted-foreground">{t("ownDesign.fieldsHint")}</p>
        </div>
        <DesignFields group="fields" first={["fill", "text", "corners"]} more={edgeOf(own?.border, true)} />
      </section>
      <Part title={t("ownDesign.groups.find")}><DesignFields group="find" first={["corners", "letterCase"]} more={[]} /></Part>
      <Part title={t("ownDesign.groups.pill")} hint={t("ownDesign.pillHint")}>
        <DesignFields group="pill" first={["fill", "text", "corners"]} more={["borderColor"]} />
      </Part>
    </>
  );
}

export function WindowDesigns() {
  const t = useTranslations("Commerce.storeEditor");
  const { design } = useBuilder().theme;
  return (
    <>
      <Part title={t("ownDesign.groups.window")} hint={t("ownDesign.windowHint")}>
        <DesignFields group="window" first={["fill", "text", "corners"]} more={[...edgeOf(design?.window?.border, false), "shadow"]} />
      </Part>
      <Part title={t("ownDesign.groups.panel")} hint={t("ownDesign.panelHint")}>
        <DesignFields group="panel" first={["fill", "text", "corners"]} more={[...edgeOf(design?.panel?.border, false), "shadow", "inner"]} />
      </Part>
    </>
  );
}

export function CartDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme } = useBuilder();
  const { cart: own, summary } = theme.design ?? {};
  return (
    <>
      <div className="space-y-1.5">
        <DesignField group="cart" name="coupon" auto={t("ownDesign.coupons.open")} />
        <p className="text-xs text-muted-foreground">{t("ownDesign.couponHint")}</p>
      </div>
      <DesignField group="cart" name="emptyLink" hint={t("ownDesign.emptyLinkHint")} />
      <DesignFields group="cart" first={["nameCaps"]} more={["title", "itemCount", "lineGap", "divide", "priceFont", ...(moduleOf(doc.modules, "side_cart").on ? ["added"] as const : []), "pictureCorners", "pictureBorder", ...(own?.pictureBorder ? ["pictureLine"] as const : [])]} />
      <MoreOptions label={t("ownDesign.groups.summary")} inUse={!!summary}>
        <DesignFields group="summary" first={["fill", "text", "corners", ...edgeOf(summary?.border, false)]} more={[]} />
      </MoreOptions>
    </>
  );
}

export function SmallDesigns() {
  const t = useTranslations("Commerce.storeEditor");
  return (
    <>
      <DesignField group="icons" name="weight" auto={t("choices.weight.normal")} />
      <DesignField group="prices" name="code" hint={t("ownDesign.codeHint")} />
      <DesignField group="tab" name="picture" hint={t("ownDesign.tabHint")} />
      {(["icons", "prices", "tab"] as const).map((group) => <DesignReset key={group} group={group} named />)}
    </>
  );
}

/** The photos of the product page, in the settings of its main part. */
export function PhotoDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, setTheme } = useBuilder();
  const own = doc.theme.design?.photos, show = own?.show;
  // Small photos stand beside or under the large one, on computers.
  const small = !show || show === "side" || show === "right";
  const more = [...(small ? ["small"] as const : []), "phone", "low", "own", ...(theme.layout.product === "stacked" ? [] : ["between", "details"] as const), "corners", ...edgeOf(own?.border, false), "arrow", "arrowBox"] as const;
  const hints: Partial<Record<(typeof more)[number], string>> = { own: t("photoLook.ownHint"), low: t("photoLook.lowHint") };
  const set = (patch: DesignOf<"photos">) => setTheme({ design: withDesign(doc.theme.design, "photos", patch) });
  return (
    <>
      <div className="space-y-1.5">
        <ChoiceField label={t("photoLook.show")} value={own?.show ?? "under"} onChange={(v) => set({ show: v === "under" ? undefined : v })}
          options={(["under", ...SHOP_DESIGN.photos.show.options] as const).map((v) => ({ value: v, label: t(`photoLook.shows.${v}`) }))} />
        <p className="text-xs text-muted-foreground">{t("photoLook.hint")}</p>
      </div>
      <ChoiceField label={t("photoLook.fit")} value={own?.fit ?? "fill"} onChange={(v) => set({ fit: v === "whole" ? v : undefined })}
        options={(["fill", "whole"] as const).map((v) => ({ value: v, label: t(`photoLook.fits.${v}`) }))} />
      <MoreOptions inUse={more.some((name) => own?.[name] !== undefined)}>
        {more.map((name) => <DesignField key={name} group="photos" name={name} hint={hints[name]} />)}
        <p className="text-xs text-muted-foreground">{t("photoLook.arrowHint")}</p>
      </MoreOptions>
      <DesignReset group="photos" />
    </>
  );
}

/** The bar that stays in view on the product page, in the settings of its main part. On phones it is there unless it is switched off. */
export function BuyBarDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, setTheme } = useBuilder();
  return (
    <>
      <p className="text-xs text-muted-foreground">{t("buyBar.hint")}</p>
      <SwitchRow label={t("buyBar.phone")} checked={doc.theme.design?.buyBar?.phone !== "hide"}
        onChange={(on) => setTheme({ design: withDesign(doc.theme.design, "buyBar", { phone: on ? undefined : "hide" }) })} />
      <DesignField group="buyBar" name="wide" />
      <DesignReset group="buyBar" />
    </>
  );
}

/** The products under the product, in the settings of the product page's main part. The shop loads up to 8 of them. */
export function TogetherDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, setTheme } = useBuilder();
  const own = doc.theme.design?.together;
  const set = (patch: DesignOf<"together">) => setTheme({ design: withDesign(doc.theme.design, "together", patch) });
  return (
    <>
      <p className="text-xs text-muted-foreground">{t("together.hint")}</p>
      <ChoiceField label={t("together.title")} value={own?.title ?? "auto"} onChange={(v) => set({ title: v === "auto" ? undefined : v })}
        options={(["auto", ...SHOP_DESIGN.together.title.options] as const).map((v) => ({ value: v, label: t(`together.titles.${v}`) }))} />
      <ChoiceField label={t("together.count")} value={own?.count ?? "4"} onChange={(v) => set({ count: v === "4" ? undefined : v })}
        options={(["1", "2", "3", "4", "6", "8"] as const).map((v) => ({ value: v, label: v }))} />
      {/* Cards with the picture on the side have their own number in a row. */}
      {theme.layout.card !== "row" && (
        <ChoiceField label={t("together.columns")} value={own?.columns ?? "auto"} onChange={(v) => set({ columns: v === "auto" ? undefined : v })}
          options={(["auto", ...SHOP_DESIGN.together.columns.options] as const).map((v) => ({ value: v, label: v === "auto" ? t("list.ofTheme", { n: theme.layout.columns }) : v }))} />
      )}
      <ChoiceField label={t("fields.view")} value={own?.view ?? "grid"} onChange={(v) => set({ view: v === "slider" ? v : undefined })}
        options={(["grid", "slider"] as const).map((v) => ({ value: v, label: t(`choices.view.${v}`) }))} />
      <DesignReset group="together" />
    </>
  );
}

/** The stars of reviews, everywhere in the shop. */
export function StarDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, setTheme } = useBuilder();
  return (
    <>
      <div className="space-y-1.5">
        <DesignField group="stars" name="color" label={t("stars.color")} />
        <p className="text-xs text-muted-foreground">{t("stars.colorHint")}</p>
      </div>
      <SwitchRow label={t("stars.count")} hint={t("stars.countHint")} checked={doc.theme.design?.stars?.count !== "hide"}
        onChange={(on) => setTheme({ design: withDesign(doc.theme.design, "stars", { count: on ? undefined : "hide" }) })} />
      <MoreOptions inUse={!!doc.theme.design?.stars?.look}><DesignField group="stars" name="look" label={t("fields.look")} auto={t("ownDesign.looks.filled")} /></MoreOptions>
      <WeakNote group="stars" />
      <DesignReset group="stars" />
    </>
  );
}

/** The link from a section's products to all of them, in the whole shop. */
export function ViewAllDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { theme } = useBuilder();
  return (
    <MoreOptions label={t("ownDesign.groups.viewAll")} inUse={!!theme.design?.viewAll}>
      <p className="text-xs text-muted-foreground">{t("ownDesign.viewAllHint")}</p>
      <DesignField group="viewAll" name="label" />
      <DesignField group="viewAll" name="look" label={t("fields.look")} auto={t("fields.link")} />
      <DesignField group="viewAll" name="place" label={t("list.place")} auto={t("ownDesign.places.above")} />
      <DesignReset group="viewAll" />
    </MoreOptions>
  );
}

/** What stands at the price of the product page, in the settings of its main part. */
export function PriceDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, view, setTheme } = useBuilder();
  const id = useId();
  const low = doc.theme.design?.prices?.lowStock;
  const { min, max } = SHOP_DESIGN.prices.lowStock;
  return (
    <>
      <p className="text-xs text-muted-foreground">{t("atPrice.hint")}</p>
      <DesignField group="prices" name="percent" hint={t("atPrice.percentHint")} />
      {view.preview.pricesIncludeTax === false ? <DesignField group="prices" name="taxLater" hint={t("atPrice.taxLaterHint")} /> : <DesignField group="prices" name="tax" hint={t("atPrice.taxHint")} />}
      <DesignField group="prices" name="stars" hint={t("atPrice.starsHint")} />
      <Field id={id} row label={t("ownDesign.fields.lowStock")} hint={t("atPrice.lowHint")}>
        <NumberInput id={id} auto first={min} value={low ?? min - 1} min={min} max={max}
          onChange={(n) => setTheme({ design: withDesign(doc.theme.design, "prices", { lowStock: n < min ? undefined : n }) }, "design-prices-lowStock")} />
      </Field>
      <MoreOptions inUse={!!doc.theme.design?.prices?.oldFirst || !!doc.theme.design?.prices?.few}>
        {low !== 0 && <DesignField group="prices" name="few" hint={t("ownDesign.fewHint")} />}
        <DesignField group="prices" name="oldFirst" hint={t("ownDesign.oldFirstHint")} />
      </MoreOptions>
    </>
  );
}

// ---------------------------------------------------------------------------
// Product cards

/** The words of a card: dragged into order, and left out with their switch. Those that are left out stand last. */
function CardParts() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, setTheme, canEdit } = useBuilder();
  const id = useId();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const look = theme.layout.card;
  const shown = shownParts(look, doc.theme.design?.card?.parts);
  const all = [...shown, ...CARD_PARTS.filter((part) => !shown.includes(part))];
  const set = (parts: CardPart[]) => setTheme({ design: withDesign(doc.theme.design, "card", { parts: partsToKeep(look, parts) }) });
  const end = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) set(arrayMove(all, all.indexOf(active.id as CardPart), all.indexOf(over.id as CardPart)).filter((part) => shown.includes(part)));
  };
  const names: Record<CardPart, string> = {
    category: t("fields.category"), name: t("productParts.title"), rating: t("ownDesign.rating"), price: t("productParts.price"), colors: t("modules.color_circles.name"),
  };
  const said = useDragWords(all, (part) => names[part as CardPart]);
  return (
    <div className="space-y-1.5">
      <h4 className="text-[13px] font-medium">{t("ownDesign.parts")}</h4>
      {look === "overlay" && <p className="text-xs text-muted-foreground">{t("ownDesign.overlayHint")}</p>}
      <DndContext id={id} sensors={sensors} collisionDetection={closestCenter} onDragEnd={end} accessibility={said}>
        <SortableContext items={all} strategy={verticalListSortingStrategy}>
          <ul className="-mx-2 space-y-0.5">
            {all.map((part) => (
              <Draggable key={part} id={part} name={names[part]}>
                {(handle) => (
                  // A part that is not shown has no place to move.
                  <PartRow handle={canEdit && !shown.includes(part) ? <span className="block w-7 pointer-coarse:w-11" /> : handle} name={names[part]} hint={part === "colors" ? t("ownDesign.colorsHint") : undefined}
                    always={part === "name"} checked={shown.includes(part)} onChange={(on) => set(on ? withPart(shown, part) : shown.filter((p) => p !== part))} />
                )}
              </Draggable>
            ))}
          </ul>
        </SortableContext>
      </DndContext>
    </div>
  );
}

/** The card's own design, under the choice of its look. */
export function CardDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { theme } = useBuilder();
  const own = theme.design?.card, look = theme.layout.card;
  // On the picture there is no card to paint, and no room around the picture.
  const onPicture = look === "overlay";
  // Without an edge or a color a plain card's corners are those of its picture.
  const bare = look === "plain" && !own?.fill && !own?.border && (!own?.shadow || own.shadow === "none");
  return (
    <>
      <CardParts />
      <div className="space-y-1.5">
        <DesignField group="card" name="button" />
        {own?.button && <p className="text-xs text-muted-foreground">{t("ownDesign.buttonHint")}</p>}
      </div>
      {/* On a picture behind the words, or a small one beside them, there is no room to swipe. */}
      {(look === "plain" || look === "bordered") && <DesignField group="card" name="swipe" hint={t("ownDesign.swipeHint")} />}
      {/* The edge a look has by itself has no color to choose: only one of the shop's own does. */}
      <DesignFields group="card" first={["align", ...(onPicture ? [] : ["fill", "text"] as const), "corners"]}
        more={["gap", "pad", "border", ...(own?.border ? ["borderColor"] as const : []), "shadow", ...(onPicture ? [] : ["fit"] as const), ...(onPicture || look === "row" ? [] : ["photoPad"] as const), ...(onPicture || bare ? [] : ["photoCorners"] as const),
          "nameSize", "nameWeight", "priceSize", "priceColor", ...(shownParts(look, own?.parts).includes("colors") ? ["dots"] as const : []),
          ...(own?.swipe && (look === "plain" || look === "bordered") ? ["swipeWide"] as const : []), "across", "down", "around"]} hints={{ around: t("ownDesign.aroundHint") }}
        folded={own?.button === "hide" ? undefined : { label: t("ownDesign.buttonMore"), names: ["buttonFill", "buttonText", "buttonPhone"] }} />
    </>
  );
}

// ---------------------------------------------------------------------------
// The header

export function HeaderDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme } = useBuilder();
  const own = theme.design?.header, look = theme.layout.header;
  const logoInMiddle = look !== "minimal" && (own?.logo ?? (look === "centered" ? "center" : "left")) === "center";
  const row = hasMenuRow(own, look), opens = doc.menu.some(opensMenu);
  const pictures = doc.menu.some((link) => showsPicture(link) && link.picture?.image);
  return (
    <>
      <DesignField group="header" name="over" hint={t("ownDesign.overHint")} />
      {look !== "minimal" && (
        <>
          <DesignField group="header" name="logo" />
          {/* The middle is taken by the logo: the menu goes below it. */}
          <DesignField group="header" name="menu" merged={logoInMiddle ? { center: "below" } : undefined} />
          {logoInMiddle && (own?.menu === "left" || own?.menu === "right") && <p className="text-xs text-muted-foreground">{t("ownDesign.menuHint")}</p>}
        </>
      )}
      {/* It takes the logo's place only where the header is see-through. */}
      {doc.theme.logo && (own?.over || theme.style.headerOver === "first") && <DesignField group="header" name="lightLogo" hint={t("ownDesign.lightLogoHint")} />}
      <DesignFields group="header" first={["height", ...(doc.theme.logo ? ["logoSize", "logoPhone"] as const : []), "fill", "text"]}
        folded={{ label: t("ownDesign.menuMore"), hint: row ? t("ownDesign.rowHint") : undefined,
          names: ["menuSize", "menuCase", ...(opens ? ["openSize"] as const : []), "phoneMenu", ...(opens ? ["phoneLinks"] as const : []), "phoneRow", ...(row ? ["rowFill", "rowText"] as const : []), ...(pictures ? ["shotShape", "shotCorners"] as const : [])] }}
        more={["logoHome", ...(theme.style.search === "icon" ? ["searchSide"] as const : []), "tools", ...(own?.tools ? ["toolSize"] as const : []), "cartCount", "countFill", ...(own?.cartCount === "dot" ? [] : ["countText"] as const),
          "border", ...(own?.border === 0 ? [] : ["borderColor", "lineWidth"] as const)]} />
    </>
  );
}

/** The letters of the announcement and the offer bar, and how long each line of the offer bar stays. In the settings of the header. */
export function AnnouncementDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, setTheme } = useBuilder();
  const id = useId();
  const own = doc.theme.design?.news;
  const { min, max } = SHOP_DESIGN.news.seconds;
  return (
    <MoreOptions label={t("ownDesign.newsMore")} inUse={!!own}>
      <DesignField group="news" name="fill" />
      <DesignField group="news" name="text" />
      <WeakNote group="news" />
      <DesignField group="news" name="size" label={t("fields.textSize")} />
      <DesignField group="news" name="letterCase" />
      <DesignField group="news" name="spacing" />
      <Field id={id} row label={t("ownDesign.fields.seconds")} hint={t("ownDesign.secondsHint")}>
        <NumberInput id={id} auto first={min} value={own?.seconds ?? min - 1} min={min} max={max}
          onChange={(n) => setTheme({ design: withDesign(doc.theme.design, "news", { seconds: n < min ? undefined : n }) }, "design-news-seconds")} />
      </Field>
      <DesignReset group="news" />
    </MoreOptions>
  );
}

/** The footer's colors, lines, space and text sizes, in its settings. */
export function FooterDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme } = useBuilder();
  const own = theme.design?.footer, more = ["size", "smallSize", "fold", "border", "borderColor"] as const;
  // The dark band has no line until it is given one.
  const line = own?.border ?? (theme.layout.footer === "dark" ? 0 : 1);
  return (
    <>
      <DesignField group="footer" name="fill" />
      <DesignField group="footer" name="text" />
      <DesignField group="footer" name="pad" />
      <MoreOptions inUse={more.some((name) => own?.[name] !== undefined)}>
        <DesignField group="footer" name="size" label={t("fields.textSize")} />
        <DesignField group="footer" name="smallSize" />
        {!!doc.footer.columns?.length && <DesignField group="footer" name="fold" hint={t("ownDesign.foldHint")} />}
        <DesignField group="footer" name="border" label={t("ownDesign.footLine")} />
        {line > 0 && <DesignField group="footer" name="borderColor" label={t("fields.lineColor")} />}
      </MoreOptions>
      <WeakNote group="footer" />
      <DesignReset group="footer" />
    </>
  );
}
