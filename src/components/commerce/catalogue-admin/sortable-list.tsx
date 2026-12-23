"use client";

/**
 * A list the owner puts in order: drag by the handle (mouse, touch or
 * keyboard: space, arrows, space), or press Move up / Move down.
 */
import type { ReactNode } from "react";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type Announcements, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowDown, ArrowUp, GripVertical } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";

export function SortableList<T extends { id: string }>({ listId, items, nameOf, disabled, onReorder, className, row, after }: {
  /** Unique on the page. */
  listId: string;
  items: T[];
  nameOf: (item: T) => string;
  /** No moving (read-only, or a save is running). */
  disabled?: boolean;
  onReorder: (ids: string[]) => void;
  className?: string;
  /** The row's content, after the drag handle. */
  row: (item: T) => ReactNode;
  /** Drawn under the row, inside its list item (a category's own sub-categories). */
  after?: (item: T) => ReactNode;
}) {
  const t = useTranslations("Commerce.catalogue.order");
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const ids = items.map((i) => i.id);
  const name = (id: unknown) => { const item = items.find((i) => i.id === String(id)); return item ? nameOf(item) : ""; };
  const place = (id: unknown) => ids.indexOf(String(id)) + 1;
  const announcements: Announcements = {
    onDragStart: ({ active }) => t("picked", { name: name(active.id) }),
    onDragOver: ({ active, over }) => (over ? t("over", { name: name(active.id), position: place(over.id), total: ids.length }) : undefined),
    onDragEnd: ({ active, over }) => t("dropped", { name: name(active.id), position: place(over?.id ?? active.id), total: ids.length }),
    onDragCancel: ({ active }) => t("cancelled", { name: name(active.id) }),
  };
  const move = (from: number, to: number) => onReorder(arrayMove(ids, from, to));
  const end = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id) move(ids.indexOf(String(active.id)), ids.indexOf(String(over.id)));
  };
  return (
    <DndContext id={listId} sensors={sensors} collisionDetection={closestCenter} onDragEnd={end}
      accessibility={{ announcements, screenReaderInstructions: { draggable: t("help") } }}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ul className={className}>
          {items.map((item, i) => (
            <SortableRow key={item.id} id={item.id} name={nameOf(item)} disabled={disabled} first={i === 0} last={i === items.length - 1}
              onUp={() => move(i, i - 1)} onDown={() => move(i, i + 1)} after={after?.(item)}>
              {row(item)}
            </SortableRow>
          ))}
        </ul>
      </SortableContext>
    </DndContext>
  );
}

function SortableRow({ id, name, disabled, first, last, onUp, onDown, after, children }: {
  id: string; name: string; disabled?: boolean; first: boolean; last: boolean; onUp: () => void; onDown: () => void; after?: ReactNode; children: ReactNode;
}) {
  const t = useTranslations("Commerce.catalogue.order");
  const { setNodeRef, setActivatorNodeRef, listeners, attributes, transform, transition, isDragging } = useSortable({ id, disabled });
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={isDragging ? "relative z-10 bg-card shadow-md" : undefined}>
      <div className="group/row flex items-center gap-1 px-2 py-2">
        {/* Phones move with the arrows: the handle would take the name's room. */}
        {!disabled && (
          <Button ref={setActivatorNodeRef} type="button" variant="ghost" size="icon-sm" className="shrink-0 cursor-grab touch-none text-muted-foreground max-sm:hidden" aria-label={t("drag", { name })}
            {...attributes} {...listeners}>
            <GripVertical className="size-4" aria-hidden />
          </Button>
        )}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">{children}</div>
        {!disabled && (
          <span className="flex shrink-0 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-focus-within/row:opacity-100 [@media(hover:hover)]:group-hover/row:opacity-100">
            <Button type="button" variant="ghost" size="icon-sm" disabled={first} aria-label={t("up", { name })} onClick={onUp}><ArrowUp className="size-4" aria-hidden /></Button>
            <Button type="button" variant="ghost" size="icon-sm" disabled={last} aria-label={t("down", { name })} onClick={onDown}><ArrowDown className="size-4" aria-hidden /></Button>
          </span>
        )}
      </div>
      {after}
    </li>
  );
}
