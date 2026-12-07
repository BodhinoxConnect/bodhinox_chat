// Khaga Support screenshots (plan §4): redacted regions keep their layout but every character of
// text, every form value and every picture in them is scrubbed from the copy before it is drawn;
// password fields, [data-private] and iframes are drawn empty and painted grey; Khaga Support's own
// layers are left out; the picture is the element plus 48 px, at most 1600×1200.
import { describe, expect, it } from 'vitest';
import {
  cropBox, fitSize, isMasked, isRedactRoot, keepNode, MASK_FILL, maskBoxes, REDACT_CHAR, REDACT_FILL, redactText, scrubClone,
} from './screenshot';

type Fake = {
  nodeType: number; tagName: string; parentElement: Fake | null; getAttribute: (n: string) => string | null;
  style?: Record<string, string>; value?: string; removed?: string[]; removeAttribute?: (n: string) => void;
  childNodes: Array<Fake | TextFake>;
};
type TextFake = { nodeType: 3; parentElement: Fake | null; data: string };
function el(tagName: string, attrs: Record<string, string> = {}, parent: Fake | null = null): Fake {
  const removed: string[] = [];
  const node: Fake = {
    nodeType: 1, tagName, parentElement: parent, getAttribute: (n) => attrs[n] ?? null, style: {}, removed,
    removeAttribute: (n) => { removed.push(n); }, childNodes: [],
  };
  parent?.childNodes.push(node);
  return node;
}
const text = (parent: Fake, data = 'Priya Sharma +91 98765 43210'): TextFake => {
  const t: TextFake = { nodeType: 3, parentElement: parent, data };
  parent.childNodes.push(t);
  return t;
};

describe('what is masked', () => {
  it('password fields, [data-private] and iframes are hidden', () => {
    expect(isMasked(el('SECTION', { 'data-private': '' }))).toBe(true);
    expect(isMasked(el('INPUT', { type: 'Password' }))).toBe(true);
    expect(isMasked(el('IFRAME'))).toBe(true);
    expect(isMasked(el('INPUT', { type: 'text' }))).toBe(false);
    expect(isMasked(el('DIV'))).toBe(false);
  });

  it('a redacted region is scrubbed, not hidden, so the pinned element still shows', () => {
    const region = el('ASIDE', { 'data-support-redact': '' });
    expect(isRedactRoot(region)).toBe(true);
    expect(isMasked(region)).toBe(false);
    expect(keepNode(el('BUTTON', {}, region))).toBe(true);
  });
});

describe('the renderer filter', () => {
  it('keeps a hidden element (so the layout holds) but nothing inside it', () => {
    const box = el('DIV', { 'data-private': '' });
    const name = el('SPAN', {}, box);
    expect(keepNode(box)).toBe(true);
    expect(keepNode(name)).toBe(false);
    expect(keepNode(text(name))).toBe(false);
    expect(keepNode(text(box))).toBe(false);
  });

  it('drops what sits inside an iframe, and Khaga Support itself', () => {
    expect(keepNode(text(el('P', {}, el('IFRAME'))))).toBe(false);
    expect(keepNode(el('DIV', { 'data-khaga-support': '' }))).toBe(false);
    expect(keepNode(el('SPAN', {}, el('DIV', { 'data-khaga-support': '' })))).toBe(false);
  });

  it('keeps ordinary page content', () => {
    const page = el('MAIN');
    expect(keepNode(el('BUTTON', {}, page))).toBe(true);
    expect(keepNode(text(el('H1', {}, page)))).toBe(true);
  });
});

describe('scrubbing a redacted region in the copy', () => {
  it('turns every character into a bar, keeping spaces and length', () => {
    expect(redactText('Priya  +91 98')).toBe(`${REDACT_CHAR.repeat(5)}  ${REDACT_CHAR.repeat(3)} ${REDACT_CHAR.repeat(2)}`);
    expect(redactText('😀 ok')).toBe(`${REDACT_CHAR} ${REDACT_CHAR.repeat(2)}`);
  });

  it('no customer text, value or picture survives anywhere under the region', () => {
    const region = el('ASIDE', { 'data-support-redact': '' });
    const header = text(el('H3', {}, region), 'Priya Sharma');
    const button = el('BUTTON', {}, region);
    const label = text(el('SPAN', {}, button), 'Assign to Ravi');
    const input = { ...el('INPUT', { type: 'text' }, region), value: 'priya@example.com' };
    region.childNodes[region.childNodes.length - 1] = input;
    const avatar = el('IMG', { src: 'https://cdn/x.jpg' }, region);
    const svgImage = el('IMAGE', { href: 'https://cdn/y.png' }, el('SVG', {}, region));
    scrubClone(region);
    expect(header.data).toBe(redactText('Priya Sharma'));
    expect(label.data).toBe(redactText('Assign to Ravi'));
    for (const t of [header, label]) expect(t.data).not.toMatch(/[A-Za-z0-9]/);
    expect(input.value).toBe('');
    expect(input.removed).toContain('value');
    expect(avatar.removed).toEqual(expect.arrayContaining(['src', 'srcset']));
    expect(svgImage.removed).toEqual(expect.arrayContaining(['href', 'xlink:href']));
    expect(button.style).toMatchObject({ color: REDACT_FILL, backgroundImage: 'none' });
    expect(avatar.style).toMatchObject({ background: REDACT_FILL });
  });

  it('a nested redacted region is scrubbed too', () => {
    const outer = el('DIV', { 'data-support-redact': '' });
    const inner = el('DIV', { 'data-support-redact': '' }, outer);
    const t = text(inner, 'secret');
    scrubClone(inner);
    scrubClone(outer);
    expect(t.data).toBe(REDACT_CHAR.repeat(6));
  });

  it('leaves text outside redacted regions alone', () => {
    const page = el('MAIN');
    const t = text(el('H1', {}, page), 'Inbox');
    scrubClone(page);
    expect(t.data).toBe('Inbox');
  });
});

describe('greying a hidden element in the copy', () => {
  it('fills it with grey and drops its value, src and placeholder', () => {
    const input = { ...el('INPUT', { type: 'password' }), value: 'hunter2' };
    scrubClone(input);
    expect(input.style).toMatchObject({ background: MASK_FILL, color: 'transparent' });
    expect(input.value).toBe('');
    expect(input.removed).toEqual(expect.arrayContaining(['value', 'src', 'placeholder']));
  });

  it('leaves other copies and stray nodes alone', () => {
    const div = el('DIV');
    scrubClone(div);
    expect(div.style).toEqual({});
    expect(() => scrubClone({ nodeType: 3 })).not.toThrow();
    expect(() => scrubClone(null)).not.toThrow();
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
