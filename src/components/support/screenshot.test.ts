// Khaga Support screenshots (plan §4): nothing inside a masked region is drawn, masked boxes are
// greyed in the copy and painted over the result, Khaga Support's own layers are left out, and the
// picture is the element plus 48 px, at most 1600×1200.
import { describe, expect, it } from 'vitest';
import { cropBox, fitSize, greyClone, isMasked, keepNode, MASK_FILL, maskBoxes } from './screenshot';

type Fake = {
  nodeType: number; tagName: string; parentElement: Fake | null; getAttribute: (n: string) => string | null;
  style?: Record<string, string>; value?: string; removed?: string[]; removeAttribute?: (n: string) => void;
};
function el(tagName: string, attrs: Record<string, string> = {}, parent: Fake | null = null): Fake {
  const removed: string[] = [];
  return {
    nodeType: 1, tagName, parentElement: parent, getAttribute: (n) => attrs[n] ?? null, style: {}, removed,
    removeAttribute: (n) => { removed.push(n); },
  };
}
const text = (parent: Fake) => ({ nodeType: 3, parentElement: parent });

describe('what is masked', () => {
  it('redacted regions, [data-private], password fields and iframes', () => {
    expect(isMasked(el('DIV', { 'data-support-redact': '' }))).toBe(true);
    expect(isMasked(el('SECTION', { 'data-private': '' }))).toBe(true);
    expect(isMasked(el('INPUT', { type: 'Password' }))).toBe(true);
    expect(isMasked(el('IFRAME'))).toBe(true);
    expect(isMasked(el('INPUT', { type: 'text' }))).toBe(false);
    expect(isMasked(el('DIV'))).toBe(false);
  });
});

describe('the renderer filter', () => {
  it('keeps a masked element (so the layout holds) but nothing inside it', () => {
    const inbox = el('DIV', { 'data-support-redact': '' });
    const row = el('BUTTON', {}, inbox);
    const name = el('SPAN', {}, row);
    expect(keepNode(inbox)).toBe(true);
    expect(keepNode(row)).toBe(false);
    expect(keepNode(name)).toBe(false);
    expect(keepNode(text(name))).toBe(false);
    expect(keepNode(text(inbox))).toBe(false);
  });

  it('drops what sits inside an iframe or [data-private], and Khaga Support itself', () => {
    expect(keepNode(text(el('P', {}, el('DIV', { 'data-private': '' }))))).toBe(false);
    expect(keepNode(el('DIV', { 'data-khaga-support': '' }))).toBe(false);
    expect(keepNode(el('SPAN', {}, el('DIV', { 'data-khaga-support': '' })))).toBe(false);
  });

  it('keeps ordinary page content', () => {
    const page = el('MAIN');
    expect(keepNode(el('BUTTON', {}, page))).toBe(true);
    expect(keepNode(text(el('H1', {}, page)))).toBe(true);
  });
});

describe('greying the copy', () => {
  it('fills a masked copy with grey and drops its value, src and placeholder', () => {
    const input = { ...el('INPUT', { type: 'password' }), value: 'hunter2' };
    greyClone(input);
    expect(input.style).toMatchObject({ background: MASK_FILL, color: 'transparent' });
    expect(input.value).toBe('');
    expect(input.removed).toEqual(expect.arrayContaining(['value', 'src', 'placeholder']));
  });

  it('leaves other copies and text alone', () => {
    const div = el('DIV');
    greyClone(div);
    expect(div.style).toEqual({});
    expect(() => greyClone({ nodeType: 3 })).not.toThrow();
    expect(() => greyClone(null)).not.toThrow();
  });
});

describe('crop and size', () => {
  it('pads the element by 48 px and keeps the crop inside the window', () => {
    expect(cropBox({ left: 100, top: 200, width: 50, height: 20 }, { width: 1280, height: 800 })).toEqual({ x: 52, y: 152, width: 146, height: 116 });
    expect(cropBox({ left: 10, top: 760, width: 50, height: 100 }, { width: 1280, height: 800 })).toEqual({ x: 0, y: 712, width: 108, height: 88 });
    expect(cropBox({ left: -500, top: 10, width: 100, height: 10 }, { width: 1280, height: 800 })).toBeNull();
  });

  it('paints the masked boxes that touch the crop, in crop coordinates', () => {
    const crop = { x: 100, y: 100, width: 200, height: 100 };
    expect(maskBoxes([
      { left: 50, top: 120, width: 100, height: 20 },   // half inside
      { left: 400, top: 120, width: 10, height: 10 },   // outside
      { left: 120, top: 150, width: 500, height: 500 }, // runs off the edge
    ], crop)).toEqual([
      { x: 0, y: 20, width: 50, height: 20 },
      { x: 20, y: 50, width: 180, height: 50 },
    ]);
  });

  it('scales down to 1600×1200 and never up', () => {
    expect(fitSize(3200, 1200)).toEqual({ width: 1600, height: 600 });
    expect(fitSize(1000, 2400)).toEqual({ width: 500, height: 1200 });
    expect(fitSize(300, 200)).toEqual({ width: 300, height: 200 });
  });
});
