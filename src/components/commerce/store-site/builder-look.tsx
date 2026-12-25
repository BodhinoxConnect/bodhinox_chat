"use client";

/**
 * How a section or a block looks: the Design side of its settings. The settings used most are in view, the others behind "More options",
 * and one that does nothing right now is not shown. A default is never stored.
 */
import { useState } from "react";
import { useTranslations } from "next-intl";
import { RotateCcw, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  BLOCK_DESIGN_GROUPS, fieldsOf, SECTION_DESIGN_FIELDS, SECTION_SPECS, SECTION_STYLE_OPTIONS, takesOwnCss, VISITOR_PLACES, VISITOR_WORDS, type BlockDesignGroup, type BlockKind, type FieldValues, type SectionStyle, type ShopField, type ShopSection, type VisitorPlace,
} from "@/lib/commerce/shop-sections";
import { schemeColors, SHOP_SCHEMES } from "@/lib/commerce/shop-templates";
import { inUse, isDesign, ON_PHONE, OWN_HEIGHT, styleOf, usualOnPhone, withoutLook } from "./builder-blocks";
import { useBuilder, type SettingsTab } from "./builder-context";
import { CssInput } from "./builder-css";
import { ChoiceField, Field, FieldGroup, matters, MoreOptions, PhoneField, SpecField, SwitchRow } from "./builder-fields";
import { linkPathOf, linksFit, pageOfSection, setAnchor } from "./builder-pages";
import { unfinishedKey, unfinishedOf } from "./builder-unfinished";

/** Content and Design, at the top of the settings of a section or block. It stays in view while the settings scroll. */
export function SettingsTabs({ of }: { of: "section" | "block" }) {
  const t = useTranslations("Commerce.storeEditor");
  const { tabs, setTab } = useBuilder();
  return (
    <div className="sticky top-0 z-10 border-b border-border bg-card px-4 py-2">
      <SegmentedControl<SettingsTab> size="sm" aria-label={t("settingsTabs.label")} value={tabs[of]} onValueChange={(tab) => setTab(of, tab)}
        className="w-full [&>[role=radiogroup]]:w-full [&_[role=radio]]:flex-1"
        options={[{ value: "content", label: t("settingsTabs.content") }, { value: "design", label: t("settingsTabs.design") }]} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Block

const GROUPS = Object.keys(BLOCK_DESIGN_GROUPS) as BlockDesignGroup[];
/** The settings of each group that are in view; the others are behind "More options". */
const FIRST: ReadonlySet<string> = new Set([
  "align", "phoneAlign", "width", "above", "size", "phoneSize", "textSize", "font", "weight", "textColor", "fill", "corners", "hover", "enter",
]);

/** Fields that need other words in one kind of block. */
export const KIND_NAMES: Partial<Record<BlockKind, Record<string, string>>> = { label: { tone: "labelTone" }, line: { textColor: "lineColor" },
  pay: { points: "payWays" }, copyright: { text: "wordsAfter" }, hours: { text: "wordsAbove" }, search: { text: "wordsInField" }, icon: { image: "ownIcon" }, popup: { heading: "popupTitle", text: "popupText" } };

/**
 * The side a block is on. In a group that puts its blocks in the middle or on the right, a block without a side of its own goes there, so
 * "Left" is a choice like the others (stored as `left`, shop-sections.ts).
 */
function AlignField({ values, side, idPrefix, onChange }: { values: FieldValues; side: string; idPrefix: string; onChange: (next: FieldValues, key?: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const usual = side === "left" ? "left" : "same";
  const set = (choice: string) => {
    const next = { ...values };
    delete next.left;
    delete next.align;
    if (choice === "center" || choice === "right") next.align = choice;
    else if (choice !== usual) next.left = "yes";
    onChange(next, `${idPrefix}-align`);
  };
  return (
    <ChoiceField label={t("fields.align")} value={values.left === "yes" ? "left" : (values.align as string | null | undefined) ?? usual} onChange={set}
      options={[...(usual === "same" ? [{ value: "same", label: t("groupLook.likeGroup") }] : []), ...(["left", "center", "right"] as const).map((value) => ({ value: value as string, label: t(`choices.align.${value}`) }))]} />
  );
}

/** What a group does with its blocks, in words that fit the way they stand. The first settings are those most groups need. */
export function GroupFields({ values, idPrefix, linkOff, onChange }: { values: FieldValues; idPrefix: string; /** Its link is not used, as something in it is a link itself. */ linkOff: boolean; onChange: (next: FieldValues, key?: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const fields = fieldsOf(SECTION_SPECS.blocks.items, values);
  const beside = values.flow === "beside";
  const field = (key: string, name?: string) => <SpecField key={key} field={fields.find((f) => f.key === key)!} values={values} idPrefix={idPrefix} onChange={onChange} name={name} />;
  const choice = (key: "along" | "across", label: string, options: [value: string, label: string][]) => {
    const value = (values[key] as string | null | undefined) ?? "start";
    return (
      <ChoiceField label={label} value={options.some(([o]) => o === value) ? value : "start"} options={options.map(([value, label]) => ({ value, label }))}
        onChange={(v) => onChange({ ...values, [key]: v }, `${idPrefix}-${key}`)} />
    );
  };
  const sides: [string, string][] = [["start", t("choices.align.left")], ["middle", t("choices.align.center")], ["end", t("choices.align.right")]];
  const heights: [string, string][] = [["start", t("choices.valign.top")], ["middle", t("choices.valign.middle")], ["end", t("choices.valign.bottom")]];
  const spread: [string, string] = ["spread", t("choices.along.spread")];
  const rare = fields.filter((f) => ["minTall", "image", "shadeColor", "shadeLook", "fit", "focus", "link", ...(beside ? ["wrap"] : ["along"])].includes(f.key));
  return (
    <>
      {field("flow")}
      {field("between")}
      {beside ? <>{choice("along", t("groupLook.inRow"), [...sides, spread])}{choice("across", t("groupLook.upDown"), [...heights, ["spread", t("groupLook.sameHeight")]])}{field("flowPhone")}</> : choice("across", t("groupLook.side"), sides)}
      <MoreOptions inUse={inUse(rare, values)}>
        {beside && field("wrap")}
        {field("minTall")}
        {!beside && choice("along", t("groupLook.upDown"), [...heights, spread])}
        {field("image", "background")}
        {!!values.image && ["overlay", "shadeColor", "shadeLook", "fit", "focus"].map((key) => field(key))}
        {field("link")}
        {linkOff && <p className="text-xs text-muted-foreground">{t("groupLook.linkOff")}</p>}
      </MoreOptions>
    </>
  );
}

/** The values for phones that have a control only while the phone is looked at; the older ones also stand beside the computer's. */
const PHONE_VIEW: ReadonlySet<string> = new Set(["phoneWidth", "phoneAbove", "phonePad", "phoneTextSize", "phoneCorners"]);
const PHONE_KEYS: ReadonlySet<string> = new Set(Object.values(ON_PHONE));

/** `side`: where the group around the block puts those without a side of their own. `stacked`: the row it is in is a column on phones. */
export function BlockLook({ fields, values, side = "left", stacked = false, idPrefix, onChange }: { fields: ShopField[]; values: FieldValues; side?: string; stacked?: boolean; idPrefix: string; onChange: (next: FieldValues, key?: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit, phoneView } = useBuilder();
  const design = fields.filter(isDesign);
  const phoneOf = (f: ShopField) => (phoneView ? design.find((own) => own.key === ON_PHONE[f.key]) : undefined);
  // Letters without a named size are set by their pixels.
  const sized = design.some((f) => f.key === "size" || f.key === "textSize");
  // A size in pixels is drawn in place of the named one above it. A named size of the words on phones is only beaten by pixels for phones.
  const inPixels = sized && (phoneView && !design.some((f) => f.key === "size") ? !!values.phonePx : !!values.px || (phoneView && !!values.phonePx));
  const first = (f: ShopField) => FIRST.has(f.key) || (!sized && (f.key === "px" || f.key === "phonePx"));
  const draw = (list: ShopField[]) => list.map((f) => {
    const own = phoneOf(f);
    if (own) return <PhoneField key={own.key} hint={f.key === "px" && inPixels ? t("pxHint") : undefined} field={f} own={own} usual={usualOnPhone(f.key, values, { side, stacked })} values={values} idPrefix={idPrefix} onChange={onChange} name={KIND_NAMES[values.kind as BlockKind]?.[f.key]} />;
    return f.key === "align" ? <AlignField key={f.key} values={values} side={side} idPrefix={idPrefix} onChange={onChange} /> :
    <SpecField key={f.key} field={f} values={values} idPrefix={idPrefix} onChange={onChange} name={KIND_NAMES[values.kind as BlockKind]?.[f.key]}
      hint={f.key === "px" && inPixels ? t("pxHint") : undefined} />;
  });
  return (
    <>
      {phoneView && <p className="flex gap-2 border-b border-border px-4 py-3 text-xs text-muted-foreground"><Smartphone className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden /><span className="min-w-0">{t("phoneLook.note")}</span></p>}
      {GROUPS.map((group) => {
        const mine = (BLOCK_DESIGN_GROUPS[group] as readonly string[]).flatMap((key) => design.filter((f) => f.key === key && matters(f, values) && !(phoneView ? PHONE_KEYS : PHONE_VIEW).has(key)));
        const more = mine.filter((f) => !first(f));
        return mine.length > 0 && (
          <FieldGroup key={`${group}${phoneView}`} title={t(`lookGroups.${group}`)}>
            {draw(mine.filter(first))}
            {more.length > 0 && <MoreOptions inUse={inUse([...more, ...more.flatMap((f) => phoneOf(f) ?? [])], values)}>{draw(more)}</MoreOptions>}
          </FieldGroup>
        );
      })}
      {canEdit && (inUse(design, values) || values.left === "yes") && (
        <div className="px-3 py-3"><Button type="button" size="sm" variant="ghost" onClick={() => onChange(withoutLook(values))}><RotateCcw />{t("resetLook")}</Button></div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Section

type StyleChoice = Exclude<keyof typeof SECTION_STYLE_OPTIONS, "scheme">;
/** Not how a section looks, so "Reset" leaves them. */
const KEPT: ReadonlySet<string> = new Set(["anchor", "from", "until"]);
const designField = (key: string): ShopField => SECTION_DESIGN_FIELDS.find((f) => f.key === key)!;

/** The campaign words in a text with commas, as they are kept. */
const wordsIn = (text: string): string[] => {
  const words = text.split(",").map((word) => word.trim().slice(0, VISITOR_WORDS.length).trim()).filter(Boolean);
  return words.filter((word, i) => words.findIndex((w) => w.toLowerCase() === word.toLowerCase()) === i).slice(0, VISITOR_WORDS.most);
};

/** Who sees a section: everyone, or those who come from some places. Until one is picked it stays there for everyone. */
function VisitorsField({ section }: { section: ShopSection }) {
  const t = useTranslations("Commerce.storeEditor");
  const { setSection, canEdit } = useBuilder();
  const { words = [], from = [] } = section.visitors ?? {}, id = `${section.id}-visitor-words`;
  const [picking, setPicking] = useState(false);
  const [typed, setTyped] = useState("");
  const set = (next: { words: string[]; from: VisitorPlace[] }, key?: string) => setSection(section.id, {
    visitors: next.words.length || next.from.length ? { ...(next.words.length && { words: next.words }), ...(next.from.length && { from: next.from }) } : undefined }, key);
  const some = picking || !!section.visitors;
  return (
    <>
      <ChoiceField label={t("visitors.label")} value={some ? "some" : "all"} options={[{ value: "all", label: t("visitors.all") }, { value: "some", label: t("visitors.some") }]}
        onChange={(v) => { setPicking(v === "some"); if (v === "all" && section.visitors) set({ words: [], from: [] }); }} />
      {some && (
        <>
          <Field id={id} label={t("visitors.words")} hint={t("visitors.wordsHint")}>
            {/* A comma at the end is kept while more is typed. */}
            <Input id={id} value={wordsIn(typed).join() === words.join() ? typed : words.join(", ")} maxLength={150} disabled={!canEdit} placeholder="diwali, newsletter"
              onChange={(e) => { setTyped(e.target.value); setPicking(true); set({ words: wordsIn(e.target.value), from }, id); }} />
          </Field>
          <div>
            {VISITOR_PLACES.map((place) => (
              <SwitchRow key={place} label={t(`visitors.places.${place}`)} checked={from.includes(place)}
                onChange={(on) => { setPicking(true); set({ words, from: VISITOR_PLACES.filter((p) => (p === place ? on : from.includes(p))) }); }} />
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{t("visitors.hint")}</p>
        </>
      )}
    </>
  );
}

export function SectionLook({ section }: { section: ShopSection }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, setSection, update, canEdit } = useBuilder();
  const style: SectionStyle = section.style ?? {}, ownCss = takesOwnCss(pageOfSection(doc, section.id), section);
  const values = style as FieldValues;
  const back = style.back ?? "scheme";
  const scheme = style.scheme ?? "page";
  const idPrefix = `${section.id}-look`;
  const set = (next: FieldValues, key?: string) => setSection(section.id, { style: styleOf(next) }, key);

  const choice = (key: StyleChoice) => (
    <ChoiceField key={key} label={t(`sectionStyle.${key}.label`)} value={(style[key] as string | undefined) ?? SECTION_STYLE_OPTIONS[key][0]}
      options={(SECTION_STYLE_OPTIONS[key] as readonly string[]).map((o) => ({ value: o, label: t(`sectionStyle.${key}.${o}` as never) }))}
      onChange={(v) => set({ ...values, [key]: v })} />
  );
  const field = (key: string) => <SpecField key={key} field={designField(key)} values={values} idPrefix={idPrefix} onChange={set} />;
  const changed = (...keys: (keyof SectionStyle)[]) => keys.some((key) => style[key] !== undefined);
  const ownHeight = OWN_HEIGHT.has(section.type);
  // Its title is over it, and not in the middle already.
  const hasTitle = SECTION_SPECS[section.type].fields.some((f) => f.key === "title") && section.type !== "logo_strip" && section.type !== "contact" && section.settings.align !== "center";

  return (
    <>
      <FieldGroup title={t("lookGroups.colors")}>
        <Field label={t("sectionStyle.scheme.label")}>
          <div role="group" aria-label={t("sectionStyle.scheme.label")} className="grid grid-cols-5 gap-1.5">
            {SHOP_SCHEMES.map((id) => {
              const colors = schemeColors(theme.colors, id);
              const on = scheme === id;
              const name = t(`sectionStyle.scheme.${id}`);
              return (
                <button key={id} type="button" aria-pressed={on} aria-label={name} title={name} disabled={!canEdit} onClick={() => set({ ...values, scheme: id })}
                  className={cn("flex aspect-square flex-col items-center justify-center gap-1 rounded-xl border text-[15px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    on ? "border-primary ring-1 ring-primary" : "border-border")} style={{ background: colors.background, color: colors.text }}>
                  <span aria-hidden>Aa</span>
                  <span aria-hidden className="h-1.5 w-5 rounded-full" style={{ background: colors.primary }} />
                </button>
              );
            })}
          </div>
          <p className="text-xs text-muted-foreground">{t(`sectionStyle.scheme.${scheme}`)}</p>
        </Field>
        {choice("headings")}
        {hasTitle && choice("titles")}
      </FieldGroup>

      <FieldGroup title={t("lookGroups.back")}>
        {choice("back")}
        {back === "color" && <>{field("backColor")}{field("textColor")}</>}
        {back === "blend" && <>{field("backColor")}{field("backColor2")}<MoreOptions inUse={changed("angle", "textColor")}>{field("angle")}{field("textColor")}</MoreOptions></>}
        {back === "picture" && <>{field("backImage")}{field("overlay")}<MoreOptions inUse={changed("textColor", "backMove", "shadeColor", "shadeLook", "backFit", "backFocus")}>{field("shadeColor")}{choice("shadeLook")}{choice("backFit")}{choice("backFocus")}{field("textColor")}{choice("backMove")}</MoreOptions></>}
      </FieldGroup>

      <FieldGroup title={t("lookGroups.space")}>
        {choice("space")}
        {choice("width")}
        <MoreOptions inUse={changed("phoneSpace", "top", "bottom", "roomLeft", "roomRight", "inner", "breaks", "edgeTop", "edgeBottom") || (!ownHeight && changed("minHeight"))}>
          {choice("phoneSpace")}{field("top")}{field("bottom")}{field("roomLeft")}{field("roomRight")}{choice("inner")}{!ownHeight && choice("minHeight")}{choice("breaks")}{choice("edgeTop")}{choice("edgeBottom")}
        </MoreOptions>
      </FieldGroup>

      <FieldGroup title={t("lookGroups.edge")}>
        {choice("corners")}
        {field("border")}
        {matters(designField("borderColor"), values) && field("borderColor")}
        {choice("shadow")}
      </FieldGroup>

      <FieldGroup title={t("lookGroups.page")}>
        {choice("motion")}
        {choice("show")}
        {/* Links can lead to a section of Home or of an own page only. */}
        {linkPathOf(doc, pageOfSection(doc, section.id)) !== null && (
          <SpecField field={designField("anchor")} values={values} idPrefix={idPrefix} onChange={(next) => {
            const changed = setAnchor(doc, section.id, next.anchor as string | null);
            if (linksFit(doc, changed)) update(changed);
            else toast.error(t("anchorTooLong"));
          }} />
        )}
        {(ownCss || style.css) && (
          <MoreOptions inUse={changed("css") || unfinishedOf(unfinishedKey(section, "css"), style.css ?? null) !== null}>
            <CssInput key={section.id} section={section} used={ownCss} onChange={(css) => set({ ...Object.fromEntries(Object.entries(values).filter(([key]) => key !== "css")), ...(css && { css }) }, `${idPrefix}-css`)} />
          </MoreOptions>
        )}
      </FieldGroup>

      <FieldGroup title={t("dates.title")}>
        {field("from")}
        {field("until")}
        <p className="text-xs text-muted-foreground">{t(style.from && style.until && Date.parse(style.until) <= Date.parse(style.from) ? "dates.wrong" : "dates.hint")}</p>
        <MoreOptions key={`${section.id}-visitors`} inUse={!!section.visitors}><VisitorsField key={section.id} section={section} /></MoreOptions>
      </FieldGroup>
      {canEdit && Object.keys(style).some((key) => !KEPT.has(key)) && (
        <div className="px-3 py-3"><Button type="button" size="sm" variant="ghost" onClick={() => set({ anchor: style.anchor ?? null, from: style.from ?? null, until: style.until ?? null })}><RotateCcw />{t("resetLook")}</Button></div>
      )}
    </>
  );
}
