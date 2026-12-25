"use client";

/** Settings of what stands on every page: a badge and a panel for a link of the top menu, the footer's columns, order and look, and the welcome popup. They are placed by builder-menu.tsx and builder-inspector.tsx. */
import { useId } from "react";
import { useTranslations } from "next-intl";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { ArrowDown, ArrowUp, PanelTop, Plus, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FOOTER_LIMITS, footerOrder, MENU_LIMITS, withFooter, withMenuExtras, type FooterColumn, type FooterPart } from "@/lib/commerce/shop-menu";
import { MODULE_SPECS, type FieldValues, type ShopMenuLink } from "@/lib/commerce/shop-sections";
import { Draggable, useDragWords } from "./builder-block-list";
import { useBuilder } from "./builder-context";
import { AnnouncementDesign, FooterDesign } from "./builder-design";
import { ChoiceField, Field, FieldGroup, ImageInput, LinkInput, MoreOptions, SpecField } from "./builder-fields";
import { MenuLinks } from "./builder-menu";

// ---------------------------------------------------------------------------
// The top menu

/** The finer settings of one link: its badge, and for one of the first level how it opens. `onChange` gets the link as it is typed. */
export function LinkMore({ link, top, id, onChange }: { link: ShopMenuLink; top: boolean; id: string; onChange: (link: ShopMenuLink, key?: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit, theme } = useBuilder();
  const { badge, wide, picture } = link;
  const set = (patch: Parameters<typeof withMenuExtras>[1], key?: string) => onChange(withMenuExtras(link, patch), key && `${id}-${key}`);
  return (
    <MoreOptions label={t(top ? "menuMore.more" : "menuMore.badge")} inUse={!!badge || !!wide}>
      <Field id={`${id}-badge`} label={t("menuMore.badge")} hint={t("menuMore.badgeHint")}>
        <Input id={`${id}-badge`} disabled={!canEdit} maxLength={MENU_LIMITS.badge} value={badge ?? ""} onChange={(e) => set({ badge: e.target.value }, "badge")} />
      </Field>
      {top && (
        <div className="space-y-1.5">
          <ChoiceField id={`${id}-opens`} label={t("menuMore.opens")} value={wide ? "wide" : "list"} onChange={(v) => set({ wide: v === "wide" })}
            options={(["list", "wide"] as const).map((v) => ({ value: v, label: t(`menuMore.${v}`) }))} />
          {wide && <p className="text-xs text-muted-foreground">{t(theme.layout.header === "minimal" ? "menuMore.foldedHint" : "menuMore.wideHint")}</p>}
        </div>
      )}
      {top && wide && (
        <>
          <Field id={`${id}-picture`} label={t("menuMore.picture")}><ImageInput id={`${id}-picture`} value={picture?.image ?? null} onChange={(image) => set({ picture: { image } }, "picture")} /></Field>
          <Field id={`${id}-title`} label={t("menuMore.title")}>
            <Input id={`${id}-title`} disabled={!canEdit} maxLength={MENU_LIMITS.title} value={picture?.title ?? ""} onChange={(e) => set({ picture: { title: e.target.value || null } }, "title")} />
          </Field>
          <Field id={`${id}-text`} label={t("menuMore.text")}>
            <Textarea id={`${id}-text`} rows={2} disabled={!canEdit} maxLength={MENU_LIMITS.text} value={picture?.text ?? ""} onChange={(e) => set({ picture: { text: e.target.value || null } }, "text")} />
          </Field>
          <Field id={`${id}-link`} label={t("menuMore.link")}><LinkInput id={`${id}-link`} value={picture?.link ?? null} onChange={(next) => set({ picture: { link: next } }, "link")} /></Field>
        </>
      )}
      {(badge || wide) && canEdit && (
        <div><Button type="button" variant="ghost" size="sm" onClick={() => set({ badge: "", wide: false, picture: { image: null, title: null, text: null, link: null } })}><RotateCcw />{t("ownDesign.reset")}</Button></div>
      )}
    </MoreOptions>
  );
}

// ---------------------------------------------------------------------------
// The header

/** Where several announcements are set: the offer bar takes the place of the one line. Then the letters of both. */
export function SeveralTexts() {
  const t = useTranslations("Commerce.storeEditor");
  const { select } = useBuilder();
  return (
    <>
    <div className="space-y-1.5">
      <Button type="button" variant="outline" size="sm" className="h-auto min-h-8 whitespace-normal" onClick={() => select({ kind: "module", id: "promo_bar" })}><PanelTop />{t("shopParts.several")}</Button>
      <p className="text-xs text-muted-foreground">{t("shopParts.severalHint")}</p>
    </div>
    <AnnouncementDesign />
    </>
  );
}

// ---------------------------------------------------------------------------
// The footer

/** The footer's own columns, the line with the ways to pay, the order of its parts, and its look. */
export function FooterMore() {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, update, canEdit } = useBuilder();
  const { footer } = doc;
  const columns = footer.columns ?? [];
  const set = (patch: Parameters<typeof withFooter>[1], key?: string) => update({ footer: withFooter(footer, patch) }, key);
  const put = (i: number, column: FooterColumn, key?: string) => set({ columns: columns.map((c, j) => (j === i ? column : c)) }, key);
  return (
    <>
      <FieldGroup title={t("shopParts.columns")}>
        <p className="text-xs text-muted-foreground">{t("shopParts.columnsHint")}</p>
        {columns.map((column, i) => (
          <div key={i} role="group" aria-label={column.title || t("shopParts.column", { n: i + 1 })} className="space-y-2 rounded-xl border border-border p-2.5">
            <Input aria-label={t("shopParts.columnTitle")} placeholder={t("shopParts.columnTitle")} disabled={!canEdit} maxLength={FOOTER_LIMITS.title} value={column.title ?? ""}
              onChange={(e) => put(i, { ...column, title: e.target.value || null }, `footer-column-${i}`)} />
            <MenuLinks links={column.links} max={FOOTER_LIMITS.links} idPrefix={`footer-column-${i}`} onChange={(links, key) => put(i, { ...column, links }, key)} />
            {canEdit && (
              <div className="flex items-center gap-1 border-t border-border pt-2">
                <Button type="button" size="icon-sm" variant="ghost" disabled={i === 0} aria-label={t("moveUp")} title={t("moveUp")} onClick={() => set({ columns: arrayMove(columns, i, i - 1) })}><ArrowUp /></Button>
                <Button type="button" size="icon-sm" variant="ghost" disabled={i === columns.length - 1} aria-label={t("moveDown")} title={t("moveDown")} onClick={() => set({ columns: arrayMove(columns, i, i + 1) })}><ArrowDown /></Button>
                <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={() => set({ columns: columns.filter((_, j) => j !== i) })}><Trash2 />{t("removeItem")}</Button>
              </div>
            )}
          </div>
        ))}
        {canEdit && columns.length < FOOTER_LIMITS.columns && (
          <Button type="button" variant="outline" size="sm" onClick={() => set({ columns: [...columns, { title: null, links: [{ label: "", link: "/all" }] }] })}><Plus />{t("shopParts.addColumn")}</Button>
        )}
        <MoreOptions label={t("shopParts.more")} inUse={!!footer.pay || !!footer.order}>
          <Field id="footer-pay" label={t("fields.pay")} hint={t("shopParts.payHint")}>
            <Input id="footer-pay" disabled={!canEdit} maxLength={FOOTER_LIMITS.pay} placeholder={t("shopParts.payExample")} value={footer.pay ?? ""} onChange={(e) => set({ pay: e.target.value }, "footer-pay")} />
          </Field>
          <FooterOrder onChange={(order) => set({ order })} />
        </MoreOptions>
      </FieldGroup>
      <FieldGroup title={t("ownDesign.groups.footer")}><FooterDesign /></FieldGroup>
    </>
  );
}

/** The parts of the footer, dragged into order. The usual order of the footer's look is not stored. */
function FooterOrder({ onChange }: { onChange: (order: FooterPart[] | null) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, canEdit } = useBuilder();
  const id = useId();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const centered = theme.layout.footer === "centered", usual = footerOrder(undefined, centered);
  const all = footerOrder(doc.footer.order, centered);
  // Columns that are not there have no place to move.
  const shown = doc.footer.columns?.length ? all : all.filter((part) => part !== "columns");
  const said = useDragWords(shown, (part) => t(`shopParts.parts.${part as FooterPart}`));
  const end = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const next = arrayMove(all, all.indexOf(active.id as FooterPart), all.indexOf(over.id as FooterPart));
    onChange(next.join() === usual.join() ? null : next);
  };
  return (
    <div className="space-y-1.5">
      <h4 className="text-[13px] font-medium">{t("shopParts.order")}</h4>
      <p className="text-xs text-muted-foreground">{t("shopParts.orderHint")}</p>
      <DndContext id={id} sensors={sensors} collisionDetection={closestCenter} onDragEnd={end} accessibility={said}>
        <SortableContext items={shown} strategy={verticalListSortingStrategy}>
          <ul className="-mx-2 space-y-0.5">
            {shown.map((part) => (
              <Draggable key={part} id={part} name={t(`shopParts.parts.${part}`)}>
                {(handle) => (
                  <div className="flex min-h-9 items-center gap-1 rounded-lg py-1 pr-2 hover:bg-muted pointer-coarse:min-h-11">
                    <span className="shrink-0 [&>button]:w-7 [&>button]:opacity-100 pointer-coarse:[&>button]:w-11">{handle}</span>
                    <span className="min-w-0 flex-1 break-words text-[13px] font-medium">{t(`shopParts.parts.${part}`)}</span>
                  </div>
                )}
              </Draggable>
            ))}
          </ul>
        </SortableContext>
      </DndContext>
      {doc.footer.order && canEdit && <Button type="button" variant="ghost" size="sm" aria-label={`${t("ownDesign.reset")}: ${t("shopParts.order")}`} onClick={() => onChange(null)}><RotateCcw />{t("ownDesign.reset")}</Button>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The welcome popup

/** What says how the popup comes, where and how often; "Reset" takes these back and leaves its words and picture. */
const WHEN_KEYS = ["picturePlace", "when", "delay", "scrollPart", "pages", "often"] as const;

export function PopupFields({ values, onChange }: { values: FieldValues; onChange: (next: FieldValues, key?: string) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const { fields } = MODULE_SPECS.welcome_popup;
  const draw = (key: string, hint?: string) => fields.filter((f) => f.key === key).map((f) => <SpecField key={key} field={f} values={values} idPrefix="welcome_popup" hint={hint} onChange={onChange} />);
  const when = values.when ?? "time";
  const changed = WHEN_KEYS.some((key) => { const field = fields.find((f) => f.key === key); return values[key] !== undefined && values[key] !== (field?.kind === "number" ? field.default : field?.kind === "choice" ? field.options[0] : null); });
  return (
    <>
      {fields.filter((f) => !(WHEN_KEYS as readonly string[]).includes(f.key)).map((f) => draw(f.key))}
      {draw("when")}
      {when === "scroll" ? draw("scrollPart") : draw("delay", when === "leave" ? t("shopParts.popupLeave") : undefined)}
      <MoreOptions inUse={["picturePlace", "pages", "often"].some((key) => values[key] !== undefined)}>
        {values.image ? draw("picturePlace") : null}
        {draw("pages")}
        {draw("often")}
        <p className="text-xs text-muted-foreground">{t("shopParts.popupNever")}</p>
      </MoreOptions>
      {changed && canEdit && (
        <div><Button type="button" variant="ghost" size="sm" onClick={() => onChange(Object.fromEntries(Object.entries(values).filter(([key]) => !(WHEN_KEYS as readonly string[]).includes(key))))}><RotateCcw />{t("ownDesign.reset")}</Button></div>
      )}
    </>
  );
}
