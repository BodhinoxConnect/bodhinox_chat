/**
 * Shaped edges of a section (style `edgeTop` / `edgeBottom`): the section is cut to the shape with a polygon, so its color or picture ends
 * in a wave, a curve or a slant. It is one element cut once, so there is no seam at any zoom. Pure, for the server and the browser.
 */
import type { CSSProperties } from 'react';
import type { SectionStyle } from './shop-sections';

export type EdgeShape = NonNullable<SectionStyle['edgeTop']>;
/** How deep a shape goes, in pixels; the section gets this much more room there, so nothing in it is cut. */
export const EDGE_DEPTH = 32;
const STEPS = 24;

/** How far in from the edge the cut is (0 to 1 of the depth) at `x` (0 to 1 of the width). */
const DEPTH: Record<Exclude<EdgeShape, 'straight'>, (x: number) => number> = {
  wave: (x) => 0.5 + 0.5 * Math.sin(x * Math.PI * 4),
  curve: (x) => (2 * x - 1) ** 2,
  slant: (x) => 1 - x,
  slant_back: (x) => x,
};

/** The points of one edge from left to right; `y` turns a depth into the point's height. */
function edge(shape: EdgeShape | undefined, y: (depth: number) => string): string[] {
  if (!shape || shape === 'straight') return [`0% ${y(0)}`, `100% ${y(0)}`];
  const steps = shape === 'wave' || shape === 'curve' ? STEPS : 1;
  return Array.from({ length: steps + 1 }, (_, i) => `${+((i / steps) * 100).toFixed(2)}% ${y(+(DEPTH[shape](i / steps) * EDGE_DEPTH).toFixed(2))}`);
}

/** The cut for a section's edges; undefined when both are straight. */
export function edgeClip(style: Pick<SectionStyle, 'edgeTop' | 'edgeBottom'> | undefined): CSSProperties | undefined {
  const { edgeTop: top, edgeBottom: bottom } = style ?? {};
  if ((!top || top === 'straight') && (!bottom || bottom === 'straight')) return undefined;
  const upper = edge(top, (d) => (d ? `${d}px` : '0%'));
  // A slant goes the same way below as above, so its depths run the other way round.
  const lower = edge(bottom === 'slant' ? 'slant_back' : bottom === 'slant_back' ? 'slant' : bottom, (d) => (d ? `calc(100% - ${d}px)` : '100%'));
  return { clipPath: `polygon(${[...upper, ...lower.reverse()].join(', ')})` };
}
/** The extra room inside for a shaped edge. */
export const edgeRoom = (shape: EdgeShape | undefined): number => (!shape || shape === 'straight' ? 0 : EDGE_DEPTH);

/** Uneven ("bento") grids: the width and height each of `count` tiles takes. Full groups of five fill two rows; what is left over fills its row. */
export function bentoSpan(index: number, count: number): 'big' | 'wide' | 'full' | 'one' {
  const left = count % 5, inLast = index >= count - left;
  if (!inLast) return index % 5 === 0 ? 'big' : 'one';
  const place = index - (count - left);
  if (left === 1) return 'full';
  if (left === 2) return 'wide';
  return left === 3 && place === 0 ? 'wide' : 'one';
}
