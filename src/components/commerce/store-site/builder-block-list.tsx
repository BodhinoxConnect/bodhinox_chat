"use client";

/**
 * The blocks of a section or module as a list: drag to order them, open one to fill it in, add another. In a blank section each block is
 * of a kind the owner picks, and the list is split by column, so a block can be dragged to another one.
 */
import { useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronDown, Copy, GripVertical, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { plainOfRich } from "@/lib/commerce/shop-rich-text";
import { BLOCK_KINDS, fieldsOf, type BlockKind, type FieldValues, type SectionSpec, type ShopSection } from "@/lib/commerce/shop-sections";
import { columnOf, columnsOf } from "./builder-blocks";
import { useBuilder } from "./builder-context";
import { FieldGroup, SpecFields } from "./builder-fields";
import { BLOCK_ICON } from "./builder-icons";

const TELLING = ["heading", "title", "text", "quote", "question", "label", "value", "name", "caption", "buttonLabel"];
/** The words that tell one section or block from another: its heading, text or name. */
export function partText(...values: FieldValues[]): string | null {
  for (const v of values) for (const key of TELLING) if (typeof v[key] === "string" && v[key]) return plainOfRich(v[key] as string);
  return null;
}

/** The buttons of every kind of block. */
export function KindPicker({ onPick }: { onPick: (kind: BlockKind) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  return (
    <div role="group" aria-label={t("addItem")} className="grid grid-cols-3 gap-1.5">
      {BLOCK_KINDS.map((kind) => {
        const Icon = BLOCK_ICON[kind];
        return (
          <button key={kind} type="button" onClick={() => onPick(kind)}
            className="flex min-h-16 flex-col items-center justify-center gap-1.5 rounded-xl border border-border px-1 py-2 text-xs font-medium outline-none transition-colors hover:border-primary focus-visible:ring-2 focus-visible:ring-ring">
            <Icon className="size-4 text-muted-foreground" aria-hidden />{t(`choices.kind.${kind}`)}
          </button>
        );
      })}
    </div>
  );
}

export function BlockList({ spec, items, name, open, onOpen, onChange, empty, idPrefix, section, addTo }: {
  spec: NonNullable<SectionSpec["items"]>; items: FieldValues[]; name: (n: number) => string; open: number | null; onOpen: (i: number | null) => void;
  onChange: (items: FieldValues[], key?: string) => void; empty: () => FieldValues; idPrefix: string;
  /** The blank section these blocks are in. */
  section?: ShopSection;
  /** A column picked on the canvas to add to. */
  addTo?: number;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const [adding, setAdding] = useState<number | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const columns = section ? columnsOf(section) : 1;
  const inColumn = (c: number) => items.flatMap((item, i) => (columnOf(item, columns) === c ? [i] : []));
  // The list as it is dragged: a column's title, then its blocks.
  const order = Array.from({ length: columns }, (_, c) => [...(columns > 1 ? [`c${c + 1}`] : []), ...inColumn(c + 1).map((i) => `b${i}`)]).flat();
  const full = items.length >= spec.max;
  const addingTo = adding ?? (addTo && !inColumn(addTo).length ? addTo : null);

  const end = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const next = arrayMove(order, order.indexOf(String(active.id)), order.indexOf(String(over.id)));
    let col = 1;
    const moved: FieldValues[] = [];
    let at = 0;
    for (const id of next) {
      if (id.startsWith("c")) { col = Number(id.slice(1)); continue; }
      if (id === active.id) at = moved.length;
      const item = items[Number(id.slice(1))];
      moved.push(columns > 1 ? { ...item, col } : item);
    }
    onChange(moved);
    onOpen(open === null ? null : at);
  };
  const add = (item: FieldValues) => { onChange([...items, item]); onOpen(items.length); setAdding(null); };
  const adder = (col: number) => (!canEdit || full ? null : spec.kinds && addingTo === col
    ? <KindPicker onPick={(kind) => add({ kind, ...(col > 1 && { col }) })} />
    : <Button type="button" variant="outline" size="sm" onClick={() => (spec.kinds ? setAdding(col) : add(empty()))}><Plus />{t("addItem")}</Button>);

  const row = (i: number) => {
    const item = items[i];
    const kind = spec.kinds ? (item.kind as BlockKind) : null;
    return (
      <BlockRow key={`b${i}`} id={`b${i}`} open={open === i} onToggle={() => onOpen(open === i ? null : i)} kind={kind} image={item.image as string | null | undefined}
        title={partText(item) ?? (kind ? t(`choices.kind.${kind}`) : name(i + 1))}>
        <SpecFields fields={fieldsOf(spec, item).filter((f) => f.key !== "kind" && f.key !== "col")} values={item} idPrefix={`${idPrefix}-${i}`} tucked={!!kind}
          onChange={(next, key) => onChange(items.map((it, j) => (j === i ? next : it)), key)} />
        {canEdit && (
          <div className="flex items-center justify-end gap-1">
            <Button type="button" size="sm" variant="ghost" disabled={full} onClick={() => { onChange([...items.slice(0, i + 1), { ...item }, ...items.slice(i + 1)]); onOpen(i + 1); }}><Copy />{t("duplicate")}</Button>
            <Button type="button" size="sm" variant="ghost" disabled={items.length <= spec.min} onClick={() => { onChange(items.filter((_, j) => j !== i)); onOpen(null); }}><Trash2 />{t("removeItem")}</Button>
          </div>
        )}
      </BlockRow>
    );
  };
  return (
    <FieldGroup title={t("blocks")}>
      <DndContext id={`blocks-${idPrefix}`} sensors={sensors} collisionDetection={closestCenter} onDragEnd={end}>
        <SortableContext items={order} strategy={verticalListSortingStrategy}>
          {columns === 1 ? <>{items.length > 0 && <ul className="space-y-1.5">{items.map((_, i) => row(i))}</ul>}{adder(1)}</>
            : Array.from({ length: columns }, (_, c) => (
              <div key={c} className="space-y-1.5">
                <ColumnTitle id={`c${c + 1}`}>{t("columnN", { n: c + 1 })}</ColumnTitle>
                <ul className="space-y-1.5 empty:hidden">{inColumn(c + 1).map(row)}</ul>
                {adder(c + 1)}
              </div>
            ))}
        </SortableContext>
      </DndContext>
      {full && <p className="text-xs text-muted-foreground">{t("blocksFull", { max: spec.max })}</p>}
    </FieldGroup>
  );
}

/** A column's name is a place to drop on, but is not dragged itself. */
function ColumnTitle({ id, children }: { id: string; children: ReactNode }) {
  const { setNodeRef, transform, transition } = useSortable({ id, disabled: { draggable: true } });
  return <h4 ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className="pt-1 text-xs font-medium text-muted-foreground">{children}</h4>;
}

function BlockRow({ id, title, kind, image, open, onToggle, children }: {
  id: string; title: string; kind: BlockKind | null; image?: string | null; open: boolean; onToggle: () => void; children: ReactNode;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit, image: urlOf } = useBuilder();
  const { setNodeRef, setActivatorNodeRef, listeners, attributes, transform, transition, isDragging } = useSortable({ id, disabled: !canEdit });
  const picture = image ? urlOf(image) : null;
  const Icon = kind && BLOCK_ICON[kind];
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={cn("relative rounded-xl border border-border bg-card", isDragging && "z-10 shadow-lg")}>
      <div className="flex items-center pr-1">
        <button type="button" aria-expanded={open} onClick={onToggle}
          className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 text-left text-[13px] font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11">
          {/* eslint-disable-next-line @next/next/no-img-element -- the shop's own picture */}
          {picture ? <img src={picture} alt="" className="size-6 shrink-0 rounded-md object-cover" /> : Icon && <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
          <span className="min-w-0 flex-1 truncate">{title}</span>
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} aria-hidden />
        </button>
        {canEdit && (
          <button ref={setActivatorNodeRef} type="button" {...attributes} {...listeners} aria-label={t("dragSection", { name: title })}
            className="grid size-7 shrink-0 cursor-grab touch-none place-items-center rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing pointer-coarse:size-11">
            <GripVertical className="size-4" aria-hidden />
          </button>
        )}
      </div>
      {open && <div className="space-y-4 border-t border-border px-3 py-3">{children}</div>}
    </li>
  );
}
