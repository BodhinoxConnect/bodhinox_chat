"use client";

/** The shop's own design of its cards, buttons, badges, letters and header (shop-design.ts): the controls of the Theme panel, the product lists and the header. */
import { useId, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Info, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { solidOn } from "@/lib/commerce/shop-color-value";
import {
  CARD_PARTS, SHOP_DESIGN, TEXT_LEVELS, USUAL_PARTS, withDesign,
  type CardPart, type DesignField as DesignSpec, type DesignGroup, type DesignOf, type ShopDesign,
} from "@/lib/commerce/shop-design";
import { contrastRatio, type ResolvedShopTheme, type ShopLayout } from "@/lib/commerce/shop-templates";
import { Draggable } from "./builder-block-list";
import { useBuilder } from "./builder-context";
import { ChoiceField, ColorRow, Field, MoreOptions, NumberInput, PartRow, SwitchRow } from "./builder-fields";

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

/** Whether a text color the shop chose is hard to read on what is behind it. Without one the shop picks a readable color by itself. */
export function hardToRead(group: DesignGroup, { design, colors, layout }: Pick<ResolvedShopTheme, "design" | "colors" | "layout">): boolean {
  // What is see-through shows the page behind it.
  const weak = (text: string | undefined, back: string) => !!text && contrastRatio(text, solidOn(back, colors.background)) < 4.5;
  switch (group) {
    // The words of this look are white on the picture.
    case "card": {
      const { fill, text, priceColor } = design?.card ?? {};
      if (layout.card === "overlay") return weak(priceColor, "#1c1c1c");
      // A plain card has no color of its own: it stands on the page.
      const back = fill ?? (layout.card === "plain" ? colors.background : colors.surface);
      return weak(text, back) || weak(priceColor, back);
    }
    case "main": return weak(design?.main?.text, design?.main?.fill ?? colors.primary);
    case "second": return weak(design?.second?.text, design?.second?.fill ?? colors.background);
    case "badge": return layout.card !== "row" && (weak(design?.badge?.saleText, design?.badge?.saleFill ?? colors.accent) || weak(design?.badge?.soldText, design?.badge?.soldFill ?? "#000000"));
    case "header": return weak(design?.header?.text, design?.header?.fill ?? (layout.header === "band" ? colors.primary : layout.header === "minimal" ? colors.background : colors.surface));
    case "text": return false;
  }
}

// ---------------------------------------------------------------------------
// The controls of any group

/** Names the builder has already; the others are under ownDesign.fields. */
const KNOWN_NAMES: Record<string, string> = {
  fill: "fill", text: "textColor", border: "border", borderColor: "borderColor", corners: "corners", shadow: "shadow", align: "align", pad: "pad",
  font: "font", letterCase: "letterCase", spacing: "spacing",
};
/** Where the words of a choice are, by its field. */
const OPTION_WORDS: Record<string, string> = {
  align: "choices.align", logo: "choices.align", menu: "choices.align", shadow: "choices.shadow", font: "choices.font", letterCase: "choices.letterCase", spacing: "choices.spacing",
  nameWeight: "choices.weight", place: "ownDesign.places", button: "ownDesign", leading: "choices.leading",
};

/** One setting of the table. `label`: other words than its usual ones. `merged`: choices that come to the same as another one now. */
export function DesignField<G extends DesignGroup>({ group, name, label: given, hint, merged: same }: { group: G; name: FieldName<G>; label?: string; /** For a switch. */ hint?: string; merged?: Record<string, string> }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, setTheme } = useBuilder();
  const id = useId();
  // Where the words lie on the picture they take its lower part, so a badge stands at the top.
  const merged = same ?? (name === "place" && theme.layout.card === "overlay" ? { "bottom-left": "top-left", "bottom-right": "top-right" } as Record<string, string> : undefined);
  const spec = (SHOP_DESIGN[group] as Record<string, DesignSpec>)[name];
  const value = (doc.theme.design?.[group] as Record<string, unknown> | undefined)?.[name];
  const set = (next: unknown, key?: string) => setTheme({ design: withDesign(doc.theme.design, group, { [name]: next } as DesignOf<G>) }, key);
  // Fast changes of one setting are one step back.
  const slide = (next: unknown) => set(next, `design-${group}-${name}`);
  const label = given ?? t((name in KNOWN_NAMES ? `fields.${KNOWN_NAMES[name]}` : `ownDesign.fields.${name}`) as never);
  switch (spec.kind) {
    case "color": return <ColorRow auto label={label} value={(value as string | undefined) ?? null} onChange={(v) => slide(v ?? undefined)} />;
    case "px": return (
      <Field id={id} row label={label}>
        <NumberInput id={id} auto first={spec.min} value={(value as number | undefined) ?? spec.min - 1} min={spec.min} max={spec.max} unit="px" onChange={(n) => slide(n < spec.min ? undefined : n)} />
      </Field>
    );
    case "pick": {
      // "titleSpacing" has the words of "spacing".
      const words = OPTION_WORDS[name] ?? OPTION_WORDS[name.endsWith("Leading") ? "leading" : "spacing"];
      const now = (value as string | undefined) ?? "";
      return (
        <ChoiceField id={id} label={label} value={merged?.[now] ?? now} onChange={(v) => set(v || undefined)}
          options={[{ value: "", label: t("automatic") }, ...spec.options.filter((o) => !merged?.[o]).map((o) => ({ value: o, label: t((o === "below" ? "ownDesign.below" : `${words}.${o}`) as never) }))]} />
      );
    }
    case "on": return <SwitchRow label={label} hint={hint} checked={value === true} onChange={(on) => set(on || undefined)} />;
    // The words of a card have a list of their own (CardParts).
    case "parts": return null;
  }
}

/** The first settings of a group, the finer ones behind "More options", and the way back to the theme's own look. */
function DesignFields<G extends DesignGroup>({ group, first, more }: { group: G; first: readonly FieldName<G>[]; more: readonly FieldName<G>[] }) {
  const { theme } = useBuilder();
  const own = theme.design?.[group] as Record<string, unknown> | undefined;
  const draw = (names: readonly FieldName<G>[]) => names.map((name) => <DesignField key={name} group={group} name={name} />);
  return (
    <>
      {draw(first)}
      {more.length > 0 && <MoreOptions inUse={more.some((name) => own?.[name] !== undefined)}>{draw(more)}</MoreOptions>}
      <WeakNote group={group} />
      <DesignReset group={group} />
    </>
  );
}

function WeakNote({ group }: { group: DesignGroup }) {
  const t = useTranslations("Commerce.storeEditor");
  const { theme } = useBuilder();
  if (!hardToRead(group, theme)) return null;
  return <p role="status" className="flex gap-2 text-xs text-muted-foreground"><Info className="mt-px size-3.5 shrink-0" aria-hidden />{t("ownDesign.weak")}</p>;
}

function DesignReset({ group }: { group: DesignGroup }) {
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
      <Button type="button" variant="ghost" size="sm" disabled={!canEdit} aria-label={`${t("ownDesign.reset")}: ${t(`ownDesign.groups.${group}`)}`} onClick={reset}><RotateCcw />{t("ownDesign.reset")}</Button>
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
      <MoreOptions label={t("ownDesign.textMore")} inUse={TEXT_LEVELS.some((level) => own?.[`${level}Leading`] || own?.[`${level}Spacing`])}>
        {TEXT_LEVELS.map((level) => (
          <div key={level} role="group" aria-label={t(`ownDesign.levels.${level}`)} className="space-y-3">
            <p className="text-[13px] font-medium">{t(`ownDesign.levels.${level}`)}</p>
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
  const { theme } = useBuilder();
  const { main, second } = theme.design ?? {};
  return (
    <>
      <div className="text-xs text-muted-foreground">{t("ownDesign.checkoutHint")}</div>
      <Part title={t("ownDesign.groups.main")} hint={t("ownDesign.mainHint")}>
        {/* It has no edge until it is given one; the second one always has. */}
        <DesignFields group="main" first={["fill", "text", "corners"]} more={["border", ...(main?.border ? ["borderColor"] as const : []), "font", "letterCase", "spacing"]} />
      </Part>
      <Part title={t("ownDesign.groups.second")} hint={t("ownDesign.secondHint")}>
        <DesignFields group="second" first={["text", "corners"]} more={["fill", "border", ...(second?.border === 0 ? [] : ["borderColor"] as const), "font", "letterCase", "spacing"]} />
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
  return (
    <div className="space-y-1.5">
      <h4 className="text-[13px] font-medium">{t("ownDesign.parts")}</h4>
      {look === "overlay" && <p className="text-xs text-muted-foreground">{t("ownDesign.overlayHint")}</p>}
      <DndContext id={id} sensors={sensors} collisionDetection={closestCenter} onDragEnd={end}>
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
      {/* The edge a look has by itself has no color to choose: only one of the shop's own does. */}
      <DesignFields group="card" first={["align", ...(onPicture ? [] : ["fill", "text"] as const), "corners"]}
        more={["gap", "pad", "border", ...(own?.border ? ["borderColor"] as const : []), "shadow", ...(onPicture || look === "row" ? [] : ["photoPad"] as const), ...(onPicture || bare ? [] : ["photoCorners"] as const),
          "nameSize", "nameWeight", "priceSize", "priceColor"]} />
    </>
  );
}

// ---------------------------------------------------------------------------
// The header

export function HeaderDesign() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme } = useBuilder();
  const own = theme.design?.header, look = theme.layout.header;
  const logoInMiddle = (own?.logo ?? (look === "centered" ? "center" : "left")) === "center";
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
      <DesignFields group="header" first={["height", ...(doc.theme.logo ? ["logoSize"] as const : []), "fill", "text"]} more={["border", ...(own?.border === 0 ? [] : ["borderColor"] as const)]} />
    </>
  );
}
