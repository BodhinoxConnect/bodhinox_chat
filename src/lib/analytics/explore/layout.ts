/**
 * Where the charts of a dashboard sit: free positions and sizes on 24 columns and small rows. Charts never overlap and
 * always slide up as far as they can; a chart that is moved or stretched pushes the others down. Pure.
 */

export const COLUMNS = 24;
/** Height of one row in pixels. */
export const ROW = 10;
export const MIN_WIDTH = 4;
export const MIN_HEIGHT = 12;
export const MAX_HEIGHT = 100;
/** Far below any real chart; a saved place beyond it is not one. */
export const MAX_Y = 10_000;

export interface Place {
  x: number;
  y: number;
  w: number;
  h: number;
}
type Placed = Place & { id: string };

const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, Math.round(v)));

/** The nearest place inside the page. */
export function inside<T extends Place>(box: T): T {
  const w = clamp(box.w, MIN_WIDTH, COLUMNS);
  return { ...box, w, h: clamp(box.h, MIN_HEIGHT, MAX_HEIGHT), x: clamp(box.x, 0, COLUMNS - w), y: clamp(box.y, 0, MAX_Y) };
}

const hits = (a: Place, b: Place) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const free = (box: Place, others: Place[]) => !others.some((o) => hits(box, o));
const inOrder = <T extends Place>(boxes: T[]) => [...boxes].sort((a, b) => a.y - b.y || a.x - b.x);

/** Puts the boxes down one after the other: below what is in the way, then up as far as it goes. */
function settle<T extends Place>(boxes: T[]): T[] {
  const done: T[] = [];
  for (const box of boxes) {
    let y = box.y;
    while (!free({ ...box, y }, done)) y++;
    while (y > 0 && free({ ...box, y: y - 1 }, done)) y--;
    done.push({ ...box, y });
  }
  return inOrder(done);
}

/** The charts in reading order, without overlaps or gaps above them. */
export const tidy = <T extends Place>(cards: T[]): T[] => settle(inOrder(cards.map(inside)));

/** A chart that was beside a moved one takes the place it left, where that is wide enough; the two change sides. */
function makeWay<T extends Placed>(others: T[], box: T, from: T | undefined): T[] {
  if (!from || from.w !== box.w || from.h !== box.h) return others;
  return others.map((c) => {
    if (!hits(c, box) || c.y >= from.y + from.h || from.y >= c.y + c.h) return c;
    const next = { ...c, x: from.x > c.x ? from.x + from.w - c.w : from.x };
    return next.x >= 0 && next.x + next.w <= COLUMNS && free(next, [box, ...others.filter((o) => o !== c)]) ? next : c;
  });
}

/** Moves, stretches or adds one chart; the others make room. */
export function place<T extends Placed>(cards: T[], card: T): T[] {
  const box = inside(card);
  const from = cards.find((c) => c.id === card.id);
  // Going down, a chart passes the ones whose middle it has covered; else it stays above all it touches.
  const edge = from && box.y > from.y + 2 ? box.y + box.h : box.y;
  const others = inOrder(makeWay(cards.filter((c) => c.id !== card.id), box, from));
  const above = (c: T) => c.y + c.h / 2 < edge;
  return settle([...others.filter(above), box, ...others.filter((c) => !above(c))]);
}

/** The first gap, from the top, that a chart of this size fits in. */
export function gapFor(cards: Place[], size: Pick<Place, 'w' | 'h'>): Place {
  const { w, h } = inside({ x: 0, y: 0, ...size });
  for (let y = 0; ; y++)
    for (let x = 0; x <= COLUMNS - w; x++) if (free({ x, y, w, h }, cards)) return { x, y, w, h };
}

/** The chart as wide as the empty space on both its sides allows. */
export function fillSides<T extends Placed>(cards: T[], card: T): T {
  const others = cards.filter((c) => c.id !== card.id);
  let { x, w } = card;
  while (x > 0 && free({ ...card, x: x - 1, w: w + 1 }, others)) { x--; w++; }
  while (x + w < COLUMNS && free({ ...card, x, w: w + 1 }, others)) w++;
  return { ...card, x, w };
}

/** Exchanges a chart with the one before (-1) or after it (1) in reading order. */
export function swap<T extends Placed>(cards: T[], id: string, by: -1 | 1): T[] {
  const list = inOrder(cards);
  const at = list.findIndex((c) => c.id === id);
  const [a, b] = by < 0 ? [list[at - 1], list[at]] : [list[at], list[at + 1]];
  if (!a || !b) return cards;
  // Side by side they change sides; otherwise each takes the other's corner.
  const beside = a.y < b.y + b.h && b.y < a.y + a.h && a.x + a.w <= b.x;
  const first = { ...b, x: a.x, y: a.y };
  const second = beside ? { ...a, x: b.x + b.w - a.w, y: a.y } : { ...a, x: b.x, y: a.y + b.h };
  return settle([...list.filter((c) => c !== a && c !== b && c.y < a.y), inside(first), inside(second), ...list.filter((c) => c !== a && c !== b && c.y >= a.y)]);
}

/** One press of an arrow key: the nearest place in that direction that changes something. */
export function nudge<T extends Placed>(cards: T[], id: string, dx: number, dy: number): T[] {
  const card = cards.find((c) => c.id === id);
  if (!card) return cards;
  for (let step = 1; step <= MAX_HEIGHT * 2; step++) {
    const next = place(cards, { ...card, x: card.x + dx * step, y: card.y + dy * step });
    const now = next.find((c) => c.id === id)!;
    if (now.x !== card.x || now.y !== card.y) return next;
    if (dx && (card.x + dx * step <= 0 || card.x + card.w + dx * step >= COLUMNS)) break;
  }
  return cards;
}
