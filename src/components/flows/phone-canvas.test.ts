import { describe, expect, it } from 'vitest';

import { WHEN_HANDLE, WHEN_NODE_ID } from './canvas-extras';
import { connectTargets, editorView, movedBeyond, panForSheet, PRESS_SLOP_PX, SHEET_FRACTION } from './phone-canvas';
import type { BuilderNode, NodeType } from './shared';

const node = (key: string, type: NodeType, config: Record<string, unknown> = {}) => ({ node_key: key, node_type: type, config }) as BuilderNode;
const keys = (nodes: BuilderNode[]) => nodes.map((n) => n.node_key);

describe('editorView', () => {
  it('forces the list on a phone while the switch is off', () => {
    expect(editorView('canvas', true, false)).toBe('list');
    expect(editorView('list', true, false)).toBe('list');
  });
  it('shows the saved view on a phone while the switch is on', () => {
    expect(editorView('canvas', true, true)).toBe('canvas');
    expect(editorView('list', true, true)).toBe('list');
  });
  it('shows the saved view on a desktop either way', () => {
    for (const on of [true, false]) {
      expect(editorView('canvas', false, on)).toBe('canvas');
      expect(editorView('list', false, on)).toBe('list');
    }
  });
});

describe('connectTargets', () => {
  const nodes = [
    node('start', 'start', { next_node_key: 'a' }),
    node('a', 'send_message', { text: 'A', next_node_key: 'b' }),
    node('b', 'send_message', { text: 'B', next_node_key: '' }),
    node('c', 'handoff'),
  ];

  it('leaves out the step itself, Start steps and the step the exit already leads to', () => {
    expect(keys(connectTargets(nodes, 'a', 'next', { whenAllowed: true }))).toEqual(['c']);
    expect(keys(connectTargets(nodes, 'b', 'next', { whenAllowed: true }))).toEqual(['a', 'c']);
  });
  it('offers the When card every step but Start, and nothing while the first step is fixed', () => {
    expect(keys(connectTargets(nodes, WHEN_NODE_ID, WHEN_HANDLE, { whenAllowed: true }))).toEqual(['a', 'b', 'c']);
    expect(connectTargets(nodes, WHEN_NODE_ID, WHEN_HANDLE, { whenAllowed: false })).toEqual([]);
  });
  it('offers an Instagram private reply only to a step that may come before it', () => {
    const ig = [node('msg', 'send_message', { text: 'Hi', next_node_key: '' }), node('if', 'condition'), node('reply', 'ig_private_reply')];
    expect(keys(connectTargets(ig, 'msg', 'next', { whenAllowed: true }))).toEqual(['if']);
    expect(keys(connectTargets(ig, 'if', 'true', { whenAllowed: true }))).toEqual(['msg', 'reply']);
  });
  it('is empty for an unknown step', () => {
    expect(connectTargets(nodes, 'gone', 'next', { whenAllowed: true })).toEqual([]);
  });
});

describe('panForSheet', () => {
  // The sheet leaves the top 180 px (y 100 to 280) free.
  const canvas = { left: 0, top: 100, width: 375, height: 600 };
  const card = (left: number, top: number) => ({ left, top, right: left + 280, bottom: top + 120 });

  it('stays put when the top and centre of the step show above the sheet', () => {
    expect(panForSheet(card(40, 150), canvas, SHEET_FRACTION)).toBeNull();
  });
  it('lifts a step from under the sheet to 16 px below the top of the canvas', () => {
    const by = panForSheet(card(40, 400), canvas, SHEET_FRACTION)!;
    expect(by.dy).toBeLessThan(0);
    expect(400 + by.dy).toBe(canvas.top + 16);
  });
  it('centres a step that is off to the right', () => {
    const by = panForSheet(card(500, 150), canvas, SHEET_FRACTION)!;
    expect(500 + 140 + by.dx).toBe(375 / 2);
  });
});

it('movedBeyond is true only past the slop', () => {
  expect(movedBeyond(0, 0, 0, PRESS_SLOP_PX - 1, PRESS_SLOP_PX)).toBe(false);
  expect(movedBeyond(0, 0, PRESS_SLOP_PX, 0, PRESS_SLOP_PX)).toBe(false);
  expect(movedBeyond(0, 0, PRESS_SLOP_PX, 1, PRESS_SLOP_PX)).toBe(true);
});
