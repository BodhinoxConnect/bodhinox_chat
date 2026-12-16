"use client";

/** The settings of the product page's main part (what stands beside the photos, and in which order), of the product lists, and of a design of the product page or the lists for some products or categories. */
import { useTranslations } from "next-intl";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Copy, Layers, LayoutGrid, Package, RotateCcw, Tags, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/ui/option-select";
import { Switch } from "@/components/ui/switch";
import {
  FIXED_PARTS, LIST_COLUMNS, LIST_PARTS, moduleOf, PART_MODULES, partsInOrder, PRODUCT_PARTS, SHOP_CONTENT_LIMITS,
  type ListPage, type PageDesign, type ProductPage, type ProductPart, type ShopModuleId,
} from "@/lib/commerce/shop-sections";
import { Draggable, Row } from "./builder-block-list";
import { useBuilder } from "./builder-context";
import { ChoiceField, Field, FieldGroup, ProductInput } from "./builder-fields";
import { MODULE_ICON } from "./builder-icons";
import { addDesign, designOf, listPageOf, mainPageOf, partOfModule, productPageOf, removeDesign, setDesign, withListPage, withProductPage } from "./builder-pages";
import { Shell } from "./builder-panels";
import { LayoutChoice } from "./builder-theme";

// ---------------------------------------------------------------------------
// The main part of the product page

/** Parts that are not on every product, or are written somewhere else. */
const PART_HINT: Partial<Record<ProductPart, "options" | "below" | "soldOut" | "fromProduct">> = {
  options: "options", size_guide: "below", notes: "below", alert: "soldOut", description: "fromProduct", details: "fromProduct", disclosure: "fromProduct",
};
/** Modules of the product page that have settings, or stand outside the list of parts. */
const MORE_MODULES = ["buy_now", "photo_zoom", "color_circles", "buy_notes", "size_guide", "reviews", "bought_together"] as const satisfies readonly ShopModuleId[];

export function ProductMainInspector({ onBack }: { onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, page: shown, update, canEdit, select, setWorkspace } = useBuilder();
  const page = mainPageOf(doc, shown) === "product" ? shown : "product";
  const own = productPageOf(doc, page);
  const set = (patch: Partial<ProductPage>) => update(withProductPage(doc, page, { ...own, ...patch }));
  const shownHere = (id: ShopModuleId) => { const part = partOfModule(id); return moduleOf(doc.modules, id).on && !(part && own?.off?.includes(part)); };
  return (
    <Shell title={t("mainPart.product")} hint={t("main.hint")} onBack={onBack}>
      <FieldGroup title={t("main.arrangement")}>
        <LayoutChoice part="product" />
        {designOf(doc, page) && <p className="text-xs text-muted-foreground">{t("main.wholeShop")}</p>}
        {theme.layout.product !== "stacked" && (
          <div className="space-y-1.5">
            <ChoiceField label={t("fields.imageSide")} value={own?.side ?? "left"} onChange={(side) => set({ side: side === "right" ? side : undefined })}
              options={(["left", "right"] as const).map((side) => ({ value: side, label: t(`choices.imageSide.${side}`) }))} />
            <p className="text-xs text-muted-foreground">{t("main.sideHint")}</p>
          </div>
        )}
      </FieldGroup>
      <FieldGroup title={t("main.order")}>
        <PartList page={page} set={set} />
        {own?.order && canEdit && <Button type="button" variant="outline" size="sm" onClick={() => set({ order: undefined })}><RotateCcw />{t("main.reset")}</Button>}
      </FieldGroup>
      <FieldGroup title={t("main.more")}>
        <ul className="-mx-2 space-y-0.5">
          {MORE_MODULES.map((id) => (
            <li key={id}>
              <Row icon={MODULE_ICON[id]} label={t(`modules.${id}.name`)} detail={t(shownHere(id) ? "main.on" : "main.off")}
                onClick={() => { setWorkspace("modules"); select({ kind: "module", id }); }} />
            </li>
          ))}
        </ul>
      </FieldGroup>
    </Shell>
  );
}

/** Every part beside the photos: dragged into order, and left out with its switch. */
function PartList({ page, set }: { page: string; set: (patch: Partial<ProductPage>) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, update, canEdit } = useBuilder();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const own = productPageOf(doc, page);
  const parts = partsInOrder(own);
  const off = own?.off ?? [];
  const inShop = (part: ProductPart) => PART_MODULES[part]?.some((id) => moduleOf(doc.modules, id).on) ?? true;
  const end = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const order = arrayMove(parts, parts.indexOf(active.id as ProductPart), parts.indexOf(over.id as ProductPart));
    set({ order: order.some((part, i) => part !== PRODUCT_PARTS[i]) ? order : undefined });
  };
  const turn = (part: ProductPart, on: boolean) => {
    // Left out of this page only: another design can still show it.
    if (!on) { set({ off: [...off, part] }); return; }
    const next = withProductPage(doc, page, { ...own, off: off.filter((p) => p !== part) });
    const missing = inShop(part) ? undefined : PART_MODULES[part]?.[0];
    update(missing ? { ...next, modules: { ...doc.modules, [missing]: { ...moduleOf(doc.modules, missing), on: true } } } : next);
  };
  return (
    <DndContext id="product-parts" sensors={sensors} collisionDetection={closestCenter} onDragEnd={end}>
      <SortableContext items={parts} strategy={verticalListSortingStrategy}>
        <ul className="-mx-2 space-y-0.5">
          {parts.map((part) => {
            const name = t(`productParts.${part}`);
            const hint = inShop(part) ? PART_HINT[part] : "moduleOff";
            return (
              <Draggable key={part} id={part} name={name}>
                {(handle) => (
                  <div className="group/row flex min-h-9 items-center gap-1 rounded-lg py-1 pr-2 hover:bg-muted pointer-coarse:min-h-11">
                    {/* This list is here to be put in order, so its handles are always in view. */}
                    {handle ? <span className="shrink-0 [&>button]:w-7 [&>button]:opacity-100 pointer-coarse:[&>button]:w-11">{handle}</span> : <span aria-hidden className="w-1 shrink-0" />}
                    <span className="min-w-0 flex-1 break-words text-[13px]">
                      <span className="block font-medium">{name}</span>
                      {hint && <span className="block text-xs text-muted-foreground">{t(`partHints.${hint}`)}</span>}
                    </span>
                    {FIXED_PARTS.has(part) ? <span className="shrink-0 text-xs text-muted-foreground">{t("main.always")}</span>
                      : <Switch checked={inShop(part) && !off.includes(part)} disabled={!canEdit} aria-label={name} onCheckedChange={(on) => turn(part, on)} />}
                  </div>
                )}
              </Draggable>
            );
          })}
        </ul>
      </SortableContext>
    </DndContext>
  );
}

// ---------------------------------------------------------------------------
// The product lists

/** Something that is shown or left out, with its switch at the end of the line. */
function SwitchRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (on: boolean) => void }) {
  const { canEdit } = useBuilder();
  return (
    <label className="flex min-h-9 items-center justify-between gap-3 text-[13px] font-medium pointer-coarse:min-h-11">
      <span className="min-w-0 break-words">{label}{hint && <span className="block text-xs font-normal text-muted-foreground">{hint}</span>}</span>
      <Switch checked={checked} disabled={!canEdit} aria-label={label} onCheckedChange={onChange} />
    </label>
  );
}

/** The list on the canvas: a design of one, or the usual one, which the search results follow. */
export function ListMainInspector({ onBack }: { onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, theme, page: shown, update } = useBuilder();
  const design = designOf(doc, shown);
  const page = design ? shown : "catalogue";
  const own = listPageOf(doc, page);
  const off = own?.off ?? [];
  const set = (patch: Partial<ListPage>) => update(withListPage(doc, page, { ...own, ...patch }));
  return (
    <Shell title={t("mainPart.catalogue")} hint={t("list.hint")} onBack={onBack}>
      <FieldGroup title={t("designs.products")}>
        {!design && <p className="text-xs text-muted-foreground">{t("list.shared")}{doc.designs?.some((d) => d.page === "catalogue") && ` ${t("list.designsOwn")}`}</p>}
        {theme.layout.card === "row" ? <p className="text-xs text-muted-foreground">{t("list.rowCard")}</p> : (
          <>
            <ChoiceField label={t("fields.perRow")} value={String(own?.columns ?? "")} onChange={(v) => set({ columns: LIST_COLUMNS.find((n) => String(n) === v) })}
              options={[{ value: "", label: t("list.ofTheme", { n: theme.layout.columns }) }, ...LIST_COLUMNS.map((n) => ({ value: String(n), label: String(n) }))]} />
            <ChoiceField label={t("list.phone")} value={own?.phone ? "1" : "2"} onChange={(v) => set({ phone: v === "1" ? 1 : undefined })} options={["2", "1"].map((n) => ({ value: n, label: n }))} />
          </>
        )}
        <SwitchRow label={t("list.sale")} checked={!!own?.sale} onChange={(on) => set({ sale: on || undefined })} />
        <SwitchRow label={t("list.quick")} hint={t("list.quickHint")} checked={!!own?.quick} onChange={(on) => set({ quick: on || undefined })} />
        <div className="space-y-1.5">
          <LayoutChoice part="card" />
          <p className="text-xs text-muted-foreground">{t("list.cardHint")}</p>
        </div>
      </FieldGroup>
      <FieldGroup title={t("list.filters")}>
        <div className="space-y-1.5">
          <ChoiceField label={t("list.place")} value={own?.filters ?? "top"} onChange={(v) => set({ filters: v === "side" ? v : undefined })}
            options={(["top", "side"] as const).map((v) => ({ value: v, label: t(`list.places.${v}`) }))} />
          <p className="text-xs text-muted-foreground">{t("list.placeHint")}</p>
        </div>
        {LIST_PARTS.map((part) => (
          <SwitchRow key={part} label={t(`list.parts.${part}`)} hint={part === "price" || part === "option" ? t("list.partHint") : undefined} checked={!off.includes(part)}
            onChange={(on) => set({ off: on ? off.filter((p) => p !== part) : [...off, part] })} />
        ))}
        {!design && <SwitchRow label={t("list.all")} checked={!!own?.all} onChange={(on) => set({ all: on || undefined })} />}
      </FieldGroup>
    </Shell>
  );
}

// ---------------------------------------------------------------------------
// A design for some products or categories

type UsedFor = "categories" | "products" | "collections";
const USED_FOR = { product: ["categories", "products"], catalogue: ["categories", "collections"] } as const satisfies Record<PageDesign["page"], readonly UsedFor[]>;

export function DesignInspector({ id, onBack }: { id: string; onBack?: () => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const confirm = useConfirm();
  const { doc, update, canEdit, select, setPage, setWorkspace } = useBuilder();
  const design = designOf(doc, `design:${id}`);
  if (!design) return null;
  const ofProduct = design.page === "product";
  const name = design.name || t(ofProduct ? "designs.newProduct" : "designs.newList");
  const open = (main: boolean) => { setPage(`design:${id}`); setWorkspace("sections"); select(main ? { kind: "main" } : null); };
  const duplicate = () => {
    const next = addDesign(doc, `design:${id}`, t("copyOf", { name }).slice(0, 60));
    update({ designs: next.doc.designs });
    setPage(`design:${next.id}`);
    select({ kind: "design", id: next.id });
  };
  const remove = async () => {
    if (!(await confirm({ title: t("designs.removeTitle", { name }), body: t("designs.removeBody"), confirmLabel: t("designs.remove"), destructive: true }))) return;
    update(removeDesign(doc, id));
    setPage(design.page);
    select(null);
  };
  return (
    <Shell title={name} hint={t("designs.panelHint")} onBack={onBack}>
      <FieldGroup>
        <div className="space-y-2">
          <Button type="button" variant="outline" className="w-full" onClick={() => open(false)}><Layers />{t("editSections")}</Button>
          <Button type="button" variant="outline" className="w-full" onClick={() => open(true)}>{ofProduct ? <Package /> : <LayoutGrid />}{t(`mainPart.${design.page}`)}</Button>
        </div>
        <Field id="design-name" label={t("fields.name")}>
          <Input id="design-name" maxLength={60} required disabled={!canEdit} value={design.name} aria-invalid={!design.name.trim()} onChange={(e) => update(setDesign(doc, id, { name: e.target.value }), `design-name-${id}`)} />
        </Field>
        {USED_FOR[design.page].every((of) => !design[of].length) && <p className="text-xs text-muted-foreground">{t("designs.pickFor")}</p>}
      </FieldGroup>
      {USED_FOR[design.page].map((of) => <UsedForList key={of} design={design} of={of} />)}
      {canEdit && (
        <div className="flex flex-wrap gap-1 px-3 py-3">
          {doc.designs!.length < SHOP_CONTENT_LIMITS.designs && <Button type="button" size="sm" variant="ghost" onClick={duplicate}><Copy />{t("duplicate")}</Button>}
          <Button type="button" size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => void remove()}><Trash2 />{t("designs.remove")}</Button>
        </div>
      )}
    </Shell>
  );
}

const USED_FOR_ICON = { categories: Tags, products: Package, collections: LayoutGrid };

/** The categories, products or collections a design is for, and one way to add to them. */
function UsedForList({ design, of }: { design: PageDesign; of: UsedFor }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, view, update, canEdit } = useBuilder();
  const { tree, collections, products } = view.preview;
  const chosen = design[of];
  const Icon = USED_FOR_ICON[of];
  const set = (ids: string[]) => update(setDesign(doc, design.id, { [of]: ids }));
  const add = (id: string) => { if (!chosen.includes(id)) set([...chosen, id]); };
  const options = of === "categories"
    // Two categories can each have a "Shirts" in them.
    ? tree.map((c) => { const over = tree.find((p) => p.id === c.parentId); return { value: c.id, label: [over, c].flatMap((one) => (one ? [one.name || t("categoryPrefix")] : [])).join(": ") }; })
    : of === "collections" ? collections.map((c) => ({ value: c.id, label: c.published ? c.title : `${c.title} (${t("unpublished")})` })) : [];
  // Only some of the shop's products are known here, so one without a name may well be in the shop.
  const nameOf = (id: string) => (of === "products" ? products.find((p) => p.id === id)?.name ?? t("oneProduct") : options.find((o) => o.value === id)?.label ?? t("designs.gone"));
  const inputId = `design-${design.id}-${of}`;
  return (
    <FieldGroup title={t(`designs.${of}`)}>
      {of !== "collections" && <p className="text-xs text-muted-foreground">{t(of === "categories" ? "designs.withSubs" : "designs.productWins")}</p>}
      {chosen.length > 0 && (
        <ul className="space-y-1">
          {chosen.map((id) => {
            const name = nameOf(id);
            const picture = of === "products" ? products.find((p) => p.id === id)?.images[0] : null;
            // The first design that names it is the one buyers see.
            const first = doc.designs?.find((d) => d.page === design.page && d[of].includes(id));
            return (
              <li key={id} className="flex min-h-9 items-center gap-2.5 text-[13px]">
                {picture
                  // eslint-disable-next-line @next/next/no-img-element -- the shop's own picture
                  ? <img src={picture} alt="" className="size-5 shrink-0 rounded object-cover" />
                  : <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
                <span className="min-w-0 flex-1 break-words">
                  <span className="block">{name}</span>
                  {first && first.id !== design.id && <span className="block text-xs text-muted-foreground">{t("designs.takenBy", { name: first.name })}</span>}
                </span>
                {canEdit && <Button type="button" size="icon-sm" variant="ghost" aria-label={t("designs.removeOne", { name })} title={t("designs.removeOne", { name })} onClick={() => set(chosen.filter((other) => other !== id))}><Trash2 /></Button>}
              </li>
            );
          })}
        </ul>
      )}
      {canEdit && (chosen.length >= SHOP_CONTENT_LIMITS.designFor ? <p className="text-xs text-muted-foreground">{t("designs.listFull", { max: SHOP_CONTENT_LIMITS.designFor })}</p> : (
        <Field id={inputId} label={t(`designs.addTo.${of}`)}>
          {of === "products"
            ? <ProductInput id={inputId} value={null} onChange={(id) => { if (id) add(id); }} />
            : <OptionSelect id={inputId} value="" placeholder={t(`designs.choose.${of}`)} disabled={options.every((o) => chosen.includes(o.value))} onValueChange={add} options={options.filter((o) => !chosen.includes(o.value))} />}
        </Field>
      ))}
    </FieldGroup>
  );
}
