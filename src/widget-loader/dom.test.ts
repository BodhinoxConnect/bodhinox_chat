// v1.2-w6: the launcher's look. The project has no DOM test environment, so a small stand-in records what
// createDom builds; e2e/webchat.spec.ts covers the same in a real browser.
import { describe, expect, it } from 'vitest';
import type { LauncherLook } from './config';
import { createDom } from './dom';
import { LAUNCHER_PATHS } from './icons';

class FakeNode {
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  listeners: Record<string, () => void> = {};
  alt?: string;
  src?: string;
  referrerPolicy?: string;
  constructor(readonly tag: string) {}
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  addEventListener(name: string, fn: () => void) { this.listeners[name] = fn; }
  appendChild(node: FakeNode) { node.parent = this; this.children.push(node); return node; }
  attachShadow() { return this.appendChild(new FakeNode('#shadow')); }
  replaceWith(node: FakeNode) {
    const siblings = this.parent!.children;
    siblings[siblings.indexOf(this)] = node;
    node.parent = this.parent;
  }
}

const PLAIN: LauncherLook = { color: null, onColor: null, icon: 'chat', image: null };
function launcher(look: Partial<LauncherLook> = {}): FakeNode {
  const create = (tag: string) => new FakeNode(tag);
  const doc = { createElement: create, createElementNS: (_: string, tag: string) => create(tag), body: new FakeNode('body'), documentElement: new FakeNode('html') };
  return createDom(doc as unknown as Document, {} as Window, 'https://app.example.com/f', 'Chat', () => {}, { ...PLAIN, ...look }).launcher as unknown as FakeNode;
}
const iconPath = (node: FakeNode) => node.children[0].children[0].attrs.d;

describe('launcher look', () => {
  it('is the built-in chat icon with no inline colour when nothing was chosen', () => {
    const button = launcher();
    expect(button.style).toEqual({});
    expect(button.children.map((node) => node.tag)).toEqual(['svg', 'span']);
    expect(iconPath(button)).toBe(LAUNCHER_PATHS.chat);
  });

  it('takes the brand colour, its text colour and the chosen icon', () => {
    const button = launcher({ color: '#ffcc00', onColor: '#000000', icon: 'message' });
    expect(button.style).toEqual({ background: '#ffcc00', color: '#000000' });
    expect(iconPath(button)).toBe(LAUNCHER_PATHS.message);
  });

  it('shows the picture, and the icon in its place when it cannot load', () => {
    const button = launcher({ icon: 'message', image: 'https://app.example.com/a.png' });
    const [image] = button.children;
    expect(image).toMatchObject({ tag: 'img', alt: '', referrerPolicy: 'no-referrer', src: 'https://app.example.com/a.png' });
    image.listeners.error();
    expect(button.children.map((node) => node.tag)).toEqual(['svg', 'span']);
    expect(iconPath(button)).toBe(LAUNCHER_PATHS.message);
  });
});
