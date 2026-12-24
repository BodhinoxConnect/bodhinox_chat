import { describe, expect, it } from "vitest";
import { blocksUnder, parseSection, type FieldValues, type ShopSection } from "@/lib/commerce/shop-sections";
import { pasteLook, withoutLook } from "./builder-blocks";
import {
  canHoldGroup, canMove, columnBlocks, dropPlace, duplicateItem, familyOf, groupsFor, hasRoom, insertBlocks, lineKey, linesOf, moveItem, moveOut, pasteAfter, pasteAt, removeItem, sideOfGroup, stepItem, wrapItem, type Held,
} from "./builder-groups";

const group = (groupId: string, more: FieldValues = {}): FieldValues => ({ kind: "group", groupId, ...more });
const text = (words: string, more: FieldValues = {}): FieldValues => ({ kind: "text", text: words, ...more });
const section = (items: FieldValues[], split = "one"): ShopSection => ({ id: "blk001", type: "blocks", hidden: false, settings: { split }, items });
/** Saving refuses a list whose groups are not right. */
const saved = (held: Held) => parseSection({ ...section([]), ...held }, "s").items;
/** A, a group with B and a group with C, and D. */
const tree = section([text("A"), group("g1"), text("B", { inGroup: "g1" }), group("g2", { inGroup: "g1" }), text("C", { inGroup: "g2" }), text("D")]);
const words = (items: FieldValues[]) => linesOf({ ...tree, items }, 1, () => true).filter((line) => !line.end).map(({ index, level }) => `${items[index].text ?? items[index].groupId}${level}`);

describe("the blocks of a section with groups", () => {
  it("are listed with those of a group under it, and the end of each group", () => {
    expect(linesOf(tree, 1, () => true).map(lineKey)).toEqual(["b0", "b1", "b2", "b3", "b4", "g3", "g1", "b5"]);
    expect(linesOf(tree, 1, (i) => i !== 1).map(lineKey)).toEqual(["b0", "b1", "b5"]);
  });

  it("are copied and removed with everything in them", () => {
    const copy = duplicateItem(tree, 1)!;
    expect(copy.items).toHaveLength(10);
    expect(blocksUnder(copy.items, copy.at)).toHaveLength(3);
    expect(saved({ items: copy.items })).toHaveLength(10);
    expect(removeItem(tree, 1)).toEqual({ items: [tree.items[0], tree.items[5]], at: null });
    const inner = removeItem(tree, 3)!;
    expect(inner.items.map((item) => item.text ?? item.groupId)).toEqual(["A", "g1", "B", "D"]);
    expect(inner.at).toBe(1);
  });

  it("move among those beside them, and a group with what is in it", () => {
    expect(words(stepItem(tree, 1, 1)!.items)).toEqual(["A0", "D0", "g10", "B1", "g21", "C2"]);
    expect(words(stepItem(tree, 3, -1)!.items)).toEqual(["A0", "g10", "g21", "C2", "B1", "D0"]);
    expect(stepItem(tree, 2, -1)).toBeNull();
    expect(stepItem(tree, 4, 1)).toBeNull();
  });

  it("go into a group and out of it", () => {
    expect(words(moveItem(tree, 0, { group: "g2" }).items)).toEqual(["g10", "B1", "g21", "C2", "A2", "D0"]);
    expect(words(moveOut(tree, 4)!.items)).toEqual(["A0", "g10", "B1", "g21", "C1", "D0"]);
    expect(moveOut(tree, 0)).toBeNull();
    expect(groupsFor(tree.items, 0)).toEqual([1, 3]);
    expect(groupsFor(tree.items, 2)).toEqual([3]);
  });

  it("never put a group in itself or too deep", () => {
    expect(moveItem(tree, 1, { group: "g2" }).items).toBe(tree.items);
    expect(canMove(tree, 1, { item: 4, after: true })).toBe(false);
    expect(canMove(tree, 3, { item: 0, after: true })).toBe(true);
    expect(groupsFor(tree.items, 1)).toEqual([]);
    expect([null, "g1", "g2"].map((id) => canHoldGroup(tree.items, id))).toEqual([true, true, false]);
    expect(insertBlocks(tree, [group("g0")], { group: "g2" })).toBeNull();
    expect(wrapItem(tree, 4)).toBeNull();
    expect(wrapItem(tree, 1)).toBeNull();
  });

  it("get a new group around them", () => {
    const { items, at } = wrapItem(section([text("A"), text("B", { col: 2 })], "two"), 1)!;
    expect(items).toEqual([text("A"), group("g1", { col: 2 }), text("B", { inGroup: "g1" })]);
    expect(at).toBe(2);
  });

  it("are pasted with ids of their own, beside the group when they would be too deep in it", () => {
    const copied = familyOf(tree.items, 1);
    const { items, at } = pasteAfter(tree, copied, 4)!;
    expect(items[at].inGroup).toBeUndefined();
    expect(saved({ items })).toHaveLength(10);
    const other = pasteAfter(section([group("g1"), text("X", { inGroup: "g1" })], "two"), familyOf(tree.items, 4), 1)!;
    expect(other.items[other.at]).toEqual(text("C", { inGroup: "g1" }));
    expect(pasteAfter(section([]), familyOf(tree.items, 4), undefined)!.items).toEqual([text("C")]);
  });

  it("are pasted where the owner is: in an empty group or column that was picked", () => {
    const two = section([text("A"), group("g1")], "two");
    expect(pasteAt(two, [text("X")], 1, undefined)!.items[2]).toEqual(text("X", { inGroup: "g1" }));
    expect(pasteAt(two, [text("X")], undefined, 2)!.items[2]).toEqual(text("X", { col: 2 }));
    expect(pasteAt(two, [text("X")], 0, undefined)!.at).toBe(1);
    // Too deep for it: after it.
    const deep = pasteAt(two, [group("g1"), group("g2", { inGroup: "g1" })], 1, undefined)!;
    expect(deep.items[deep.at].inGroup).toBeUndefined();
    // A group with blocks in it is a block like the others.
    expect(pasteAt(tree, [text("X")], 1, undefined)!.items[2]).toEqual(text("X"));
  });

  it("are never more than the section can hold, with those in groups", () => {
    const almost = section([group("g1"), ...Array.from({ length: 58 }, (_, i) => text(`${i}`, { inGroup: "g1" }))]);
    expect(hasRoom(almost)).toBe(true);
    expect(duplicateItem(almost, 0)).toBeNull();
    const last = duplicateItem(almost, 1)!;
    expect(last.items).toHaveLength(60);
    expect(wrapItem({ ...almost, items: last.items }, 0)).toBeNull();
    // A list of a module has its own limits.
    expect(removeItem({ items: [{ text: "a" }], min: 1, max: 4 }, 0)).toBeNull();
    expect(duplicateItem({ items: [{ text: "a" }], min: 1, max: 4 }, 0)).toEqual({ items: [{ text: "a" }, { text: "a" }], at: 1 });
  });

  it("keep their column outside a group only", () => {
    const two = section([text("A", { col: 2 }), group("g1"), text("B", { inGroup: "g1" })], "two");
    expect(moveItem(two, 0, { group: "g1" }).items[2]).toEqual(text("A", { inGroup: "g1" }));
    expect(moveItem(two, 2, { col: 2 }).items[2]).toEqual(text("B", { col: 2 }));
    expect(columnBlocks(two, 2)).toEqual([0]);
  });
});

describe("dragging in the outline", () => {
  const open = () => true;
  const keys = ["b0", "b1", "b2", "b3", "b4", "g3", "g1", "b5", "e1"];
  const dropped = (from: number, over: string, lines = keys, isOpen: (i: number) => boolean = open) => {
    const place = dropPlace(tree, lines, from, over, isOpen);
    return place ? words(moveItem(tree, from, place).items).join(" ") : null;
  };
  it("puts a block where it is let go, in and out of groups", () => {
    expect(dropped(0, "b1")).toBe("g10 A1 B1 g21 C2 D0");
    expect(dropped(0, "b2")).toBe("g10 B1 A1 g21 C2 D0");
    expect(dropped(5, "g1")).toBe("A0 g10 B1 g21 C2 D1");
    expect(dropped(4, "b1")).toBe("A0 C0 g10 B1 g21 D0");
    expect(dropped(2, "e1")).toBe("A0 g10 g21 C2 D0 B0");
    // The last one leaves its group at the group's end, the others become the last one there.
    expect(dropped(4, "g3")).toBe("A0 g10 B1 g21 C1 D0");
    expect(dropped(2, "g1")).toBe("A0 g10 g21 C2 B1 D0");
    expect(dropped(3, "g1", ["b0", "b1", "b2", "b3", "g1", "b5", "e1"])).toBe("A0 g10 B1 g20 C1 D0");
    // A closed group is passed, not entered.
    expect(dropped(0, "b1", ["b0", "b1", "b5", "e1"], () => false)).toBe("g10 B1 g21 C2 A0 D0");
  });
  it("keeps a group at its level", () => {
    const lines = ["b0", "b1", "b5", "e1"];
    expect(dropped(1, "b5", lines)).toBe("A0 D0 g10 B1 g21 C2");
    expect(dropped(3, "b0", ["b0", "b1", "b2", "b3", "g1", "b5", "e1"])).toBe("g20 C1 A0 g10 B1 D0");
    expect(dropped(3, "b2", ["b0", "b1", "b2", "b3", "g1", "b5", "e1"])).toBe("A0 g10 g21 C2 B1 D0");
  });
  it("uses the names of the columns", () => {
    const two = section([text("A"), text("B", { col: 2 })], "two"), lines = ["c1", "b0", "e1", "c2", "b1", "e2"];
    expect(dropPlace(two, lines, 0, "c2", open)).toEqual({ item: 1, after: false });
    expect(dropPlace(two, lines, 1, "c2", open)).toEqual({ col: 1 });
    expect(dropPlace(section([text("A")], "two"), ["c1", "b0", "e1", "c2", "e2"], 0, "c2", open)).toEqual({ col: 2 });
  });
});

it("a block can be on the left in a group that puts its blocks elsewhere", () => {
  const items = [group("g1", { across: "end" }), text("A", { inGroup: "g1", left: "yes" })];
  expect(saved({ items })).toEqual(items);
  expect([0, 1].map((i) => sideOfGroup(items, i))).toEqual(["left", "right"]);
  expect(sideOfGroup([group("g1", { across: "end", flow: "beside" }), items[1]], 1)).toBe("left");
  // Outside a group it says nothing, and it goes with the look.
  expect(saved({ items: [text("A", { left: "yes" })] })).toEqual([text("A")]);
  expect(moveOut(section(items), 1)!.items[1]).toEqual(text("A"));
  expect(withoutLook(items[1])).toEqual(text("A", { inGroup: "g1" }));
  expect(pasteLook(undefined, items[1], items[1])).toEqual(items[1]);
});
