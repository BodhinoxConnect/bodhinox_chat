/**
 * Dragging a section or a block on the canvas itself. Follows the pointer over the drawn page, says where the piece would land (a line
 * in the canvas's own pixels) and hands over the place when it is dropped. The lists in the panels do the same with the keyboard.
 */
import type { Place } from "./builder-blocks";
import { MAIN } from "./builder-pages";

export interface Line { left: number; top: number; width: number; height: number }
export type Dragged = { kind: "section"; id: string } | { kind: "item"; section: string; item: number };
export type Landing = { kind: "section"; /** The section (or main part) it comes before; null for the end. */ before: string | null } | { kind: "item"; place: Place };

/** Pixels from the canvas's edge where the page scrolls along. */
const EDGE = 48;

interface Hit { line: DOMRect | { left: number; top: number; width: number; height: number }; landing: Landing }

function sectionHit(root: HTMLElement, y: number): Hit | null {
  const drawn = [...root.querySelectorAll<HTMLElement>("[data-section], [data-main]")];
  const all = drawn.map((el) => el.getBoundingClientRect());
  if (!all.length) return null;
  const at = all.findIndex((r) => y < r.top + r.height / 2);
  const edge = at < 0 ? all[all.length - 1].bottom : all[at].top;
  return { line: { left: all[0].left, top: edge - 1.5, width: all[0].width, height: 3 }, landing: { kind: "section", before: at < 0 ? null : drawn[at].dataset.section ?? MAIN } };
}

function itemHit(root: HTMLElement, id: string, x: number, y: number): Hit | null {
  const section = root.querySelector<HTMLElement>(`[data-section="${id}"]`);
  if (!section) return null;
  const items = [...section.querySelectorAll<HTMLElement>("[data-item]")].map((el) => ({ el, n: Number(el.dataset.item), r: el.getBoundingClientRect() }));
  const within = (r: DOMRect) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  const column = [...section.querySelectorAll<HTMLElement>("[data-col]")].map((el) => ({ el, r: el.getBoundingClientRect() })).find(({ r }) => x >= r.left && x <= r.right && y >= r.top - 40 && y <= r.bottom + 40);
  const mates = column ? items.filter((i) => column.el.contains(i.el)) : items;
  if (column && !mates.length) return { line: { left: column.r.left, top: column.r.top, width: column.r.width, height: 3 }, landing: { kind: "item", place: { col: Number(column.el.dataset.col) } } };
  if (!mates.length) return null;
  // The block under the pointer, else the nearest one.
  const far = ({ r }: { r: DOMRect }) => Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom));
  const hit = mates.find((i) => within(i.r)) ?? mates.reduce((best, i) => (far(i) < far(best) ? i : best));
  const beside = !column && mates.some((i) => i !== hit && Math.abs(i.r.top - hit.r.top) < 4);
  const { r } = hit;
  const after = beside ? x > r.left + r.width / 2 : y > r.top + r.height / 2;
  const line = beside ? { left: (after ? r.right : r.left) - 1.5, top: r.top, width: 3, height: r.height } : { left: r.left, top: (after ? r.bottom : r.top) - 1.5, width: r.width, height: 3 };
  return { line, landing: { kind: "item", place: { item: hit.n, after } } };
}

/** Starts on the handle's pointerdown and ends on release; Escape or a lost pointer drops nothing. */
export function startDrag(handle: HTMLElement, pointer: number, what: Dragged, root: HTMLElement, outer: HTMLElement, scale: number,
  onLine: (line: Line | null) => void, onDrop: (landing: Landing) => void): void {
  let landing: Landing | null = null;
  handle.setPointerCapture(pointer);
  const move = (e: PointerEvent) => {
    const box = root.getBoundingClientRect();
    if (e.clientY < box.top + EDGE) root.scrollBy({ top: -14 / scale });
    else if (e.clientY > box.bottom - EDGE) root.scrollBy({ top: 14 / scale });
    const hit = what.kind === "section" ? sectionHit(root, e.clientY) : itemHit(root, what.section, e.clientX, e.clientY);
    landing = hit?.landing ?? null;
    const o = outer.getBoundingClientRect();
    onLine(hit && { left: hit.line.left - o.left, top: hit.line.top - o.top, width: hit.line.width, height: hit.line.height });
  };
  const stop = (drop: boolean) => {
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", up);
    handle.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", key, true);
    onLine(null);
    if (drop && landing) onDrop(landing);
  };
  const up = () => stop(true);
  const cancel = () => stop(false);
  const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stop(false); } };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", up);
  handle.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", key, true);
}
