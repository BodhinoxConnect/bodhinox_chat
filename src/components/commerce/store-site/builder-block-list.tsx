"use client";

/**
 * The outline of the builder: its rows, and the blocks of a section or module as a list to pick from, drag and add to. The settings of the
 * picked one are in the inspector. In a blank section each block is of a kind the owner picks, and the list is split by column, so a
 * block can be dragged to another one.
 */
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useTranslations } from "next-intl";
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { CirclePlus, GripVertical, RectangleHorizontal, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { plainOfRich } from "@/lib/commerce/shop-rich-text";
import { newSection, SECTION_SPECS, type BlockKind, type FieldValues, type SectionSpec, type ShopSection } from "@/lib/commerce/shop-sections";
import { STEADY_MS, columnOf, columnsOf, defaultOf, isExtra } from "./builder-blocks";
import { useBuilder } from "./builder-context";
import { BLOCK_ICON } from "./builder-icons";
import { pageOfSection } from "./builder-pages";

const TELLING = ["heading", "title", "text", "quote", "question", "label", "value", "name", "caption", "buttonLabel", "points"];
/** The words that tell one section or block from another: its heading, text or name. */
export function partText(...values: FieldValues[]): string | null {
  for (const v of values) for (const key of TELLING) if (typeof v[key] === "string" && v[key]) return plainOfRich(v[key] as string);
  return null;
}

type CountedT = (key: string, values: Record<string, string | number>) => string;

/** Something that holds blocks: a section or a module. */
export interface Blocks {
  spec: NonNullable<SectionSpec["items"]>;
  items: FieldValues[];
  id: string;
  /** What a block without words is called. */
  name: (n: number) => string;
  /** What "Add block" is called here, when not that. */
  add?: string;
  empty: () => FieldValues;
  /** The block whose settings are open. */
  active: number | null;
  onPick: (i: number | null) => void;
  onChange: (items: FieldValues[], key?: string) => void;
  /** The blank section these blocks are in. */
  section?: ShopSection;
  /** A column picked on the canvas to add to. */
  addTo?: number;
}

/** The blocks of a section; null when it has none to add. */
export function useSectionBlocks(section: ShopSection): Blocks | null {
  const t = useTranslations("Commerce.storeEditor") as unknown as CountedT;
  const { doc, selection, select, setSection, setPage } = useBuilder();
  const spec = SECTION_SPECS[section.type].items;
  if (!spec) return null;
  const here = selection?.kind === "section" && selection.id === section.id ? selection : null;
  return {
    spec, items: section.items, id: section.id, name: (n) => t(`items.${section.type}`, { n }),
    // A section that may have no blocks at all starts without one to take after.
    empty: () => newSection(section.type, "tmpx").items[0] ?? Object.fromEntries(spec.fields.filter((f) => !isExtra(f)).map((f) => [f.key, defaultOf(f)])),
    active: here?.item !== undefined && section.items[here.item] ? here.item : null, addTo: here?.col, section: section.type === "blocks" ? section : undefined,
    // Its page comes with it: a text page may be on the canvas while the outline lists Home.
    onPick: (i) => { select({ kind: "section", id: section.id, item: i ?? undefined }); setPage(pageOfSection(doc, section.id)); },
    onChange: (items, key) => setSection(section.id, { items }, key),
  };
}

/** What a block is called: its own words, else its kind or number. */
export function useBlockName() {
  const t = useTranslations("Commerce.storeEditor");
  return ({ spec, items, name }: Blocks, i: number) => partText(items[i]) ?? (spec.kinds ? t(`choices.kind.${items[i].kind as BlockKind}`) : name(i + 1));
}

/** The owner's own name for a section, being typed. Enter or leaving the field keeps it, Escape does not, and an empty one goes back to the type's name. */
export function NameInput({ section, onDone, ref }: { section: ShopSection; onDone: () => void; ref?: Ref<HTMLInputElement> }) {
  const t = useTranslations("Commerce.storeEditor");
  const { setSection } = useBuilder();
  const typeName = t(`sections.${section.type}`);
  const ended = useRef(false);
  const end = (typed: string | null) => {
    // Enter takes the field away, which also leaves it.
    if (ended.current) return;
    ended.current = true;
    const name = typed === null ? section.name : typed.replace(/\s+/g, " ").trim() || undefined;
    if (name !== section.name) setSection(section.id, { name });
    onDone();
  };
  return (
    <Input ref={ref} autoFocus aria-label={t("sectionName")} placeholder={typeName} maxLength={40} defaultValue={section.name ?? ""} className="h-8 min-w-0 flex-1 pointer-coarse:h-11"
      onFocus={(e) => e.target.select()} onBlur={(e) => end(e.target.value)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") { e.preventDefault(); end(e.currentTarget.value); }
        else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); end(null); }
      }} />
  );
}

/** One line of an outline: an icon, a name and what it holds, then `children`. A tool that should show only when the line is pointed at takes ROW_TOOL. `naming`: the field its name is being typed in. */
export function Row({ icon: Icon, picture, label, detail, active, muted, lead, naming, onClick, onDoubleClick, children }: {
  icon: LucideIcon; picture?: string | null; label: string; detail?: string | null; active?: boolean; muted?: boolean; lead?: ReactNode; naming?: ReactNode; onClick: () => void; onDoubleClick?: () => void;
  children?: ReactNode;
}) {
  const row = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const typing = !!naming;
  const typed = useRef(false);
  // The line takes back the focus that went with the field.
  useEffect(() => { if (!typing && typed.current && document.activeElement === document.body) button.current?.focus({ preventScroll: true }); typed.current = typing; }, [typing]);
  // Picked on the canvas: bring its line into view, with the blocks under it as far as they fit. Picked here, it first waits for a second click.
  useEffect(() => {
    if (!active) return;
    const show = () => { row.current?.closest("li")?.scrollIntoView({ block: "nearest" }); row.current?.scrollIntoView({ block: "nearest" }); };
    if (!row.current?.matches(":hover")) { show(); return; }
    const timer = window.setTimeout(show, STEADY_MS);
    return () => window.clearTimeout(timer);
  }, [active]);
  return (
    <div ref={row} className={cn("group/row flex min-h-9 items-center rounded-lg pr-1 transition-colors", active ? "bg-primary-soft text-primary" : "hover:bg-muted")}>
      {lead}
      {naming ?? <button ref={button} type="button" aria-current={active || undefined} onClick={onClick} onDoubleClick={onDoubleClick}
        className="flex min-h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11">
        {picture
          // eslint-disable-next-line @next/next/no-img-element -- the shop's own picture
          ? <img src={picture} alt="" className="size-5 shrink-0 rounded object-cover" />
          : <Icon className={cn("size-4 shrink-0", active ? "text-primary" : "text-muted-foreground")} aria-hidden />}
        <span className={cn("min-w-0 flex-1 truncate", muted && "opacity-55")}>
          <span className="font-medium">{label}</span>
          {detail && <span className={cn("ml-1.5", active ? "opacity-80" : "text-muted-foreground")}>{detail}</span>}
        </span>
      </button>}
      {children}
    </div>
  );
}

/**
 * A tool of a line: seen when the line is pointed at or used with the keyboard, always on a touch screen. Until then it takes no room but
 * stays there for screen readers and the Tab key, and can take the focus back after a move.
 */
export const ROW_TOOL = "w-0 overflow-hidden opacity-0 group-focus-within/row:w-7 group-focus-within/row:opacity-100 group-hover/row:w-7 group-hover/row:opacity-100 pointer-coarse:w-11 pointer-coarse:opacity-100";

/** A line of an outline that can be dragged to another place. `children` gets its handle, to put among the line's tools. */
export function Draggable({ id, name, children }: { id: string; name: string; children: (handle: ReactNode) => ReactNode }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const { setNodeRef, setActivatorNodeRef, listeners, attributes, transform, transition, isDragging } = useSortable({ id, disabled: !canEdit });
  return (
    <li ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className={cn("relative", isDragging && "z-10 rounded-lg bg-card shadow-lg")}>
      {children(canEdit && (
        <button ref={setActivatorNodeRef} type="button" {...attributes} {...listeners} aria-label={t("dragSection", { name })}
          className={cn("inline-grid h-7 w-7 shrink-0 cursor-grab touch-none place-items-center rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing pointer-coarse:h-11 pointer-coarse:w-11", !isDragging && ROW_TOOL)}>
          <GripVertical className="size-4" aria-hidden />
        </button>
      ))}
    </li>
  );
}

/** "Add section", "Add block": a line of the outline, not a button in a box. */
export function AddRow({ icon: Icon = CirclePlus, onClick, children }: { icon?: LucideIcon; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick}
      className="flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] font-medium text-primary outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11">
      <Icon className="size-4 shrink-0" aria-hidden />{children}
    </button>
  );
}

/** The kinds of block as the picker groups them. Every kind is in exactly one. */
const KIND_GROUPS = {
  words: ["heading", "text", "list", "quote", "fold", "label"],
  media: ["image", "video", "icon"],
  products: ["product", "products"],
  buttons: ["button", "chat"],
  extra: ["line", "countdown", "social"],
} as const satisfies Record<string, readonly BlockKind[]>;

/** The buttons of every kind of block. */
function KindPicker({ onPick }: { onPick: (kind: BlockKind) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.scrollIntoView({ block: "nearest" }); }, []);
  return (
    <div ref={box} role="group" aria-label={t("addBlock")} className="space-y-2.5 py-1">
      {(Object.keys(KIND_GROUPS) as (keyof typeof KIND_GROUPS)[]).map((group) => (
        <div key={group} role="group" aria-label={t(`kindGroups.${group}`)}>
          <p aria-hidden className="pb-1 text-xs text-muted-foreground">{t(`kindGroups.${group}`)}</p>
          <div className="grid grid-cols-3 gap-1.5">
            {(KIND_GROUPS[group] as readonly BlockKind[]).map((kind) => {
              const Icon = BLOCK_ICON[kind];
              return (
                <button key={kind} type="button" onClick={() => onPick(kind)}
                  className="flex min-h-16 min-w-0 flex-col items-center justify-center gap-1.5 rounded-xl border border-border px-1 py-2 text-center text-xs font-medium leading-tight outline-none transition-colors hover:border-primary focus-visible:ring-2 focus-visible:ring-ring">
                  <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden /><span className="max-w-full break-words">{t(`choices.kind.${kind}`)}</span>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

export function BlockOutline({ blocks }: { blocks: Blocks }) {
  const { spec, items, id, add: addName, empty, active, onPick, onChange, section, addTo } = blocks;
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit, image } = useBuilder();
  const nameOf = useBlockName();
  const [adding, setAdding] = useState<number | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const columns = section ? columnsOf(section) : 1;
  const inColumn = (c: number) => items.flatMap((item, i) => (columnOf(item, columns) === c ? [i] : []));
  // The list as it is dragged: a column's title, then its blocks.
  const order = Array.from({ length: columns }, (_, c) => [...(columns > 1 ? [`c${c + 1}`] : []), ...inColumn(c + 1).map((i) => `b${i}`)]).flat();
  const full = items.length >= spec.max;
  const addingTo = adding ?? (addTo && !inColumn(addTo).length ? addTo : null);

  const end = ({ active: dragged, over }: DragEndEvent) => {
    if (!over || dragged.id === over.id) return;
    let col = 1;
    const moved: { from: number; item: FieldValues }[] = [];
    for (const key of arrayMove(order, order.indexOf(String(dragged.id)), order.indexOf(String(over.id)))) {
      const n = Number(key.slice(1));
      if (key.startsWith("c")) { col = n; continue; }
      moved.push({ from: n, item: columns > 1 ? { ...items[n], col } : items[n] });
    }
    onChange(moved.map((m) => m.item));
    // The open block stays open where it is now.
    if (active !== null) onPick(moved.findIndex((m) => m.from === active));
  };
  const add = (item: FieldValues) => { onChange([...items, item]); onPick(items.length); setAdding(null); };
  const column = (c: number) => (
    <>
      <ul className="space-y-0.5 empty:hidden">
        {inColumn(c).map((i) => (
          <Draggable key={i} id={`b${i}`} name={nameOf(blocks, i)}>
            {(handle) => (
              <Row icon={spec.kinds ? BLOCK_ICON[items[i].kind as BlockKind] : RectangleHorizontal} picture={items[i].image ? image(items[i].image as string) : null} label={nameOf(blocks, i)} active={active === i} onClick={() => onPick(i)}>{handle}</Row>
            )}
          </Draggable>
        ))}
      </ul>
      {canEdit && !full && (spec.kinds && addingTo === c
        ? <KindPicker onPick={(kind) => add({ kind, ...(c > 1 && { col: c }) })} />
        : <AddRow onClick={() => (spec.kinds ? setAdding(c) : add(empty()))}>{addName ?? t("addBlock")}</AddRow>)}
    </>
  );
  return (
    <DndContext id={`blocks-${id}`} sensors={sensors} collisionDetection={closestCenter} onDragEnd={end}>
      <SortableContext items={order} strategy={verticalListSortingStrategy}>
        {columns === 1 ? column(1) : Array.from({ length: columns }, (_, c) => (
          <div key={c}><ColumnTitle id={`c${c + 1}`}>{t("columnN", { n: c + 1 })}</ColumnTitle>{column(c + 1)}</div>
        ))}
      </SortableContext>
      {full && <p className="px-2 py-1 text-xs text-muted-foreground">{t("blocksFull", { max: spec.max })}</p>}
    </DndContext>
  );
}

/** A column's name is a place to drop on, but is not dragged itself. */
function ColumnTitle({ id, children }: { id: string; children: ReactNode }) {
  const { setNodeRef, transform, transition } = useSortable({ id, disabled: { draggable: true } });
  return <h4 ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className="px-2 pb-0.5 pt-2 text-xs font-medium text-muted-foreground">{children}</h4>;
}
