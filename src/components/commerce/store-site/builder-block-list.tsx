"use client";

/**
 * The outline of the builder: its rows, and the blocks of a section or module as a list to pick from, drag and add to. The settings of the
 * picked one are in the inspector. In a blank section each block is of a kind the owner picks, and the list is split by column, so a
 * block can be dragged to another one. A group opens to show its blocks under it; they are lines of the same list, so a block can be dragged
 * into a group and out of it, also with the keyboard.
 */
import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { useTranslations } from "next-intl";
import { closestCenter, DndContext, KeyboardSensor, MeasuringStrategy, PointerSensor, useSensor, useSensors, type Announcements, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronRight, CirclePlus, GripVertical, RectangleHorizontal, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { childrenOf, groupsOver, isHidden, newSection, SECTION_SPECS, type BlockKind, type FieldValue, type FieldValues, type ShopSection } from "@/lib/commerce/shop-sections";
import { BlockMenu, focusLine, heldBy, putBlocks, useBlockMenu, useBlockName, wordsIn, type Blocks } from "./builder-block-menu";
import { columnsOf, defaultOf, isExtra, STEADY_MS } from "./builder-blocks";
import { useBuilder } from "./builder-context";
import { canHoldGroup, columnBlocks, dropPlace, hasRoom, insertBlocks, lineKey, linesOf, moveItem, type Line, type Place } from "./builder-groups";
import { BLOCK_ICON } from "./builder-icons";
import { pageOfSection } from "./builder-pages";

type CountedT = (key: string, values: Record<string, string | number>) => string;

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

/** A name of the owner's, being typed. Enter or leaving the field keeps it, Escape does not, and an empty one (undefined) goes back to the usual name. */
export function NameInput({ label, usual, name, onName, onDone, ref, max = 40 }: { max?: number; label: string; /** What it is called without a name. */ usual: string; name: string | undefined; onName: (name: string | undefined) => void; onDone: () => void; ref?: Ref<HTMLInputElement> }) {
  const ended = useRef(false);
  const end = (typed: string | null) => {
    // Enter takes the field away, which also leaves it.
    if (ended.current) return;
    ended.current = true;
    const next = typed === null ? name : typed.replace(/\s+/g, " ").trim() || undefined;
    if (next !== name) onName(next);
    onDone();
  };
  return (
    <Input ref={ref} autoFocus aria-label={label} placeholder={usual} maxLength={max} defaultValue={name ?? ""} className="h-8 min-w-0 flex-1 pointer-coarse:h-11"
      onFocus={(e) => e.target.select()} onBlur={(e) => end(e.target.value)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") { e.preventDefault(); end(e.currentTarget.value); }
        else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); end(null); }
      }} />
  );
}

export function SectionNameInput({ section, onDone, ref }: { section: ShopSection; onDone: () => void; ref?: Ref<HTMLInputElement> }) {
  const t = useTranslations("Commerce.storeEditor");
  const { setSection } = useBuilder();
  return <NameInput ref={ref} label={t("sectionName")} usual={t(`sections.${section.type}`)} name={section.name} onName={(name) => setSection(section.id, { name })} onDone={onDone} />;
}

export function BlockNameInput({ blocks, index, onDone, ref }: { blocks: Blocks; index: number; onDone: () => void; ref?: Ref<HTMLInputElement> }) {
  const t = useTranslations("Commerce.storeEditor");
  const { items, onChange } = blocks;
  const usual = useBlockName()({ ...blocks, items: items.map((item, i) => (i === index ? { ...item, ownName: null } : item)) }, index);
  return (
    <NameInput ref={ref} label={t("blockMenu.name")} usual={usual} name={(items[index].ownName as string | null | undefined) ?? undefined} onDone={onDone}
      onName={(ownName) => onChange(items.map((item, i) => {
        if (i !== index) return item;
        const next: FieldValues = { ...item };
        if (ownName) next.ownName = ownName; else delete next.ownName;
        return next;
      }))} />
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
      {naming ?? <button ref={button} type="button" data-name aria-current={active || undefined} onClick={onClick} onDoubleClick={onDoubleClick}
        className="flex min-h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11">
        {picture
          // eslint-disable-next-line @next/next/no-img-element -- the shop's own picture
          ? <img src={picture} alt="" className="size-5 shrink-0 rounded object-cover" />
          : <Icon className={cn("size-4 shrink-0", active ? "text-primary" : "text-muted-foreground")} aria-hidden />}
        <span className={cn("min-w-0 flex-1 truncate", muted && "opacity-55")}>
          <span className="font-medium">{label}</span>
          {detail && <span className={cn("ml-1.5 max-[359px]:ml-0 max-[359px]:block max-[359px]:truncate max-[359px]:text-xs", active ? "opacity-80" : "text-muted-foreground")}>{detail}</span>}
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

/** How far the blocks of a group stand in, for each group around them. */
const STEP = 14;

/** A line of an outline that can be dragged to another place. `children` gets its handle, to put among the line's tools. `level`: how many groups it is in. */
export function Draggable({ id, name, level = 0, line = id, onContextMenu, children }: { id: string; name: string; level?: number; /** What focusLine() finds it by. */ line?: string; onContextMenu?: (e: React.MouseEvent) => void; children: (handle: ReactNode) => ReactNode }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const { setNodeRef, setActivatorNodeRef, listeners, attributes, transform, transition, isDragging } = useSortable({ id, disabled: !canEdit });
  return (
    <li ref={setNodeRef} data-line={line} aria-level={level ? level + 1 : undefined} onContextMenu={onContextMenu} style={{ transform: CSS.Translate.toString(transform), transition, marginLeft: level * STEP || undefined }}
      className={cn("relative", isDragging && "z-10 rounded-lg bg-card shadow-lg")}>
      {children(canEdit && (
        <button ref={setActivatorNodeRef} type="button" data-handle {...attributes} {...listeners} aria-label={t("dragSection", { name })}
          className={cn("inline-grid h-7 w-7 shrink-0 cursor-grab touch-none place-items-center rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing pointer-coarse:h-11 pointer-coarse:w-11", !isDragging && ROW_TOOL)}>
          <GripVertical className="size-4" aria-hidden />
        </button>
      ))}
    </li>
  );
}

/** What a screen reader says while something in a list is moved: its name and that of its neighbor, not their ids. `order` is the list as it stands. For DndContext. */
export function useDragWords(order: readonly string[], nameOf: (id: string) => string) {
  const t = useTranslations("Commerce.storeEditor");
  const told = (id: string, over: string | undefined) => {
    const name = nameOf(id), way = over === undefined ? 0 : order.indexOf(over) - order.indexOf(id);
    return way && over !== undefined ? t(way > 0 ? "blockDrag.after" : "blockDrag.before", { name, other: nameOf(over) }) : t("blockDrag.stays", { name });
  };
  const announcements: Announcements = {
    onDragStart: ({ active }) => t("sectionDrag.start", { name: nameOf(String(active.id)) }),
    onDragOver: ({ active, over }) => told(String(active.id), over ? String(over.id) : undefined),
    onDragEnd: ({ active, over }) => `${t("sectionDrag.put", { name: nameOf(String(active.id)) })} ${told(String(active.id), over ? String(over.id) : undefined)}`,
    onDragCancel: ({ active }) => t("blockDrag.stays", { name: nameOf(String(active.id)) }),
  };
  return { announcements, screenReaderInstructions: { draggable: t("sectionDrag.help") } };
}

/** "Add section", "Add block": a line of the outline, not a button in a box. */
export function AddRow({ icon: Icon = CirclePlus, label, onClick, children }: { icon?: LucideIcon; /** For screen readers, where the words alone do not say what it adds to. */ label?: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} onClick={onClick}
      className="flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2 text-left text-[13px] font-medium text-primary outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-11">
      <Icon className="size-4 shrink-0" aria-hidden />{children}
    </button>
  );
}

/** The kinds of block as the picker groups them. Every kind is in exactly one. */
const KIND_GROUPS = {
  words: ["heading", "text", "list", "quote", "fold", "tabs", "label"],
  media: ["image", "video", "icon"],
  products: ["product", "products", "reviews"],
  buttons: ["button", "popup", "chat"],
  shop: ["search", "details", "hours", "pay", "copyright"],
  extra: ["group", "line", "countdown", "social", "form"],
} as const satisfies Record<string, readonly BlockKind[]>;

/** The buttons of every kind of block. `groups`: a group can stand there too. */
function KindPicker({ groups, onPick }: { groups: boolean; onPick: (kind: BlockKind) => void }) {
  const t = useTranslations("Commerce.storeEditor");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.scrollIntoView({ block: "nearest" }); }, []);
  return (
    <div ref={box} role="group" aria-label={t("addBlock")} className="space-y-2.5 py-1">
      {(Object.keys(KIND_GROUPS) as (keyof typeof KIND_GROUPS)[]).map((group) => (
        <div key={group} role="group" aria-label={t(`kindGroups.${group}`)}>
          <p aria-hidden className="pb-1 text-xs text-muted-foreground">{t(`kindGroups.${group}`)}</p>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(4.75rem,1fr))] gap-1.5">
            {(KIND_GROUPS[group] as readonly BlockKind[]).filter((kind) => groups || kind !== "group").map((kind) => {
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

/** Adds a block of a kind, or the next one of a section that has only one kind, at a place. */
const addBlock = (blocks: Blocks, kind: BlockKind | null, to: Place) =>
  putBlocks(blocks, insertBlocks(heldBy(blocks), [kind ? { kind, ...(kind === "group" && { groupId: "g0" }) } : blocks.empty()], to));

/** "Add block" in the settings of a group, for where the outline is not beside them. An empty group shows the kinds at once. */
export function AddToGroup({ blocks, index }: { blocks: Blocks; index: number }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const [adding, setAdding] = useState(false);
  const { items, spec } = blocks, group = items[index].groupId as string;
  if (!canEdit) return null;
  if (!hasRoom(heldBy(blocks))) return <p className="text-xs text-muted-foreground">{t("blocksFull", { max: spec.max })}</p>;
  return adding || !childrenOf(items, group).length
    ? <KindPicker groups={canHoldGroup(items, group)} onPick={(kind) => addBlock(blocks, kind, { group })} />
    : <div className="-mx-2"><AddRow onClick={() => setAdding(true)}>{t("addBlock")}</AddRow></div>;
}

export function BlockOutline({ blocks }: { blocks: Blocks }) {
  const { spec, items, id, add: addName, active, onPick, section, addTo } = blocks;
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit } = useBuilder();
  const nameOf = useBlockName();
  /** The line that shows the kinds of block to add: "e2" for column 2, else the id of a group. */
  const [adding, setAdding] = useState<string | null>(null);
  /** The groups closed by hand, by their ids; the one the open block is in is open. */
  const [folded, setFolded] = useState<readonly string[]>([]);
  /** The block being dragged, and the line it is over. */
  const [drag, setDrag] = useState<{ from: number; over: string | null } | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const held = heldBy(blocks);
  // The id of a group that is gone can be given to a new one, which starts open and without the kinds to add.
  const gone = (id: string) => !items.some((item) => item.groupId === id);
  if (folded.some(gone)) setFolded(folded.filter((id) => !gone(id)));
  if (adding?.startsWith("g") && gone(adding)) setAdding(null);
  const columns = section ? columnsOf(section) : 1;
  const over = active === null ? [] : groupsOver(items, active);
  const childless = (i: number) => !childrenOf(items, items[i].groupId as string).length;
  // A dragged group is one line: what is in it goes along. A picked one without blocks shows what can be put in it.
  const open = (i: number) => i !== drag?.from && (over.includes(i) || (i === active && childless(i)) || !folded.includes(items[i].groupId as string));
  const lines = Array.from({ length: columns }, (_, c) => linesOf(held, c + 1, open));
  const order = lines.flatMap((list, c) => [...(columns > 1 ? [`c${c + 1}`] : []), ...list.map(lineKey), `e${c + 1}`]);
  const full = !hasRoom(held);
  // An empty column or group that was picked on the canvas is there to be filled.
  const picked = active !== null ? items[active] : null;
  const empty = active !== null && picked?.kind === "group" && childless(active) ? picked.groupId : addTo && !columnBlocks(held, addTo).length ? `e${addTo}` : null;

  const landing = (from: number, key: string) => dropPlace(held, order, from, key, open);
  const end = ({ active: dragged, over: at }: DragEndEvent) => {
    setDrag(null);
    if (!at || dragged.id === at.id) return;
    const from = Number(String(dragged.id).slice(1)), to = landing(from, String(at.id));
    if (!to) return;
    const next = moveItem(held, from, to);
    if (next.items === items || !blocks.onChange(next.items)) return;
    // The open block stays open where it is now.
    if (active !== null) onPick(active === from ? next.at : next.items.indexOf(items[active]));
    focusLine(id, next.at, true);
  };
  // The group a dragged block would go into.
  const to = drag?.over && drag.over !== `b${drag.from}` ? landing(drag.from, drag.over) : null;
  const into = !to ? null : "group" in to ? to.group : "item" in to ? items[to.item].inGroup : null;

  /** Where a dragged block would go, for screen readers. */
  const told = (from: number, key: string | undefined): string => {
    const name = nameOf(blocks, from), place = key === undefined || key === `b${from}` ? null : landing(from, key);
    if (!place || moveItem(held, from, place).items === items) return t("blockDrag.stays", { name });
    const groupName = (id: FieldValue) => nameOf(blocks, items.findIndex((item) => item.groupId === id));
    const was = items[from].inGroup ?? null, goes = "group" in place ? place.group : "item" in place ? items[place.item].inGroup ?? null : null;
    const where = "item" in place ? t(place.after ? "blockDrag.after" : "blockDrag.before", { name, other: nameOf(blocks, place.item) })
      : t("blockDrag.end", { name, place: "group" in place ? groupName(place.group) : columns > 1 ? t("columnN", { n: place.col }) : t("blockDrag.list") });
    return [where, ...(was !== goes ? [...(was ? [t("blockDrag.leaves", { group: groupName(was) })] : []), ...(goes ? [t("blockDrag.enters", { group: groupName(goes) })] : [])] : [])].join(" ");
  };
  const indexOf = (dragged: { id: string | number }) => Number(String(dragged.id).slice(1));
  const announcements: Announcements = {
    onDragStart: ({ active: dragged }) => t("blockDrag.start", { name: nameOf(blocks, indexOf(dragged)) }),
    onDragOver: ({ active: dragged, over: at }) => told(indexOf(dragged), at ? String(at.id) : undefined),
    onDragEnd: ({ active: dragged, over: at }) => `${t("blockDrag.put", { name: nameOf(blocks, indexOf(dragged)) })} ${told(indexOf(dragged), at ? String(at.id) : undefined)}`,
    onDragCancel: ({ active: dragged }) => t("blockDrag.stays", { name: nameOf(blocks, indexOf(dragged)) }),
  };

  const fold = (i: number) => {
    const key = items[i].groupId as string, shut = !open(i);
    // The open block would be out of sight: its group is picked in its place.
    if (over.includes(i)) onPick(i);
    setFolded(shut ? folded.filter((g) => g !== key) : [...folded, key]);
  };
  const addAt = (key: string, place: Place, group: string | null, name?: string) => (spec.kinds && (adding === key || empty === key)
    ? <KindPicker groups={canHoldGroup(items, group)} onPick={(kind) => { if (addBlock(blocks, kind, place)) setAdding(null); }} />
    : <AddRow label={name && t("blockMenu.addInside", { name })} onClick={() => (spec.kinds ? setAdding(key) : addBlock(blocks, null, place))}>{addName ?? t("addBlock")}</AddRow>);
  const line = (l: Line) => {
    const { groupId } = items[l.index];
    if (!l.end) return <BlockLine key={lineKey(l)} blocks={blocks} line={l} open={open(l.index)} onFold={fold} target={!!into && groupId === into} />;
    return <EndLine key={lineKey(l)} id={lineKey(l)} level={l.level}>{canEdit && !full && addAt(groupId as string, { group: groupId as string }, groupId as string, nameOf(blocks, l.index))}</EndLine>;
  };
  const column = (c: number) => (
    <ul className="space-y-0.5">
      {lines[c - 1].map(line)}
      <EndLine id={`e${c}`}>{canEdit && !full && addAt(`e${c}`, { col: c }, null)}</EndLine>
    </ul>
  );
  return (
    <DndContext id={`blocks-${id}`} sensors={sensors} collisionDetection={closestCenter} measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      // The focus goes with the block (focusLine), not back to the place it was dragged from.
      accessibility={{ announcements, screenReaderInstructions: { draggable: t("blockDrag.help") }, restoreFocus: false }}
      onDragStart={({ active: dragged }) => setDrag({ from: Number(String(dragged.id).slice(1)), over: null })} onDragOver={({ over: at }) => setDrag((now) => now && { ...now, over: at ? String(at.id) : null })}
      onDragCancel={() => setDrag(null)} onDragEnd={end}>
      <SortableContext items={order} strategy={verticalListSortingStrategy}>
        {columns === 1 ? column(1) : lines.map((_, c) => (
          <div key={c}><ColumnTitle id={`c${c + 1}`}>{t("columnN", { n: c + 1 })}</ColumnTitle>{column(c + 1)}</div>
        ))}
      </SortableContext>
      {full && <p className="px-2 py-1 text-xs text-muted-foreground">{t("blocksFull", { max: spec.max })}</p>}
    </DndContext>
  );
}

/** One block of the outline. `target`: the dragged block would go into this group. */
function BlockLine({ blocks, line: { index: i, level }, open, onFold, target }: { blocks: Blocks; line: Line; open: boolean; onFold: (i: number) => void; target: boolean }) {
  const t = useTranslations("Commerce.storeEditor");
  const { canEdit, image } = useBuilder();
  const { spec, items, active, onPick } = blocks, item = items[i];
  const name = useBlockName()(blocks, i);
  const { menu, setMenu, onContextMenu } = useBlockMenu();
  const [naming, setNaming] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const rename = canEdit && spec.kinds ? () => setNaming(true) : undefined;
  return (
    <Draggable id={`b${i}`} line={`${blocks.id}:${i}`} name={name} level={level} onContextMenu={canEdit ? onContextMenu : undefined}>
      {(handle) => (
        <div className={cn("rounded-lg", target && "bg-primary-soft")}>
          <Row icon={spec.kinds ? BLOCK_ICON[item.kind as BlockKind] : RectangleHorizontal} picture={item.image ? image(item.image as string) : null} label={name}
            detail={item.hide === "yes" ? t("choices.hide.yes") : item.kind === "group" ? wordsIn(items, i) : null} active={active === i} muted={isHidden(items, i)} onClick={() => onPick(i)} onDoubleClick={rename}
            naming={naming ? <BlockNameInput ref={field} blocks={blocks} index={i} onDone={() => setNaming(false)} /> : undefined}
            lead={item.kind === "group" && (
              <button type="button" aria-expanded={open} aria-label={`${name}: ${t("blocks")}`} onClick={() => onFold(i)}
                className="grid h-9 w-6 shrink-0 place-items-center rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:size-11">
                <ChevronRight className={cn("size-4 transition-transform", open && "rotate-90")} aria-hidden />
              </button>
            )}>
            {canEdit && <BlockMenu blocks={blocks} index={i} name={name} menu={menu} onMenu={setMenu} onRename={() => setNaming(true)} field={field} className={ROW_TOOL} />}
            {handle}
          </Row>
        </div>
      )}
    </Draggable>
  );
}

/** The end of a column or a group, with its "Add block": a place to drop on, but not dragged itself. */
function EndLine({ id, level = 0, children }: { id: string; level?: number; children: ReactNode }) {
  const { setNodeRef, transform, transition } = useSortable({ id, disabled: { draggable: true } });
  return <li ref={setNodeRef} aria-level={level ? level + 1 : undefined} style={{ transform: CSS.Translate.toString(transform), transition, marginLeft: level * STEP || undefined }}>{children}</li>;
}

/** A column's name is a place to drop on, but is not dragged itself. */
function ColumnTitle({ id, children }: { id: string; children: ReactNode }) {
  const { setNodeRef, transform, transition } = useSortable({ id, disabled: { draggable: true } });
  return <h4 ref={setNodeRef} style={{ transform: CSS.Translate.toString(transform), transition }} className="px-2 pb-0.5 pt-2 text-xs font-medium text-muted-foreground">{children}</h4>;
}
