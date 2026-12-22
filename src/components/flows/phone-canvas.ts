/**
 * The flow canvas on a phone (v2.2-c): the rules, without any markup.
 * The sheet and the long-press drag that use them are in phone-canvas-ui.tsx.
 */
import { deriveCanvasEdges } from '@/lib/flows/edges';
import { WHEN_NODE_ID } from './canvas-extras';
import { canRouteInto } from './nodes/ig-node-config';
import type { BuilderNode } from './shared';

/** How long a finger rests on a step before it lifts. */
export const LONG_PRESS_MS = 400;
/** A finger that moves further than this before the step lifts is panning the canvas. */
export const PRESS_SLOP_PX = 10;
/** The most of the canvas a bottom sheet covers (PHONE_SHEET's max-h in flow-canvas.tsx). */
export const SHEET_FRACTION = 0.7;

/** Room above a step that was moved into view. */
const TOP_GAP = 16;

/** The view the editor shows: without the phone canvas, a phone only gets the list. */
export function editorView(view: 'canvas' | 'list', isMobile: boolean, phoneCanvas: boolean): 'canvas' | 'list' {
  return isMobile && !phoneCanvas ? 'list' : view;
}

/** Whether a finger that went down at (ax, ay) and is now at (bx, by) has left the slop circle. */
export function movedBeyond(ax: number, ay: number, bx: number, by: number, slop: number): boolean {
  return Math.hypot(bx - ax, by - ay) > slop;
}

/**
 * The steps an exit may be linked to by tapping one in a list: the rules of handleConnect
 * (flow-canvas.tsx) for a line drawn by hand, less the step the exit already leads to.
 */
export function connectTargets(nodes: BuilderNode[], source: string, handle: string, opts: { whenAllowed: boolean }): BuilderNode[] {
  // Nothing leads into a Start step.
  const open = nodes.filter((n) => n.node_type !== 'start');
  if (source === WHEN_NODE_ID) return opts.whenAllowed ? open : [];
  const from = nodes.find((n) => n.node_key === source);
  if (!from) return [];
  const current = deriveCanvasEdges(nodes).find((e) => e.source === source && e.sourceHandle === handle)?.target;
  return open.filter((n) => n.node_key !== source && n.node_key !== current && canRouteInto(from.node_type, n));
}

/**
 * How far to move the canvas so a step shows above the bottom sheet (screen pixels), or null when
 * its top edge and horizontal centre are already in the strip the sheet leaves free.
 */
export function panForSheet(
  card: { left: number; top: number; right: number; bottom: number },
  canvas: { left: number; top: number; width: number; height: number },
  sheetFraction: number,
): { dx: number; dy: number } | null {
  const centre = (card.left + card.right) / 2;
  const stripBottom = canvas.top + canvas.height * (1 - sheetFraction);
  if (card.top >= canvas.top && card.top < stripBottom && centre >= canvas.left && centre <= canvas.left + canvas.width) return null;
  return { dx: canvas.left + canvas.width / 2 - centre, dy: canvas.top + TOP_GAP - card.top };
}
