/**
 * Changing the blocks of a section: adding, moving, copying and removing them, in columns and in groups. Pure, over the flat list
 * shop-sections.ts describes ("Groups of blocks"). A block in a group finds it by its id, so moving a group is moving its own line. Every change
 * here leaves a list that can be saved, or is not made: null, or the list as it was.
 */
import { blocksUnder, childrenOf, GROUP_LEVELS, groupsOver, SECTION_SPECS, withNewIds, withoutBlock, type FieldValue, type FieldValues, type ShopSection } from "@/lib/commerce/shop-sections";
import { columnOf, columnsOf } from "./builder-blocks";

/** What holds blocks: a section, or the list of a module with its own limits. */
export interface Held { items: FieldValues[]; type?: ShopSection["type"]; settings?: FieldValues; min?: number; max?: number }
/** The list after a change, and where the block that was changed is now. */
export interface Change { items: FieldValues[]; at: number }
/** Where to put a block: before or after another (in what that one is in), at the end of a column, or at the end of a group. */
export type Place = { item: number; after: boolean } | { col: number } | { group: string };

const limitsOf = (held: Held): { min: number; max: number } => {
  const spec = held.type && SECTION_SPECS[held.type].items;
  return { min: held.min ?? spec?.min ?? 0, max: held.max ?? spec?.max ?? 0 };
};
export const hasRoom = (held: Held, more = 1): boolean => held.items.length + more <= limitsOf(held).max;

/** A block with everything in it; the block itself is the first one. */
export const familyOf = (items: readonly FieldValues[], index: number): FieldValues[] => [index, ...blocksUnder(items, index)].map((i) => items[i]);
/** How many groups deep some blocks are. */
const levelsOf = (blocks: readonly FieldValues[]): number => Math.max(0, ...blocks.map((block, i) => (block.kind === "group" ? 1 + groupsOver(blocks, i).length : 0)));

/** Whether a block, with what is in it, can stand in a group: not in itself, and not too deep. `null` is a column. */
function fitsIn(items: readonly FieldValues[], family: readonly FieldValues[], group: FieldValue): boolean {
  if (!group) return levelsOf(family) <= GROUP_LEVELS;
  const at = items.findIndex((item) => item.kind === "group" && item.groupId === group);
  return at >= 0 && !family.includes(items[at]) && 1 + groupsOver(items, at).length + levelsOf(family) <= GROUP_LEVELS;
}
/** Whether a group (null: a column) can hold another group. */
export const canHoldGroup = (items: readonly FieldValues[], group: string | null): boolean => fitsIn(items, [{ kind: "group" }], group);

/** The group a place is in, or its column. */
function spotOf(held: Held, to: Place): { into: FieldValue; col: number } {
  if ("group" in to) return { into: to.group, col: 1 };
  if ("col" in to) return { into: null, col: to.col };
  const beside = held.items[to.item];
  return { into: beside.inGroup ?? null, col: columnOf(beside, columnsOf(held)) };
}
/** A block as it is stored in a group, or else in a column. */
function settled(held: Held, block: FieldValues, { into, col }: { into: FieldValue; col: number }): FieldValues {
  const next = { ...block };
  delete next.inGroup;
  // The side it has in spite of its group means nothing outside one.
  if (!into) delete next.left;
  if (into) { delete next.col; next.inGroup = into; }
  else if (columnsOf(held) > 1) next.col = col;
  return next;
}

/** The blocks beside a block, with itself: those of its group, or of its column. */
function matesOf(held: Held, index: number): number[] {
  const { items } = held, columns = columnsOf(held), item = items[index];
  return item.inGroup ? childrenOf(items, item.inGroup as string) : columnBlocks(held, columnOf(item, columns));
}
/** The blocks right in a column. */
export function columnBlocks(held: Held, col: number): number[] {
  const columns = columnsOf(held);
  return childrenOf(held.items, null).filter((i) => columnOf(held.items[i], columns) === col);
}

/** The items with one moved, and where it is now. The same items when it cannot go there or is there already. */
export function moveItem(held: Held, from: number, to: Place): Change {
  const { items } = held, moved = items[from], stay = { items, at: from };
  if ("item" in to && to.item === from) return stay;
  const spot = spotOf(held, to);
  if (!fitsIn(items, familyOf(items, from), spot.into)) return stay;
  const rest = items.filter((_, i) => i !== from);
  const at = "item" in to ? rest.indexOf(items[to.item]) + (to.after ? 1 : 0) : rest.length;
  const next = [...rest.slice(0, at), settled(held, moved, spot), ...rest.slice(at)];
  if ((moved.inGroup ?? null) === spot.into && (spot.into || columnOf(moved, columnsOf(held)) === spot.col)) {
    const before = matesOf(held, from).map((i) => items[i]), after = matesOf({ ...held, items: next }, at).map((i) => (i === at ? moved : next[i]));
    if (before.every((block, i) => block === after[i])) return stay;
  }
  return { items: next, at };
}

/** Whether a block can go to a place; where it is now counts as one. */
export const canMove = (held: Held, from: number, to: Place): boolean => fitsIn(held.items, familyOf(held.items, from), spotOf(held, to).into);

/** One place up or down among the blocks beside it; null at the end. */
export function stepItem(held: Held, from: number, by: 1 | -1): Change | null {
  const mates = matesOf(held, from);
  const target = mates[mates.indexOf(from) + by];
  return target === undefined ? null : moveItem(held, from, { item: target, after: by === 1 });
}

/** The items with more blocks: the first one at a place, the others in it. Their groups get new ids. Null when there is no room or it would be too deep. */
export function insertBlocks(held: Held, blocks: readonly FieldValues[], to: Place): Change | null {
  const { items } = held, spot = spotOf(held, to);
  if (!blocks.length || !hasRoom(held, blocks.length) || !fitsIn(items, blocks, spot.into)) return null;
  const [first, ...inside] = withNewIds([{ ...blocks[0], inGroup: null }, ...blocks.slice(1)], items);
  const at = "item" in to ? to.item + (to.after ? 1 : 0) : items.length;
  return { items: [...items.slice(0, at), settled(held, first, spot), ...inside, ...items.slice(at)], at };
}

export const duplicateItem = (held: Held, index: number): Change | null => insertBlocks(held, familyOf(held.items, index), { item: index, after: true });

/** Copied blocks after a block, or after the group around it where they would be too deep; without a block, at the end of the first column. */
export function pasteAfter(held: Held, blocks: readonly FieldValues[], index: number | undefined): Change | null {
  if (index === undefined || !held.items[index]) return insertBlocks(held, blocks, { col: 1 });
  for (const item of [index, ...groupsOver(held.items, index)]) {
    const next = insertBlocks(held, blocks, { item, after: true });
    if (next) return next;
  }
  return null;
}

/** Copied blocks where the owner is: in the picked empty group or column, else after the picked block. */
export function pasteAt(held: Held, blocks: readonly FieldValues[], item: number | undefined, col: number | undefined): Change | null {
  const group = item === undefined ? undefined : held.items[item]?.groupId as string | undefined;
  if (group && !childrenOf(held.items, group).length) return insertBlocks(held, blocks, { group }) ?? pasteAfter(held, blocks, item);
  return item === undefined && col !== undefined ? insertBlocks(held, blocks, { col }) : pasteAfter(held, blocks, item);
}

/** The items without a block and everything in it, and the group it was in (null for none). Null when the section needs it. */
export function removeItem(held: Held, index: number): { items: FieldValues[]; at: number | null } | null {
  const items = withoutBlock(held.items, index), over = groupsOver(held.items, index)[0];
  return items.length < limitsOf(held).min ? null : { items, at: over === undefined ? null : items.indexOf(held.items[over]) };
}

/** A block in a new group that takes its place; null when there is no room or it would be too deep. */
export function wrapItem(held: Held, index: number): Change | null {
  const { items } = held, block = items[index], into = block.inGroup ?? null;
  if (!hasRoom(held) || !fitsIn(items, [{ kind: "group", groupId: "g0" }, ...familyOf(items, index).map((b, i) => (i ? b : { ...b, inGroup: "g0" }))], into)) return null;
  const [{ groupId }] = withNewIds([{ kind: "group", groupId: "g0" }], items);
  const group = settled(held, { kind: "group", groupId, ...(block.col !== undefined && { col: block.col }) }, { into, col: columnOf(block, columnsOf(held)) });
  return { items: [...items.slice(0, index), group, settled(held, block, { into: groupId, col: 1 }), ...items.slice(index + 1)], at: index + 1 };
}

/** The groups a block can be moved into. */
export function groupsFor(items: FieldValues[], index: number): number[] {
  const family = familyOf(items, index);
  return items.flatMap((item, i) => (item.kind === "group" && item.groupId !== items[index].inGroup && fitsIn(items, family, item.groupId) ? [i] : []));
}
/** A block beside the group it is in, after it; null when it is in none. */
export function moveOut(held: Held, index: number): Change | null {
  const over = groupsOver(held.items, index)[0];
  return over === undefined ? null : moveItem(held, index, { item: over, after: true });
}

/** The side of the group around a block, which it takes when it has none of its own. */
export function sideOfGroup(items: readonly FieldValues[], index: number): "left" | "center" | "right" {
  const group = items[groupsOver(items, index)[0] ?? -1];
  return !group || group.flow === "beside" ? "left" : group.across === "middle" ? "center" : group.across === "end" ? "right" : "left";
}

// ---------------------------------------------------------------------------
// The outline: one flat list of lines, so dragging and the keyboard work the same at every level

/** A line of the outline: a block, or (`end`) the place after the last block of a group. */
export interface Line { index: number; level: number; end?: true }
/** The lines of a column. `open`: whether the blocks of a group are listed. */
export function linesOf(held: Held, col: number, open: (index: number) => boolean): Line[] {
  const lines = (index: number, level: number): Line[] => {
    const { kind, groupId } = held.items[index];
    return [{ index, level }, ...(kind === "group" && open(index) ? [...childrenOf(held.items, groupId as string).flatMap((i) => lines(i, level + 1)), { index, level: level + 1, end: true as const }] : [])];
  };
  return columnBlocks(held, col).flatMap((i) => lines(i, 0));
}
export const lineKey = ({ index, end }: Line): string => `${end ? "g" : "b"}${index}`;

/**
 * Where a dragged block lands. `keys` are the lines in order, as they were before: "c2" the name of column 2, "e2" its end, "b5" block 5 and
 * "g5" the end of group 5. A block dropped on another takes its place, in the same group; a group stays at its own level, unless it
 * is dropped on the end of another group. The last block of a group leaves it at the group's end: it is at that place already.
 */
export function dropPlace(held: Held, keys: readonly string[], from: number, over: string, open: (index: number) => boolean): Place | null {
  const { items } = held, n = Number(over.slice(1)), down = keys.indexOf(`b${from}`) < keys.indexOf(over), isGroup = items[from].kind === "group";
  if (over[0] === "e") return { col: n };
  if (over[0] === "c") {
    if (!down && n > 1) return { col: n - 1 };
    const first = columnBlocks(held, n).find((i) => i !== from);
    return first === undefined ? { col: n } : { item: first, after: false };
  }
  const around = [n, ...groupsOver(items, n)];
  const group = items[n].groupId as string | undefined;
  if (over[0] === "g" && group && childrenOf(items, group).at(-1) === from) return { item: n, after: true };
  if (over[0] === "g" && group && canMove(held, from, { group })) return { group };
  if (over[0] === "b" && group && down && open(n) && !isGroup) {
    const [first] = childrenOf(items, group);
    return first === undefined ? { group } : { item: first, after: false };
  }
  const item = isGroup ? around.find((i) => (items[i].inGroup ?? null) === (items[from].inGroup ?? null)) ?? around[around.length - 1] : n;
  return item === from ? null : { item, after: over[0] === "g" || down };
}
