// Khaga Support page notes (plan §4, R3): an element is { tag, role, label }; the label comes only
// from aria-label, title or heading text, never from inside a customer-content region, so a note on
// an inbox or contact row carries no contact name and no message preview.
import { describe, expect, it } from 'vitest';
import { buildReport, describeElement, elementChip, isRedacted, isTextFree, notePath } from './annotation-meta';

type Fake = { tagName: string; textContent: string; parentElement: Fake | null; getAttribute: (n: string) => string | null };

/** A fake element chain: el('BUTTON', {...}, 'text', parent). */
function el(tagName: string, attrs: Record<string, string> = {}, text = '', parent: Fake | null = null): Fake {
  return { tagName, textContent: text, parentElement: parent, getAttribute: (n) => attrs[n] ?? null };
}

const NAME = 'Priya Sharma';
const PREVIEW = 'Hi, my order #4411 has not arrived, call me on +91 98765 43210';

describe('describeElement', () => {
  it('names controls by aria-label or title, and headings by their text', () => {
    expect(describeElement(el('BUTTON', { 'aria-label': 'Send reply' }, 'ignored'))).toEqual({ tag: 'button', role: null, label: 'Send reply' });
    expect(describeElement(el('A', { title: '  Open   settings ' }))).toEqual({ tag: 'a', role: null, label: 'Open settings' });
    expect(describeElement(el('H2', {}, 'Recent orders'))).toEqual({ tag: 'h2', role: null, label: 'Recent orders' });
    expect(describeElement(el('DIV', { role: 'heading' }, 'Billing'))).toEqual({ tag: 'div', role: 'heading', label: 'Billing' });
    expect(describeElement(el('DIV', { role: 'Tab Presentation' }, 'Messages'))).toEqual({ tag: 'div', role: 'tab', label: null });
  });

  it('never reads the text of a button, a link or an ordinary element', () => {
    expect(describeElement(el('BUTTON', {}, 'Send reply'))).toEqual({ tag: 'button', role: null, label: null });
    expect(describeElement(el('DIV', {}, 'Hi, my card is 4111 1111 1111 1111')).label).toBeNull();
    expect(describeElement(el('TEXTAREA', { value: 'secret draft', placeholder: 'Reply' })).label).toBeNull();
  });

  it('an inbox row carries no contact name or preview (R3)', () => {
    const list = el('DIV', { 'data-support-redact': '' });
    const item = el('DIV', { 'data-slot': 'conversation-item' }, `${NAME} ${PREVIEW}`, list);
    const row = el('BUTTON', { 'aria-label': `Open conversation with ${NAME}`, title: PREVIEW }, `${NAME} ${PREVIEW}`, item);
    const name = el('H3', {}, NAME, row);
    for (const target of [list, item, row, name]) {
      const d = describeElement(target);
      expect(d.label).toBeNull();
      expect(JSON.stringify(d)).not.toContain('Priya');
      expect(JSON.stringify(d)).not.toContain('4411');
    }
  });

  it('a contact row carries no name even without the redact mark (rows, list items and tables are text-free)', () => {
    const table = el('TABLE', { role: 'table' });
    const tr = el('TR', {}, NAME, table);
    const td = el('TD', {}, NAME, tr);
    const heading = el('H4', {}, NAME, td);
    expect(describeElement(heading).label).toBeNull();
    const li = el('LI', {}, NAME);
    expect(describeElement(el('H3', {}, NAME, li)).label).toBeNull();
    const log = el('DIV', { role: 'log' });
    expect(describeElement(el('H5', {}, PREVIEW, log)).label).toBeNull();
  });

  it('a contact detail panel marked data-support-redact drops even aria-labels and titles', () => {
    const panel = el('ASIDE', { 'data-support-redact': '', 'aria-label': 'Contact details' });
    expect(describeElement(el('BUTTON', { 'aria-label': `Call ${NAME}` }, '', panel))).toEqual({ tag: 'button', role: null, label: null });
    expect(describeElement(el('SPAN', { title: NAME }, NAME, el('DIV', {}, '', panel))).label).toBeNull();
  });

  it('keeps tag and role to safe identifiers and labels short', () => {
    expect(describeElement(el('MY_WIDGET')).tag).toBe('element');
    expect(describeElement(el('DIV', { role: 'button"><script' })).role).toBeNull();
    const long = describeElement(el('BUTTON', { 'aria-label': 'x'.repeat(300) }));
    expect(long.label!.length).toBeLessThanOrEqual(120);
    expect(long.label).toContain('…');
  });
});

describe('regions', () => {
  it('finds the redact mark on the element or any ancestor', () => {
    const root = el('MAIN', { 'data-support-redact': '' });
    expect(isRedacted(el('SPAN', {}, '', el('DIV', {}, '', root)))).toBe(true);
    expect(isRedacted(el('SPAN'))).toBe(false);
    expect(isTextFree(el('SPAN', {}, '', el('DIV', { role: 'row' })))).toBe(true);
    expect(isTextFree(el('SPAN', {}, '', el('DIV', { role: 'region' })))).toBe(false);
  });
});

describe('paths, chips and the report', () => {
  it('saves the path without a query string or hash', () => {
    expect(notePath('/inbox?contact=5#x')).toBe('/inbox');
    expect(notePath('/contacts/abc')).toBe('/contacts/abc');
  });

  it('shows the element as a monospace chip', () => {
    expect(elementChip({ tag: 'button', role: null, label: 'Send' })).toBe('<button/>');
  });

  it('builds a plain-text report with the chip and safe label only', () => {
    const report = buildReport([
      { path: '/inbox', element: { tag: 'button', role: null, label: 'Send' }, note: 'Nothing happens', selector: 'main > button' },
      { path: '/contacts', element: { tag: 'tr', role: null, label: null }, note: 'Line one\nLine two', selector: 'tbody > tr' },
    ], 'Report', { now: new Date('2026-12-06T10:00:00.000Z'), width: 1280, height: 800 });
    expect(report).toBe([
      'Report', '2026-12-06T10:00:00.000Z · 1280×800', '',
      '1. /inbox — <button/> “Send”', '   Nothing happens', '   (main > button)', '',
      '2. /contacts — <tr/>', '   Line one\n   Line two', '   (tbody > tr)', '',
    ].join('\n'));
  });
});
