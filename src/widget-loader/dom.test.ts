// v1.2-w6: the launcher's look. The project has no DOM test environment, so a small stand-in records what
// createDom builds; e2e/webchat.spec.ts covers the same in a real browser.
import { describe, expect, it } from 'vitest';
import type { LauncherLook } from './config';
import { createDom } from './dom';
import { LAUNCHER_PATHS } from './icons';

class FakeNode {
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  classes = new Set<string>();
  classList = { toggle: (name: string, on: boolean) => { if (on) this.classes.add(name); else this.classes.delete(name); } };
  className = '';
  textContent = '';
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
  insertBefore(node: FakeNode, before: FakeNode) { node.parent = this; this.children.splice(this.children.indexOf(before), 0, node); return node; }
  remove() { this.parent!.children = this.parent!.children.filter((child) => child !== this); }
  attachShadow() { return this.appendChild(new FakeNode('#shadow')); }
  replaceWith(node: FakeNode) {
    const siblings = this.parent!.children;
    siblings[siblings.indexOf(this)] = node;
    node.parent = this.parent;
  }
}

const PLAIN: LauncherLook = { color: null, onColor: null, icon: 'chat', image: null };
function build(look: Partial<LauncherLook> = {}) {
  const create = (tag: string) => new FakeNode(tag);
  const doc = { createElement: create, createElementNS: (_: string, tag: string) => create(tag), body: new FakeNode('body'), documentElement: new FakeNode('html') };
  return createDom(doc as unknown as Document, {} as Window, 'https://app.example.com/f', 'Chat', () => {}, { ...PLAIN, ...look });
}
const launcher = (look: Partial<LauncherLook> = {}) => build(look).launcher as unknown as FakeNode;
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

describe('display rules (v1.2-w7)', () => {
  it('places the widget through numbers on the host only', () => {
    const dom = build();
    const host = dom.host as unknown as FakeNode;
    // The page's own buttons carry data-bodhinox-chat; the widget itself must not match the site's CSS for them.
    expect(host.attrs).toEqual({ 'data-bodhinox-chat-host': '' });
    const vars: Record<string, string> = {};
    Object.assign(host.style, { setProperty: (name: string, value: string) => { vars[name] = value; } });
    dom.place('left', 0, 64);
    expect(vars).toEqual({ '--x': '0px', '--y': '64px', '--l': '0px', '--r': 'auto' });
    dom.place('right', 20, 20);
    expect(vars).toEqual({ '--x': '20px', '--y': '20px', '--l': 'auto', '--r': '20px' });
    dom.setHidden(true);
    expect(host.style.display).toBe('none');
    dom.setHidden(false);
    expect(host.style.display).toBe('');
    dom.hideLauncher(true);
    expect([...(dom.launcher as unknown as FakeNode).classes]).toEqual(['n']);
  });

  it('shows one teaser as two buttons with plain text, and removes it', () => {
    const dom = build();
    const root = (dom.host as unknown as FakeNode).children[0];
    const done: string[] = [];
    const show = { text: '<b>Hi</b>', dismissLabel: 'Dismiss', onOpen: () => done.push('open'), onDismiss: () => done.push('dismiss') };
    dom.teaser(show);
    dom.teaser(show);
    const bubbles = () => root.children.filter((node) => node.className === 't');
    expect(bubbles()).toHaveLength(1);
    const [open, dismiss] = bubbles()[0].children;
    expect([open.tag, open.textContent, dismiss.tag, dismiss.attrs['aria-label']]).toEqual(['button', '<b>Hi</b>', 'button', 'Dismiss']);
    open.listeners.click();
    dismiss.listeners.click();
    expect(done).toEqual(['open', 'dismiss']);
    dom.teaser(null);
    expect(bubbles()).toHaveLength(0);
  });
});
