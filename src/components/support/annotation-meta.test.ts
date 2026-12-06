// Khaga Support annotations: an element is named by its control name only (aria-label, title,
// placeholder, alt, or the text of a button, link, heading or label), never by other page text, and
// what is attached to a support message is bounded and carries no query string.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildReport, describeElement, loadAnnotations, storageKey, toSupportAnnotations, type Annotation } from './annotation-meta';

function el(tagName: string, attrs: Record<string, string> = {}, text = ''): Element {
  return { tagName, textContent: text, getAttribute: (name: string) => attrs[name] ?? null } as unknown as Element;
}

const a = (over: Partial<Annotation> = {}): Annotation => ({
  id: '1', path: '/inbox', selector: 'main > button', element: 'button “Send”', note: 'Nothing happens', createdAt: '2026-12-06T00:00:00.000Z', ...over,
});

afterEach(() => vi.unstubAllGlobals());

describe('describeElement', () => {
  it('names controls by their accessible name', () => {
    expect(describeElement(el('BUTTON', {}, '  Send   reply '))).toBe('button “Send reply”');
    expect(describeElement(el('A', { 'aria-label': 'Open settings' }, 'ignored'))).toBe('link “Open settings”');
    expect(describeElement(el('INPUT', { placeholder: 'Search contacts' }))).toBe('text field “Search contacts”');
    expect(describeElement(el('H2', {}, 'Recent orders'))).toBe('heading “Recent orders”');
    expect(describeElement(el('DIV', { role: 'tab' }, 'Messages'))).toBe('tab “Messages”');
    expect(describeElement(el('IMG', { alt: 'Logo' }))).toBe('image “Logo”');
  });

  it('never uses the text of an ordinary element, such as a customer message', () => {
    expect(describeElement(el('DIV', {}, 'Hi, my card is 4111 1111 1111 1111'))).toBe('div');
    expect(describeElement(el('P', {}, 'Customer phone +91 98765 43210'))).toBe('p');
    expect(describeElement(el('SPAN', { 'data-slot': 'chat-bubble' }, 'private text'))).toBe('chat bubble');
    // A text field's typed value is never read either; only its placeholder.
    expect(describeElement(el('TEXTAREA', { value: 'secret draft' }))).toBe('text field');
  });

  it('shortens long names', () => {
    const name = describeElement(el('BUTTON', {}, 'x'.repeat(100)));
    expect(name.length).toBeLessThan(80);
    expect(name).toContain('…');
  });
});

describe('attaching and reporting', () => {
  it('attaches path, control name, note and CSS path only, bounded and without a query string', () => {
    const [attached] = toSupportAnnotations([a({ path: '/inbox?contact=5#x', note: `  ${'n'.repeat(1200)} `, element: 'e'.repeat(200) })]);
    expect(Object.keys(attached).sort()).toEqual(['element', 'note', 'path', 'selector']);
    expect(attached.path).toBe('/inbox');
    expect(attached.note).toHaveLength(1000);
    expect(attached.element).toHaveLength(120);
  });

  it('builds a plain-text report', () => {
    const report = buildReport([a(), a({ id: '2', note: 'Line one\nLine two' })], 'Report',
      { now: new Date('2026-12-06T10:00:00.000Z'), width: 1280, height: 800, userAgent: 'UA' });
    expect(report).toBe([
      'Report', '2026-12-06T10:00:00.000Z · 1280×800 · UA', '',
      '1. /inbox — button “Send”', '   Nothing happens', '   (main > button)', '',
      '2. /inbox — button “Send”', '   Line one\n   Line two', '   (main > button)', '',
    ].join('\n'));
  });

  it('keeps notes per workspace and member, and drops malformed stored ones', () => {
    expect(storageKey('acc', 'usr')).toBe('bodhinox:khaga-support:acc:usr');
    const stored = JSON.stringify([a(), { id: 2 }, null, a({ id: '3' })]);
    vi.stubGlobal('window', { localStorage: { getItem: () => stored } });
    expect(loadAnnotations('k').map((x) => x.id)).toEqual(['1', '3']);
    vi.stubGlobal('window', { localStorage: { getItem: () => '{not json' } });
    expect(loadAnnotations('k')).toEqual([]);
  });
});
