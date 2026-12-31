import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showUnreadInTitle } from './use-tab-unread';

// A document with a title and the one observer on it; `change` is what Next.js does on a page change.
let notify: (() => void) | null = null;
let writes = 0;
function fakeDocument(first: string) {
  let title = first;
  let changed = false;
  const doc = {
    head: {},
    get title() { return title.trim(); },
    set title(value: string) {
      if ((writes += 1) > 50) throw new Error('observer loop');
      title = value;
      changed = true;
    },
  };
  return { doc: doc as unknown as Document, change: (value: string) => {
    doc.title = value;
    // As the browser: the observer is called after the script, again for its own write.
    while (changed && notify) { changed = false; notify(); }
  } };
}

beforeEach(() => {
  writes = 0;
  vi.stubGlobal('MutationObserver', class {
    constructor(private readonly callback: () => void) {}
    observe() { notify = this.callback; }
    disconnect() { notify = null; }
  });
});
afterEach(() => { notify = null; vi.unstubAllGlobals(); });

describe('unread number in the page title', () => {
  it('stands before the title, 99+ at most, and nothing for 0', () => {
    for (const [count, expected] of [[0, 'Inbox'], [3, '(3) Inbox'], [99, '(99) Inbox'], [100, '(99+) Inbox']] as const) {
      const { doc } = fakeDocument('Inbox');
      const undo = showUnreadInTitle(count, doc);
      expect(doc.title).toBe(expected);
      undo();
      expect(doc.title).toBe('Inbox');
    }
  });

  it('follows a title the page changes, once and without a loop', () => {
    const { doc, change } = fakeDocument('Inbox');
    const undo = showUnreadInTitle(3, doc);
    change('Contacts');
    expect(doc.title).toBe('(3) Contacts');
    expect(writes).toBe(3);
    undo();
    expect(doc.title).toBe('Contacts');
    change('Orders');
    expect(doc.title).toBe('Orders');
  });

  it('changes the number without adding a second one', () => {
    const { doc } = fakeDocument('Inbox');
    showUnreadInTitle(3, doc)();
    const undo = showUnreadInTitle(4, doc);
    expect(doc.title).toBe('(4) Inbox');
    undo();
  });

  it("takes off only its own number, never the page's", () => {
    const { doc, change } = fakeDocument('(2) Drafts');
    const undo = showUnreadInTitle(3, doc);
    expect(doc.title).toBe('(3) (2) Drafts');
    notify = null; // changed by the page, not seen yet when the number goes
    change('(3) Orders');
    undo();
    expect(doc.title).toBe('(3) Orders');
  });

  it('waits for a title instead of writing one', () => {
    const { doc, change } = fakeDocument('');
    const undo = showUnreadInTitle(3, doc);
    expect(writes).toBe(0);
    change('Inbox');
    expect(doc.title).toBe('(3) Inbox');
    undo();
  });
});
