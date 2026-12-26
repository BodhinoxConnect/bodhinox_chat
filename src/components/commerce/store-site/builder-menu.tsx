"use client";

/** The links of the top menu and the footer: their words and where they lead, dragged or stepped into order. In the top menu a link can have links under it, one level deep. */
import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowDown, ArrowUp, GripVertical, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SHOP_CONTENT_LIMITS, type ShopMenuLink } from "@/lib/commerce/shop-sections";
import { useBuilder } from "./builder-context";
import { useDragWords } from "./builder-block-list";
import { LinkInput } from "./builder-fields";
import { LinkMore } from "./builder-shop-parts";

interface LinksProps { links: ShopMenuLink[]; max: number; onChange: (links: ShopMenuLink[], key?: string) => void; idPrefix: string }

export function MenuLinks({ nested = false, ...list }: LinksProps & { /** Of the top menu: each link can have links under it, a badge and a panel. */ nested?: boolean }) {
  const t = useTranslations("Commerce.storeEditor");
  return (
    <LinkList {...list} add={t("addLink")} below={nested ? (link, i, set) => (
      <>
      <div role="group" aria-label={t("linksUnder", { name: link.label || t("linkLabel") })} className={cn("space-y-2", !!link.under?.length && "border-l-2 border-border pl-2.5")}>
        <LinkList links={link.under ?? []} max={SHOP_CONTENT_LIMITS.submenu} idPrefix={`${list.idPrefix}-${i}-under`} add={t("addLinkUnder")} quiet
          below={(inner, j, put) => <LinkMore link={inner} top={false} id={`${list.idPrefix}-${i}-under-${j}`} onChange={put} />}
          onChange={(under, key) => { const rest = { ...link }; delete rest.under; set(under.length ? { ...rest, under } : rest, key); }} />
      </div>
      <LinkMore link={link} top id={`${list.idPrefix}-${i}`} onChange={set} />
      </>
    ) : undefined} />
  );
}

function LinkList({ links, max, onChange, idPrefix, add, quiet = false, below }: LinksProps & {
  /** What the button that adds one says; `quiet` without a box around it. */
  add: string; quiet?: boolean;
  /** What stands under a link's own settings. */
  below?: (link: ShopMenuLink, i: number, set: (link: ShopMenuLink, key?: string) => void) => ReactNode;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const put = (i: number, link: ShopMenuLink, key?: string) => onChange(links.map((l, j) => (j === i ? link : l)), key);
  const ids = links.map((_, i) => `${idPrefix}-l${i}`);
  const said = useDragWords(ids, (id) => links[ids.indexOf(id)]?.label || t("linkLabel"));
  const end = ({ active, over }: DragEndEvent) => { if (over && active.id !== over.id) onChange(arrayMove(links, ids.indexOf(String(active.id)), ids.indexOf(String(over.id)))); };
  return (
    <>
      {links.length > 0 && (
        <DndContext id={`links-${idPrefix}`} sensors={sensors} collisionDetection={closestCenter} onDragEnd={end} accessibility={said}>
          <SortableContext items={ids} strategy={verticalListSortingStrategy}>
            <ul className="space-y-2">
              {links.map((link, i) => (
                <LinkItem key={i} id={ids[i]} name={link.label || t("linkLabel")}>
                  {(handle) => (
                    <>
                      <Input aria-label={t("linkLabel")} placeholder={t("linkLabel")} disabled={!canEdit} maxLength={40} value={link.label} onChange={(e) => put(i, { ...link, label: e.target.value }, `${idPrefix}-${i}`)} />
                      <LinkInput id={`${idPrefix}-${i}`} label={t("fields.link")} value={link.link} onChange={(v) => put(i, { ...link, link: v ?? "/" })} />
                      {canEdit && (
                        <div className="flex items-center gap-1">
                          {handle}
                          <Button type="button" size="icon-sm" variant="ghost" disabled={i === 0} aria-label={t("moveUp")} title={t("moveUp")} onClick={() => onChange(arrayMove(links, i, i - 1))}><ArrowUp /></Button>
                          <Button type="button" size="icon-sm" variant="ghost" disabled={i === links.length - 1} aria-label={t("moveDown")} title={t("moveDown")} onClick={() => onChange(arrayMove(links, i, i + 1))}><ArrowDown /></Button>
                          <Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={() => onChange(links.filter((_, j) => j !== i))}><Trash2 />{t("removeItem")}</Button>
                        </div>
                      )}
                      {below?.(link, i, (next, key) => put(i, next, key))}
                    </>
                  )}
                </LinkItem>
              ))}
            </ul>
          </SortableContext>
        </DndContext>
      )}
      {canEdit && links.length < max && <Button type="button" variant={quiet ? "ghost" : "outline"} size="sm" onClick={() => onChange([...links, { label: "", link: "/all" }])}><Plus />{add}</Button>}
    </>
  );
}

/** One link of the list. `children` gets the handle it is dragged by, to put among its tools. */
function LinkItem({ id, name, children }: { id: string; name: string; children: (handle: ReactNode) => ReactNode }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const { setNodeRef, setActivatorNodeRef, listeners, attributes, transform, transition, isDragging } = useSortable({ id, disabled: !canEdit });
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={cn("relative space-y-2 rounded-xl border border-border bg-card p-2.5", isDragging && "z-10 shadow-lg")}>
      {children(
        <button ref={setActivatorNodeRef} type="button" {...attributes} {...listeners} aria-label={t("dragSection", { name })} title={t("dragSection", { name })}
          className="inline-grid size-7 shrink-0 cursor-grab touch-none place-items-center rounded-lg text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing pointer-coarse:size-11">
          <GripVertical className="size-4" aria-hidden />
        </button>,
      )}
    </li>
  );
}
