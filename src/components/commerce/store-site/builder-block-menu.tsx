"use client";

/** What a block of a section or module is called, and the menu with everything that can be done to it: behind "..." in the outline (or a right click on its line) and in its settings. */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { ClipboardCopy, ClipboardPaste, Copy, Ellipsis, Eye, EyeOff, FolderInput, Group, PencilLine, SquareArrowRight, Trash2, Ungroup } from "lucide-react";
import { cn } from "@/lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { plainOfRich } from "@/lib/commerce/shop-rich-text";
import { blocksUnder, type BlockKind, type FieldValues, type SectionSpec, type ShopSection } from "@/lib/commerce/shop-sections";
import { useBuilder, useSectionName } from "./builder-context";
import { duplicateItem, familyOf, groupsFor, hasRoom, moveItem, moveOut, pasteAfter, removeItem, wrapItem, type Held } from "./builder-groups";
import { pageOfSection, sectionsOf } from "./builder-pages";

const TELLING = ["heading", "title", "text", "quote", "question", "label", "value", "name", "caption", "buttonLabel", "points", "tab1"];
/** The words that tell one section or block from another: its heading, text or name. */
export function partText(...values: FieldValues[]): string | null {
  for (const v of values) for (const key of TELLING) if (typeof v[key] === "string" && v[key]) return plainOfRich(v[key] as string);
  return null;
}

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
  /** False when the change was not made. */
  onChange: (items: FieldValues[], key?: string) => boolean;
  /** The blank section these blocks are in. */
  section?: ShopSection;
  /** A column picked on the canvas to add to. */
  addTo?: number;
}
/** The blocks for the operations of builder-groups.ts. */
export const heldBy = ({ section, spec, items }: Blocks): Held => section ?? { items, min: spec.min, max: spec.max };

/** Takes a change of the list, and the selection goes with the block. False, with everything as it was, when the change was not made. */
export const putBlocks = ({ items, onChange, onPick }: Blocks, next: { items: FieldValues[]; at: number | null } | null): boolean => {
  if (!next || (next.items !== items && !onChange(next.items))) return false;
  onPick(next.at);
  return true;
};

/**
 * Puts the focus on the line of a block once the outline is drawn again: its lines go by their place, so the one that had the focus is another
 * block's now. Without the block (null), the line of its section; without an outline, the title of the settings. `handle`: what it is dragged by.
 */
export function focusLine(id: string, index: number | null, handle = false): void {
  requestAnimationFrame(() => {
    const at = (line: string) => document.querySelector<HTMLElement>(`[data-line="${line}"]`)?.querySelector<HTMLElement>(handle ? "[data-handle]" : "[data-name]");
    ((index !== null && at(`${id}:${index}`)) || at(id) || document.querySelector<HTMLElement>("[data-panel-title]"))?.focus();
  });
}

/** What a block is called: the owner's name for it, else its own words, else its kind or number. */
export function useBlockName() {
  const t = useTranslations("Commerce.storeEditor");
  return ({ spec, items, name }: Blocks, i: number) => (items[i].ownName as string | null | undefined) ?? partText(items[i]) ?? (spec.kinds ? t(`choices.kind.${items[i].kind as BlockKind}`) : name(i + 1));
}
/** The words in a group without a name, which tell it from the others. */
export const wordsIn = (items: FieldValues[], i: number): string | null => (items[i].ownName ? null : partText(...blocksUnder(items, i).map((k) => items[k])));

/** The lines of the menu. `children`: what only one place has, before "Remove". `onMoved`: the block went to this place of a section or module, or is gone (null). */
export function BlockMenuItems({ blocks, index, onRename, onMoved, children }: { blocks: Blocks; index: number; onRename: () => void; onMoved?: (id: string, at: number | null) => void; children?: ReactNode }) {
  const t = useTranslations("Commerce.storeEditor");
  const { doc, copiedPart, copyPart, moveToSection } = useBuilder();
  const nameOf = useBlockName(), sectionName = useSectionName();
  const { items, section, onChange } = blocks, held = heldBy(blocks), hidden = items[index].hide === "yes";
  const put = (next: Parameters<typeof putBlocks>[1]) => { if (putBlocks(blocks, next)) onMoved?.(blocks.id, next!.at); };
  const send = (to: string) => { const at = moveToSection(blocks.id, index, to); if (at !== null) onMoved?.(to, at); };
  const copy = duplicateItem(held, index), rest = removeItem(held, index);
  const duplicate = <DropdownMenuItem disabled={!copy} onClick={() => put(copy)}><Copy />{t("duplicate")}</DropdownMenuItem>;
  const remove = <><DropdownMenuSeparator /><DropdownMenuItem variant="destructive" disabled={!rest} onClick={() => put(rest)}><Trash2 />{t("removeItem")}</DropdownMenuItem></>;
  // Only the blocks of a blank section have a name, can be hidden and can be in a group.
  if (!section) return <>{duplicate}{children}{remove}</>;

  const toggle = () => onChange(items.map((item, i) => {
    if (i !== index) return item;
    const next = { ...item };
    if (hidden) delete next.hide; else next.hide = "yes";
    return next;
  }));
  const pasted = copiedPart && pasteAfter(held, copiedPart, index);
  const groups = groupsFor(items, index), out = moveOut(held, index), wrapped = wrapItem(held, index);
  const size = familyOf(items, index).length;
  const others = sectionsOf(doc, pageOfSection(doc, section.id)).filter((s) => s.type === "blocks" && s.id !== section.id);
  const choice = (label: string, words: string | null) => <span className="min-w-0 truncate">{label}{words && words !== label && <span className="ml-1.5 text-muted-foreground">{words}</span>}</span>;
  return (
    <>
      <DropdownMenuItem onClick={onRename}><PencilLine />{t("rename")}</DropdownMenuItem>
      <DropdownMenuItem onClick={toggle}>{hidden ? <Eye /> : <EyeOff />}{t(hidden ? "blockMenu.show" : "blockMenu.hide")}</DropdownMenuItem>
      {duplicate}
      <DropdownMenuItem onClick={() => copyPart(section.id, index)}><ClipboardCopy />{t("blockMenu.copy")}</DropdownMenuItem>
      {copiedPart && <DropdownMenuItem disabled={!pasted} onClick={() => put(pasted)}><ClipboardPaste />{t("blockMenu.pasteAfter")}</DropdownMenuItem>}
      <DropdownMenuSeparator />
      {groups.length > 0 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger><FolderInput />{t("blockMenu.into")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-w-64">
            {groups.map((i) => <DropdownMenuItem key={i} onClick={() => put(moveItem(held, index, { group: items[i].groupId as string }))}><Group />{choice(nameOf(blocks, i), wordsIn(items, i))}</DropdownMenuItem>)}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {out && <DropdownMenuItem onClick={() => put(out)}><Ungroup />{t("blockMenu.out")}</DropdownMenuItem>}
      <DropdownMenuItem disabled={!wrapped} onClick={() => put(wrapped)}><Group />{t("blockMenu.wrap")}</DropdownMenuItem>
      {others.length > 0 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger><SquareArrowRight />{t("blockMenu.toSection")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-w-64">
            {others.map((s) => <DropdownMenuItem key={s.id} disabled={!hasRoom(s, size)} onClick={() => send(s.id)}>{choice(sectionName(s), partText(...s.items))}</DropdownMenuItem>)}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {children && <DropdownMenuSeparator />}
      {children}
      {remove}
    </>
  );
}

/** Where the menu of a line opens: at the pointer after a right click, else (null) at its button. */
export interface MenuState { open: boolean; at: { x: number; y: number } | null }
export function useBlockMenu() {
  const [menu, setMenu] = useState<MenuState>({ open: false, at: null });
  const onContextMenu = (e: React.MouseEvent) => {
    // A field keeps the browser's own menu.
    if (e.target instanceof HTMLElement && e.target.closest("input, textarea")) return;
    e.preventDefault();
    setMenu({ open: true, at: e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : null });
  };
  return { menu, setMenu, onContextMenu };
}

/** The "..." of a line of the outline, with its menu. `field` is where its name is typed: "Rename" hands the focus to it. */
export function BlockMenu({ blocks, index, name, menu, onMenu, onRename, field, className }: {
  blocks: Blocks; index: number; name: string; menu: MenuState; onMenu: (menu: MenuState) => void; onRename: () => void; field: RefObject<HTMLInputElement | null>; className?: string;
}) {
  const t = useTranslations("Commerce.storeEditor");
  const { at } = menu;
  // After a change the focus follows the block, not this button, which is another block's by then.
  const moved = useRef(false);
  useEffect(() => { if (menu.open) moved.current = false; }, [menu.open]);
  return (
    <DropdownMenu open={menu.open} onOpenChange={(open) => onMenu({ open, at: open ? null : at })}>
      <DropdownMenuTrigger aria-label={`${t("more")}: ${name}`} title={t("more")}
        className={cn("inline-grid h-7 w-7 shrink-0 place-items-center rounded-lg text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:h-11 pointer-coarse:w-11 [&_svg]:size-4", !menu.open && className)}><Ellipsis aria-hidden /></DropdownMenuTrigger>
      <DropdownMenuContent align={at ? "start" : "end"} className="w-60" anchor={at ? { getBoundingClientRect: () => new DOMRect(at.x, at.y, 0, 0) } : undefined} finalFocus={() => (moved.current ? false : field.current ?? true)}>
        <BlockMenuItems blocks={blocks} index={index} onRename={onRename} onMoved={(id, to) => { moved.current = true; focusLine(id, to); }} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
